const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const queue = require("../../lib/spell-check-queue");

// A manager whose checks finish when the spec says so.
function deferredManager() {
  const pending = [];
  return {
    pending,
    check(args, text) {
      return new Promise((resolve, reject) => pending.push({ args, text, resolve, reject }));
    },
    settleFirst(misspellings = []) {
      pending.shift().resolve({ misspellings });
    },
  };
}

describe("lib/spell-check-queue", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let manager;
  let editors;

  const editorWith = async (text) => {
    const editor = await lumine.workspace.open();
    editor.setText(text);
    editors.push(editor);
    return editor;
  };

  const split = (editor) => {
    const copy = editor.copy();
    lumine.workspace.paneForItem(editor).splitRight({ items: [copy], activate: false });
    editors.push(copy);
    assert.equal(copy.getBuffer(), editor.getBuffer());
    return copy;
  };

  beforeEach(() => {
    queue.clear();
    manager = deferredManager();
    editors = [];
  });

  afterEach(() => {
    queue.clear();
    for (const editor of editors) editor.destroy();
  });

  it("answers an empty buffer without queueing anything", async () => {
    const editor = await editorWith("");

    assert.deepEqual(await queue.check(manager, editor), []);
    assert.equal(manager.pending.length, 0);
  });

  it("rejects oversized requests before materializing their source", async (t) => {
    const editor = await editorWith("word".repeat(8192));
    const buffer = editor.getBuffer();
    let source = buffer.getTextSnapshot();
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    t.mock.method(buffer, "getTextSnapshot", () => source);
    const read = t.mock.method(buffer, "getText", () => {
      throw new Error("Whole-buffer read");
    });
    try {
      await assert.rejects(queue.check(manager, editor), { code: "ERR_SPELL_CHECK_LIMIT" });
      assert.equal(read.mock.callCount(), 0);
      assert.equal(manager.pending.length, 0);
    } finally {
      read.mock.restore();
    }
  });

  it("keeps queued sources immutable and skips obsolete ones before reading", async (t) => {
    const first = await editorWith("blocking");
    const second = await editorWith("queued");
    const blocked = queue.check(manager, first);
    const pending = queue.check(manager, second);
    const source = queue.queue[0].source;
    assert.equal(source.toString(), "queued");
    const read = t.mock.fn(() => {
      throw new Error("Queued source read");
    });
    queue.queue[0].source = { toString: read };
    second.setText("changed");
    manager.settleFirst();
    await blocked;
    assert.equal(await pending, null);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(manager.pending.length, 0);
  });

  it("releases the queue after a synchronous provider failure", async () => {
    const editor = await editorWith("word");
    await assert.rejects(
      queue.check(
        {
          check() {
            throw new Error("provider failed");
          },
        },
        editor,
      ),
      { message: "provider failed" },
    );
    const pending = queue.check(manager, editor);
    assert.equal(manager.pending.length, 1);
    manager.settleFirst();
    assert.deepEqual(await pending, []);
  });

  it("reports oversized diagnostic sets instead of returning a partial success", async () => {
    const editor = await editorWith("word");
    const pending = queue.check(manager, editor);
    manager.settleFirst(
      new Array(10001).fill([
        [0, 0],
        [0, 1],
      ]),
    );
    await assert.rejects(pending, { code: "ERR_SPELL_CHECK_LIMIT" });
  });

  it("clears stale diagnostics once on budget refusal and resumes on a smaller request", async (t) => {
    const editor = await editorWith("word");
    const EditorChecker = require("../../lib/editor-checker");
    const runtime = { manager, queue };
    const checker = new EditorChecker(editor, () => runtime);
    t.mock.method(checker, "spellCheckCurrentGrammar", () => true);
    t.mock.method(checker, "getSpellCheckScopesForCurrentGrammar", () => true);
    const warning = t.mock.method(lumine.notifications, "addWarning");
    checker.messages = [{ excerpt: "old" }];
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const pending = checker.lint();
        manager.settleFirst(
          new Array(10001).fill([
            [0, 0],
            [0, 1],
          ]),
        );
        assert.deepEqual(await pending, []);
      }
      assert.deepEqual(checker.messages, []);
      assert.equal(warning.mock.callCount(), 1);
      const pending = checker.lint();
      manager.settleFirst();
      assert.deepEqual(await pending, []);
      assert.equal(checker.limitNotification, null);
    } finally {
      checker.destroy();
    }
  });

  it("checks one buffer at a time across separate editors", async () => {
    const first = await editorWith("alpha");
    const second = await editorWith("bravo");

    const firstDone = queue.check(manager, first);
    const secondDone = queue.check(manager, second);

    // Only one check has been handed to the manager; the other waits its turn.
    assert.deepEqual(
      manager.pending.map((job) => job.text),
      ["alpha"],
    );

    manager.settleFirst();
    await firstDone;

    assert.deepEqual(
      manager.pending.map((job) => job.text),
      ["bravo"],
    );

    manager.settleFirst();
    await secondDone;
    assert.equal(queue.queue.length, 0);
  });

  it("runs one pending job for both views and gives it the active subscriber's priority", async () => {
    const blocker = await editorWith("blocking");
    const editor = await editorWith("shared");
    const other = split(editor);
    const unrelated = await editorWith("unrelated");
    lumine.workspace.paneForItem(other).activateItem(other);
    lumine.workspace.paneForItem(other).activate();
    assert.equal(lumine.workspace.getActiveTextEditor(), other);

    const blocked = queue.check(manager, blocker);
    const first = queue.check(manager, editor);
    const second = queue.check(manager, other);
    const background = queue.check(manager, unrelated);
    assert.equal(queue.queue.length, 2);
    manager.settleFirst();
    await blocked;
    assert.deepEqual(
      manager.pending.map(({ text }) => text),
      ["shared"],
    );

    const ranges = [
      [
        [0, 0],
        [0, 6],
      ],
    ];
    manager.settleFirst(ranges);
    assert.deepEqual(await Promise.all([first, second]), [ranges, ranges]);
    assert.deepEqual(
      manager.pending.map(({ text }) => text),
      ["unrelated"],
    );
    manager.settleFirst();
    await background;
  });

  it("retires aborted and destroyed subscribers while the other split still waits", async (t) => {
    const editor = await editorWith("shared");
    const closing = split(editor);
    const remaining = split(editor);
    const controller = new AbortController();
    const addAbort = t.mock.method(controller.signal, "addEventListener");
    const removeAbort = t.mock.method(controller.signal, "removeEventListener");
    const aborted = queue.check(manager, editor, { signal: controller.signal });
    const closed = queue.check(manager, closing);
    const survivor = queue.check(manager, remaining);

    controller.abort();
    closing.destroy();
    assert.deepEqual(await Promise.all([aborted, closed]), [null, null]);
    assert.deepEqual(globalThis.callArgs(removeAbort), [
      ["abort", addAbort.mock.calls.at(-1).arguments[1]],
    ]);

    const ranges = [
      [
        [0, 0],
        [0, 6],
      ],
    ];
    manager.settleFirst(ranges);
    assert.deepEqual(await survivor, ranges);
    assert.equal(manager.pending.length, 0);
    assert.equal(queue.queue.length, 0);
  });

  it("keeps revisions separate even when an edit restores the original text", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const stale = queue.check(manager, editor);
    editor.setText("changed");
    editor.setText("shared");
    const fresh = queue.check(manager, other);
    manager.settleFirst();
    assert.equal(await stale, null);
    assert.deepEqual(
      manager.pending.map(({ text }) => text),
      ["shared"],
    );
    manager.settleFirst();
    assert.deepEqual(await fresh, []);
  });

  it("uses a replacement manager and supersedes only the requesting view", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const replacement = deferredManager();
    const superseded = queue.check(manager, editor);
    const original = queue.check(manager, other);
    const updated = queue.check(replacement, editor);
    assert.equal(await superseded, null);
    assert.equal(replacement.pending.length, 0);

    const ranges = [
      [
        [0, 0],
        [0, 6],
      ],
    ];
    manager.settleFirst(ranges);
    assert.deepEqual(await original, ranges);
    assert.deepEqual(
      replacement.pending.map(({ text }) => text),
      ["shared"],
    );
    replacement.settleFirst();
    assert.deepEqual(await updated, []);
  });

  it("keeps file paths and their project-relative arguments current", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const originalPath = path.join(__dirname, "original.txt");
    const updatedPath = path.join(__dirname, "updated.txt");
    const buffer = editor.getBuffer();
    buffer.setPath(originalPath);
    const revision = buffer.getTextRevision();
    const stale = queue.check(manager, editor);
    assert.equal(manager.pending[0].args.relativePath, originalPath);

    buffer.setPath(updatedPath);
    assert.equal(buffer.getTextRevision(), revision);
    const fresh = queue.check(manager, other);
    manager.settleFirst();
    assert.equal(await stale, null);
    assert.equal(manager.pending[0].args.relativePath, updatedPath);
    manager.settleFirst();
    assert.deepEqual(await fresh, []);
  });

  it("shares a whole-buffer selection with lint when their text is identical", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const lint = queue.check(manager, editor);
    const selected = queue.check(manager, other, { kind: "selection", text: "shared" });
    assert.equal(queue.queue.length, 0);
    manager.settleFirst();
    assert.deepEqual(await Promise.all([lint, selected]), [[], []]);
    assert.equal(manager.pending.length, 0);
  });

  it("rejects all live subscribers on failure and checks the same input again later", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const controller = new AbortController();
    const cancelled = queue.check(manager, editor, {
      kind: "selection",
      signal: controller.signal,
    });
    const first = assert.rejects(queue.check(manager, editor), { message: "provider failed" });
    const second = assert.rejects(queue.check(manager, other), { message: "provider failed" });
    controller.abort();
    assert.equal(await cancelled, null);
    assert.equal(queue.queue.length, 0);
    manager.pending.shift().reject(new Error("provider failed"));
    await Promise.all([first, second]);

    const retry = queue.check(manager, other);
    assert.equal(manager.pending.length, 1);
    manager.settleFirst();
    assert.deepEqual(await retry, []);
  });

  it("clears every subscriber and keeps the slot occupied until the old check settles", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const running = queue.check(manager, editor);
    const joined = queue.check(manager, other);
    const queued = queue.check(manager, other, { text: "other", kind: "selection" });
    queue.clear();
    assert.deepEqual(await Promise.all([running, joined, queued]), [null, null, null]);
    assert.equal(queue.queue.length, 0);

    const fresh = queue.check(manager, editor);
    assert.equal(manager.pending.length, 1);
    manager.pending.shift().reject(new Error("retired provider failed"));
    await flushMicrotasks();
    assert.deepEqual(
      manager.pending.map(({ text }) => text),
      ["shared"],
    );
    manager.settleFirst();
    assert.deepEqual(await fresh, []);
  });

  it("takes the active editor out of the queue ahead of the rest", async () => {
    const blocker = await editorWith("blocking");
    const background = await editorWith("background");
    const active = await editorWith("active buffer");

    // `open` activates each item, so the last one opened is the active editor.
    const blocked = queue.check(manager, blocker);
    const backgroundDone = queue.check(manager, background);
    const activeDone = queue.check(manager, active);

    assert.deepEqual(
      manager.pending.map((job) => job.text),
      ["blocking"],
    );

    manager.settleFirst();
    await blocked;

    // The active editor jumps the queue even though it asked last.
    assert.deepEqual(
      manager.pending.map((job) => job.text),
      ["active buffer"],
    );

    manager.settleFirst();
    await activeDone;
    manager.settleFirst();
    await backgroundDone;
  });

  it("answers null for a request a newer one supersedes", async () => {
    const blocker = await editorWith("blocking");
    const editor = await editorWith("first");

    const blocked = queue.check(manager, blocker);
    const stale = queue.check(manager, editor);
    editor.setText("second");
    const fresh = queue.check(manager, editor);

    manager.settleFirst();
    await blocked;

    assert.deepEqual(
      manager.pending.map((job) => job.text),
      ["second"],
    );

    manager.settleFirst([
      [
        [0, 0],
        [0, 6],
      ],
    ]);

    // Null leaves the linter's previous messages alone; an empty array would
    // clear them, which is not what a superseded request means.
    assert.equal(await stale, null);
    assert.equal((await fresh).length, 1);
  });

  it("answers null once the editor has gone away", async () => {
    const editor = await editorWith("alpha");
    const done = queue.check(manager, editor);

    editor.destroy();
    manager.settleFirst([
      [
        [0, 0],
        [0, 5],
      ],
    ]);

    assert.equal(await done, null);
  });

  it("drops queued requests when an editor is cancelled", async () => {
    const blocker = await editorWith("blocking");
    const editor = await editorWith("abandoned");

    const blocked = queue.check(manager, blocker);
    const abandoned = queue.check(manager, editor);

    queue.cancel(editor);

    assert.equal(queue.queue.length, 0);
    assert.equal(await abandoned, null);

    manager.settleFirst();
    await blocked;
  });

  it("keeps running after a check rejects", async () => {
    const failing = await editorWith("boom");
    const following = await editorWith("fine");
    manager.check = (_args, text) =>
      text === "boom" ? Promise.reject(new Error("boom")) : Promise.resolve({ misspellings: [] });

    const rejected = queue.check(manager, failing);
    const next = queue.check(manager, following);

    await assert.rejects(rejected, { message: "boom" });

    assert.deepEqual(await next, []);
    assert.equal(queue.queue.length, 0);
  });
});
