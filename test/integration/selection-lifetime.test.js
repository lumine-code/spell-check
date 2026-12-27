const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

describe("Spell Check selection lifetime", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, linterMain, editor, replies, rejections, pending, providers;
  function complete(index = 0) {
    replies[index]({
      misspellings: [
        [
          [0, 0],
          [0, 7],
        ],
      ],
    });
  }
  function check() {
    const promise = main.checkSpelling();
    pending.push(promise);
    return promise;
  }
  beforeEach(async (t) => {
    window.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("spell-check.grammars", []);
    linterMain = (await lumine.packages.activatePackage("linter")).mainModule;
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("zzzzzzz");
    editor.selectAll();
    replies = [];
    rejections = [];
    pending = [];
    providers = [];
    const manager = main.getInstance(main.globalArgs);
    t.mock.method(
      manager,
      "check",
      () =>
        new Promise((resolve, reject) => {
          replies.push(resolve);
          rejections.push(reject);
        }),
    );
  });
  afterEach(async () => {
    // Settle the real serial queue before retiring fixtures; no held check leaks to another spec.
    for (let turn = 0; turn < pending.length + 2; turn++) {
      for (const resolve of replies) resolve({ misspellings: [] });
      await Promise.resolve();
    }
    await Promise.allSettled(pending);
    for (const provider of providers) provider.dispose();
    if (lumine.packages.isPackageActive("spell-check"))
      await lumine.packages.deactivatePackage("spell-check");
    editor.destroy();
  });

  it("does not publish old misspellings onto text edited while the check was pending", async () => {
    const result = check();
    editor.setText("correct");
    complete();
    await result;
    assert.deepEqual(main.indie.getMessages(), []);
    assert.deepEqual(main.checkers.get(editor).selectionMessages, []);
  });

  it("measures every selection before reading one when their combined input is too large", async (t) => {
    const half = 1024 * 1024;
    editor.setText("a".repeat(half) + "\r\n" + "b".repeat(half + 1));
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, half],
      ],
      [
        [1, 0],
        [1, half + 1],
      ],
    ]);
    const read = t.mock.method(editor.getBuffer(), "getTextInRange");
    const warning = t.mock.method(lumine.notifications, "addWarning", () => {});
    const manager = main.getInstance(main.globalArgs);
    manager.check.mock.mockImplementation(async () => ({ misspellings: [] }));
    await check();
    assert.equal(warning.mock.callCount(), 1);
    const [title, options] = warning.mock.calls.at(-1).arguments;
    assert.equal(title, "Could not complete spell checking");
    assert.ok(options.detail.includes("2 Mi UTF-16"));
    assert.equal(read.mock.callCount(), 0);
    assert.equal(manager.check.mock.callCount(), 0);
  });

  it("does not read later selections after the first dictionary request is cancelled", async (t) => {
    editor.setText("zzzzzzz and yyyyyyy");
    editor.setSelectedBufferRanges([
      [
        [0, 0],
        [0, 7],
      ],
      [
        [0, 12],
        [0, 19],
      ],
    ]);
    const [first] = editor.getSelectedBufferRanges();
    const read = t.mock.method(editor.getBuffer(), "getTextInRange");
    const result = check();
    assert.deepEqual(globalThis.callArgs(read), [[first]]);
    await lumine.commands.dispatch(
      lumine.workspace.getElement(),
      "spell-check:clear-checked-selection",
    );
    complete();
    await result;
    assert.deepEqual(globalThis.callArgs(read), [[first]]);
  });

  it("retains selection diagnostics during syntax paint and clears them on a source edit", async () => {
    const result = check();
    complete();
    await result;
    assert.equal(main.indie.getMessages().length, 1);
    const buffer = editor.getBuffer();
    buffer.getLanguageMode().emitter.emit("did-change-highlighting", buffer.getRange());
    assert.equal(main.indie.getMessages().length, 1);
    editor.insertText("changed");
    assert.deepEqual(main.indie.getMessages(), []);
  });

  it("does not publish a pending selection under a renamed editor path", async () => {
    editor.getBuffer().setPath(path.join(__dirname, "selection-source.txt"));
    const result = check();
    editor.getBuffer().setPath(path.join(__dirname, "selection-target.txt"));
    complete();
    await result;
    assert.deepEqual(main.indie.getMessages(), []);
  });

  it("lets the newest explicit selection check own publication before its answer arrives", async () => {
    const first = check();
    const second = check();
    await first;
    assert.deepEqual(main.indie.getMessages(), []);
    assert.equal(replies.length, 1);
    complete();
    await second;
    assert.equal(main.indie.getMessages().length, 1);
  });

  it("keeps the explicit clear command effective while an older check is pending", async () => {
    const result = check();
    await lumine.commands.dispatch(
      lumine.workspace.getElement(),
      "spell-check:clear-checked-selection",
    );
    complete();
    await result;
    assert.deepEqual(main.indie.getMessages(), []);
    assert.equal(main.checkedSelectionEditor, null);
  });

  it("does not write an old result into a reactivated package's actual Indie delegate", async () => {
    const result = check();
    await lumine.packages.deactivatePackage("spell-check");
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    const delegate = main.indie;
    complete();
    await result;
    assert.equal(main.indie, delegate);
    assert.deepEqual(delegate.getMessages(), []);
  });

  it("keeps the current real Indie delegate until the final shared registry edge retires", (t) => {
    const api = linterMain.provideLinterRegistry();
    const first = lumine.packages.serviceHub.provide("linter.registry", "1.0.0", api);
    const second = lumine.packages.serviceHub.provide("linter.registry", "1.0.0", api);
    providers.push(first, second);
    const delegate = main.indie;
    const destroyed = t.mock.fn();
    delegate.onDidDestroy(destroyed);
    first.dispose();
    assert.equal(main.indie, delegate);
    assert.equal(destroyed.mock.callCount(), 0);
    second.dispose();
    assert.equal(destroyed.mock.callCount(), 1);
    assert.notEqual(main.indie, delegate);
    assert.notEqual(main.indie, null);
  });

  it("does not remove a reconsumed checker path through an older activation's lease", async () => {
    const checkerPath = path.join(
      lumine.packages.getActivePackage("spell-check").path,
      "spec/fixtures/service-checker.js",
    );
    const old = main.consumeSpellCheckers(checkerPath);
    await lumine.packages.deactivatePackage("spell-check");
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    const current = main.consumeSpellCheckers(checkerPath);
    old.dispose();
    assert.equal(main.checkerPathCounts.get(checkerPath), 1);
    assert.ok(main.globalArgs.checkerPaths.includes(checkerPath));
    assert.equal(main.instance.checkersByPath.has(checkerPath), true);
    current.dispose();
  });

  it("consumes a dictionary failure from a selection the user already cleared", async () => {
    const result = check();
    const assertion = assert.doesNotReject(result);
    await lumine.commands.dispatch(
      lumine.workspace.getElement(),
      "spell-check:clear-checked-selection",
    );
    rejections[0](new Error("Retired dictionary failure"));
    await assertion;
    assert.deepEqual(main.indie.getMessages(), []);
  });

  it("preserves the existing live dictionary error outcome", async () => {
    const result = check();
    const assertion = assert.rejects(result, { message: "Current dictionary failure" });
    rejections[0](new Error("Current dictionary failure"));
    await assertion;
  });

  it("publishes the actual Indie delegate from the latest surviving A-B-A registry edge", () => {
    const api = linterMain.provideLinterRegistry();
    const destroyed = new Set();
    const aDelegates = [],
      bDelegates = [];
    const a = (options) => {
      const delegate = api(options);
      delegate.onDidDestroy(() => destroyed.add(delegate));
      aDelegates.push(delegate);
      return delegate;
    };
    const b = (options) => {
      const delegate = api(options);
      delegate.onDidDestroy(() => destroyed.add(delegate));
      bDelegates.push(delegate);
      return delegate;
    };
    const first = lumine.packages.serviceHub.provide("linter.registry", "1.0.0", a);
    const middle = lumine.packages.serviceHub.provide("linter.registry", "1.0.0", b);
    const newest = lumine.packages.serviceHub.provide("linter.registry", "1.0.0", a);
    providers.push(first, middle, newest);
    assert.equal(main.indie, aDelegates.at(-1));
    const newestDelegate = main.indie;
    newest.dispose();
    assert.equal(destroyed.has(newestDelegate), true);
    assert.equal(main.indie, bDelegates.at(-1));
    const middleDelegate = main.indie;
    middle.dispose();
    assert.equal(destroyed.has(middleDelegate), true);
    assert.equal(main.indie, aDelegates.at(-1));
    assert.equal(destroyed.has(main.indie), false);
    first.dispose();
    assert.equal(destroyed.size, aDelegates.length + bDelegates.length);
  });

  it("disposes a staged old real Indie delegate without replacing a reentrant current owner", () => {
    const api = linterMain.provideLinterRegistry();
    const destroyed = [];
    let replacement, retired, lease;
    const provider = lumine.packages.serviceHub.provide("linter.registry", "1.0.0", (options) => {
      retired = api(options);
      retired.onDidDestroy(() => destroyed.push(retired));
      main.deactivate();
      main.activate();
      lease = main.consumeLinterRegistry(api);
      replacement = main.indie;
      replacement.onDidDestroy(() => destroyed.push(replacement));
      return retired;
    });
    providers.push(provider);
    assert.equal(main.indie, replacement);
    assert.deepEqual(destroyed, [retired]);
    lease.dispose();
    assert.deepEqual(destroyed, [retired, replacement]);
  });
});
