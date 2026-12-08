const path = require("node:path");
const queue = require("../lib/spell-check-queue");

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
    expect(copy.getBuffer()).toBe(editor.getBuffer());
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

    expect(await queue.check(manager, editor)).toEqual([]);
    expect(manager.pending.length).toBe(0);
  });

  it("rejects oversized requests before materializing their source", async () => {
    const editor = await editorWith("word".repeat(8192));
    const buffer = editor.getBuffer();
    let source = buffer.getTextSnapshot();
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    spyOn(buffer, "getTextSnapshot").and.returnValue(source);
    const read = spyOn(buffer, "getText").and.throwError("Whole-buffer read");
    try {
      await expectAsync(queue.check(manager, editor)).toBeRejectedWith(
        jasmine.objectContaining({ code: "ERR_SPELL_CHECK_LIMIT" }),
      );
      expect(read).not.toHaveBeenCalled();
      expect(manager.pending.length).toBe(0);
    } finally {
      read.and.callThrough();
    }
  });

  it("keeps queued sources immutable and skips obsolete ones before reading", async () => {
    const first = await editorWith("blocking");
    const second = await editorWith("queued");
    const blocked = queue.check(manager, first);
    const pending = queue.check(manager, second);
    const source = queue.queue[0].source;
    expect(source.toString()).toBe("queued");
    const read = jasmine.createSpy("queued source read").and.throwError("Queued source read");
    queue.queue[0].source = { toString: read };
    second.setText("changed");
    manager.settleFirst();
    await blocked;
    expect(await pending).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(manager.pending.length).toBe(0);
  });

  it("releases the queue after a synchronous provider failure", async () => {
    const editor = await editorWith("word");
    await expectAsync(
      queue.check(
        {
          check() {
            throw new Error("provider failed");
          },
        },
        editor,
      ),
    ).toBeRejectedWithError("provider failed");
    const pending = queue.check(manager, editor);
    expect(manager.pending.length).toBe(1);
    manager.settleFirst();
    expect(await pending).toEqual([]);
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
    await expectAsync(pending).toBeRejectedWith(
      jasmine.objectContaining({ code: "ERR_SPELL_CHECK_LIMIT" }),
    );
  });

  it("clears stale diagnostics once on budget refusal and resumes on a smaller request", async () => {
    const editor = await editorWith("word");
    const EditorChecker = require("../lib/editor-checker");
    const checker = new EditorChecker(editor, manager);
    spyOn(checker, "spellCheckCurrentGrammar").and.returnValue(true);
    spyOn(checker, "getSpellCheckScopesForCurrentGrammar").and.returnValue(true);
    const warning = spyOn(lumine.notifications, "addWarning").and.callThrough();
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
        expect(await pending).toEqual([]);
      }
      expect(checker.messages).toEqual([]);
      expect(warning.calls.count()).toBe(1);
      const pending = checker.lint();
      manager.settleFirst();
      expect(await pending).toEqual([]);
      expect(checker.limitNotification).toBeNull();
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
    expect(manager.pending.map((job) => job.text)).toEqual(["alpha"]);

    manager.settleFirst();
    await firstDone;

    expect(manager.pending.map((job) => job.text)).toEqual(["bravo"]);

    manager.settleFirst();
    await secondDone;
    expect(queue.queue.length).toBe(0);
  });

  it("runs one pending job for both views and gives it the active subscriber's priority", async () => {
    const blocker = await editorWith("blocking");
    const editor = await editorWith("shared");
    const other = split(editor);
    const unrelated = await editorWith("unrelated");
    lumine.workspace.paneForItem(other).activateItem(other);
    lumine.workspace.paneForItem(other).activate();
    expect(lumine.workspace.getActiveTextEditor()).toBe(other);

    const blocked = queue.check(manager, blocker);
    const first = queue.check(manager, editor);
    const second = queue.check(manager, other);
    const background = queue.check(manager, unrelated);
    expect(queue.queue.length).toBe(2);
    manager.settleFirst();
    await blocked;
    expect(manager.pending.map(({ text }) => text)).toEqual(["shared"]);

    const ranges = [
      [
        [0, 0],
        [0, 6],
      ],
    ];
    manager.settleFirst(ranges);
    expect(await Promise.all([first, second])).toEqual([ranges, ranges]);
    expect(manager.pending.map(({ text }) => text)).toEqual(["unrelated"]);
    manager.settleFirst();
    await background;
  });

  it("retires aborted and destroyed subscribers while the other split still waits", async () => {
    const editor = await editorWith("shared");
    const closing = split(editor);
    const remaining = split(editor);
    const controller = new AbortController();
    const addAbort = spyOn(controller.signal, "addEventListener").and.callThrough();
    const removeAbort = spyOn(controller.signal, "removeEventListener").and.callThrough();
    const aborted = queue.check(manager, editor, { signal: controller.signal });
    const closed = queue.check(manager, closing);
    const survivor = queue.check(manager, remaining);

    controller.abort();
    closing.destroy();
    expect(await Promise.all([aborted, closed])).toEqual([null, null]);
    expect(removeAbort).toHaveBeenCalledOnceWith("abort", addAbort.calls.mostRecent().args[1]);

    const ranges = [
      [
        [0, 0],
        [0, 6],
      ],
    ];
    manager.settleFirst(ranges);
    expect(await survivor).toEqual(ranges);
    expect(manager.pending.length).toBe(0);
    expect(queue.queue.length).toBe(0);
  });

  it("keeps revisions separate even when an edit restores the original text", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const stale = queue.check(manager, editor);
    editor.setText("changed");
    editor.setText("shared");
    const fresh = queue.check(manager, other);
    manager.settleFirst();
    expect(await stale).toBeNull();
    expect(manager.pending.map(({ text }) => text)).toEqual(["shared"]);
    manager.settleFirst();
    expect(await fresh).toEqual([]);
  });

  it("uses a replacement manager and supersedes only the requesting view", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const replacement = deferredManager();
    const superseded = queue.check(manager, editor);
    const original = queue.check(manager, other);
    const updated = queue.check(replacement, editor);
    expect(await superseded).toBeNull();
    expect(replacement.pending.length).toBe(0);

    const ranges = [
      [
        [0, 0],
        [0, 6],
      ],
    ];
    manager.settleFirst(ranges);
    expect(await original).toEqual(ranges);
    expect(replacement.pending.map(({ text }) => text)).toEqual(["shared"]);
    replacement.settleFirst();
    expect(await updated).toEqual([]);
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
    expect(manager.pending[0].args.relativePath).toBe(originalPath);

    buffer.setPath(updatedPath);
    expect(buffer.getTextRevision()).toBe(revision);
    const fresh = queue.check(manager, other);
    manager.settleFirst();
    expect(await stale).toBeNull();
    expect(manager.pending[0].args.relativePath).toBe(updatedPath);
    manager.settleFirst();
    expect(await fresh).toEqual([]);
  });

  it("shares a whole-buffer selection with lint when their text is identical", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const lint = queue.check(manager, editor);
    const selected = queue.check(manager, other, { kind: "selection", text: "shared" });
    expect(queue.queue.length).toBe(0);
    manager.settleFirst();
    expect(await Promise.all([lint, selected])).toEqual([[], []]);
    expect(manager.pending.length).toBe(0);
  });

  it("rejects all live subscribers on failure and checks the same input again later", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const controller = new AbortController();
    const cancelled = queue.check(manager, editor, {
      kind: "selection",
      signal: controller.signal,
    });
    const first = expectAsync(queue.check(manager, editor)).toBeRejectedWithError(
      "provider failed",
    );
    const second = expectAsync(queue.check(manager, other)).toBeRejectedWithError(
      "provider failed",
    );
    controller.abort();
    expect(await cancelled).toBeNull();
    expect(queue.queue.length).toBe(0);
    manager.pending.shift().reject(new Error("provider failed"));
    await Promise.all([first, second]);

    const retry = queue.check(manager, other);
    expect(manager.pending.length).toBe(1);
    manager.settleFirst();
    expect(await retry).toEqual([]);
  });

  it("clears every subscriber and keeps the slot occupied until the old check settles", async () => {
    const editor = await editorWith("shared");
    const other = split(editor);
    const running = queue.check(manager, editor);
    const joined = queue.check(manager, other);
    const queued = queue.check(manager, other, { text: "other", kind: "selection" });
    queue.clear();
    expect(await Promise.all([running, joined, queued])).toEqual([null, null, null]);
    expect(queue.queue.length).toBe(0);

    const fresh = queue.check(manager, editor);
    expect(manager.pending.length).toBe(1);
    manager.pending.shift().reject(new Error("retired provider failed"));
    await flushMicrotasks();
    expect(manager.pending.map(({ text }) => text)).toEqual(["shared"]);
    manager.settleFirst();
    expect(await fresh).toEqual([]);
  });

  it("takes the active editor out of the queue ahead of the rest", async () => {
    const blocker = await editorWith("blocking");
    const background = await editorWith("background");
    const active = await editorWith("active buffer");

    // `open` activates each item, so the last one opened is the active editor.
    const blocked = queue.check(manager, blocker);
    const backgroundDone = queue.check(manager, background);
    const activeDone = queue.check(manager, active);

    expect(manager.pending.map((job) => job.text)).toEqual(["blocking"]);

    manager.settleFirst();
    await blocked;

    // The active editor jumps the queue even though it asked last.
    expect(manager.pending.map((job) => job.text)).toEqual(["active buffer"]);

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

    expect(manager.pending.map((job) => job.text)).toEqual(["second"]);

    manager.settleFirst([
      [
        [0, 0],
        [0, 6],
      ],
    ]);

    // Null leaves the linter's previous messages alone; an empty array would
    // clear them, which is not what a superseded request means.
    expect(await stale).toBeNull();
    expect((await fresh).length).toBe(1);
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

    expect(await done).toBeNull();
  });

  it("drops queued requests when an editor is cancelled", async () => {
    const blocker = await editorWith("blocking");
    const editor = await editorWith("abandoned");

    const blocked = queue.check(manager, blocker);
    const abandoned = queue.check(manager, editor);

    queue.cancel(editor);

    expect(queue.queue.length).toBe(0);
    expect(await abandoned).toBeNull();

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

    await expectAsync(rejected).toBeRejectedWithError("boom");

    expect(await next).toEqual([]);
    expect(queue.queue.length).toBe(0);
  });
});
