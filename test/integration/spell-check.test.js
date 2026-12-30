const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { scopeDescriptorMatchesSelector } = require("../../lib/scope-helper");

describe("spell-check", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let editor;
  let main;
  let linter;

  // What the linter would be told, and the words those messages cover.
  const lint = () => linter.lint(editor);
  const wordsIn = (messages) =>
    messages.map((message) => editor.getTextInBufferRange(message.location.position));

  beforeEach(async () => {
    lumine.config.set("spell-check.grammars", ["source.js"]);
    lumine.config.set("spell-check.excludedScopes", []);
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", true);
    lumine.config.set("spell-check.locales", ["en-US"]);
    lumine.config.set("spell-check.knownWords", []);
    lumine.config.unset("spell-check.addKnownWords");
    lumine.config.unset("spell-check.severity");

    await lumine.packages.activatePackage("language-javascript");
    window.attachToDOM(lumine.views.getView(lumine.workspace));
    editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
    const pack = await lumine.packages.activatePackage("spell-check");
    main = pack.mainModule;
    linter = main.provideLinter();
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("spell-check");
    editor.destroy();
  });

  describe("diagnostic refresh", () => {
    it("refreshes the active file for settings and the dispatch document for a toggle", async (t) => {
      const active = await lumine.workspace.open();
      active.setGrammar(editor.getGrammar());
      const lintEditor = t.mock.fn(async () => {});
      const edge = lumine.packages.serviceHub.provide("linter.lint", "1.0.0", { lintEditor });
      try {
        lumine.config.set("spell-check.severity", "error");
        assert.equal(lintEditor.mock.callCount(), 1);
        const [target, options] = lintEditor.mock.calls.at(-1).arguments;
        assert.equal(target, active);
        assert.equal(options.signal.aborted, false);

        lumine.commands.dispatch(editor.getElement(), "spell-check:toggle");
        assert.equal(lintEditor.mock.calls.at(-1).arguments[0], editor);
        assert.equal(lintEditor.mock.callCount(), 2);
      } finally {
        edge.dispose();
        active.destroy();
      }
    });

    it("cancels the retired provider's pass and restores the existing edge", async (t) => {
      const base = { lintEditor: t.mock.fn(async () => {}) };
      const pending = Promise.withResolvers();
      const override = {
        lintEditor: t.mock.fn(() => pending.promise),
      };
      const baseLease = main.consumeLinterLint(base);
      const overrideLease = main.consumeLinterLint(override);
      try {
        const request = main.relintActiveDocument();
        const { signal } = override.lintEditor.mock.calls.at(-1).arguments[1];
        overrideLease.dispose();
        assert.equal(signal.aborted, true);
        await main.relintActiveDocument();
        assert.equal(base.lintEditor.mock.callCount(), 1);
        const [target, options] = base.lintEditor.mock.calls.at(-1).arguments;
        assert.equal(target, editor);
        assert.equal(options.signal.aborted, false);
        pending.resolve();
        await request;
      } finally {
        pending.resolve();
        overrideLease.dispose();
        baseLease.dispose();
      }
    });
  });

  describe("the linter it provides", () => {
    it("keeps correction shortcuts off readonly editors while allowing checks", () => {
      const sink = main.consumeLinterRegistry(() => ({
        setAllMessages() {},
        clearMessages() {},
        dispose() {},
      }));
      const target = editor.getElement();
      assert.ok(
        lumine.keymaps.findKeyBindings({ target, command: "spell-check:correct-misspelling" })
          .length > 0,
      );
      target.setAttribute("readonly", "");
      assert.equal(lumine.commands.canDispatch(target, "spell-check:check-spelling"), true);
      assert.equal(lumine.commands.canDispatch(target, "spell-check:correct-misspelling"), false);
      assert.equal(
        lumine.keymaps.findKeyBindings({ target, command: "spell-check:correct-misspelling" })
          .length,
        0,
      );
      sink.dispose();
    });

    it("keeps editor commands unavailable on the workspace and toggles the dispatch editor", async () => {
      editor.setText("thiss");
      assert.equal((await lint()).length, 1);
      const other = await lumine.workspace.open();
      try {
        other.setGrammar(editor.getGrammar());
        other.setText("thiss");
        assert.equal((await linter.lint(other)).length, 1);
        for (const command of [
          "toggle",
          "correct-misspelling",
          "add-known-word",
          "check-spelling",
        ]) {
          assert.equal(
            lumine.commands.canDispatch(lumine.workspace.getElement(), `spell-check:${command}`),
            false,
          );
        }
        lumine.commands.dispatch(editor.getElement(), "spell-check:toggle");
        assert.deepEqual(await lint(), []);
        assert.equal((await linter.lint(other)).length, 1);
      } finally {
        other.destroy();
      }
    });

    it("describes itself the way the service requires", () => {
      assert.equal(linter.name, "Spell Check");
      assert.equal(linter.scope, "file");
      assert.equal(linter.lintsOnChange, true);
      assert.equal(linter.markerInvalidation, "inside");
      // Every editor arrives, because the `grammars` setting understands
      // descendant scopes that `grammarScopes` cannot express.
      assert.deepEqual(linter.grammarScopes, ["*"]);
    });

    it("reports a misspelling and leaves correctly spelled words alone", async () => {
      editor.setText("This sentence has thiss misspelling");

      const messages = await lint();

      assert.deepEqual(wordsIn(messages), ["thiss"]);
      assert.equal(messages[0].severity, "hint");
      assert.equal(messages[0].excerpt, "thiss is not in the dictionary");
    });

    it("uses the checked text for every diagnostic without rereading editor ranges", async (t) => {
      editor.setText("thiss\r\ngood documnet");
      const read = t.mock.method(editor, "getTextInBufferRange");
      assert.deepEqual(
        (await lint()).map((message) => message.excerpt),
        ["thiss is not in the dictionary", "documnet is not in the dictionary"],
      );
      assert.equal(read.mock.callCount(), 0);
    });

    it("reports the severity the setting asks for", async () => {
      lumine.config.set("spell-check.severity", "error");
      editor.setText("thiss");

      assert.equal((await lint())[0].severity, "error");
    });

    it("locates a message by path once the buffer has one", async () => {
      const filePath = path.join(__dirname, "../../spec", "fixtures", "service-checker.js");
      editor.getBuffer().setPath(filePath);
      editor.setText("thiss");

      assert.equal((await lint())[0].location.file, filePath);
    });

    // A buffer that has never been saved has no path, so the message names the
    // buffer. Untitled buffers are in the default grammar list, so this is the
    // ordinary case rather than an edge one.
    it("locates a message by buffer while the buffer has no path", async () => {
      editor.setText("thiss");

      const [message] = await lint();
      assert.equal(message.location.file, undefined);
      assert.equal(message.location.buffer, editor.getBuffer());
    });

    it("clears its messages for a grammar that is not checked", async () => {
      lumine.config.set("spell-check.grammars", ["text.plain"]);
      editor.setText("thiss");

      assert.deepEqual(await lint(), []);
    });

    it("honors the known-word list", async () => {
      lumine.config.set("spell-check.knownWords", ["thiss"]);
      editor.setText("thiss");

      assert.deepEqual(await lint(), []);
    });

    it("checks again when the known-word list changes during a split view's lint", async (t) => {
      editor.setText("thiss");
      const other = editor.copy();
      let releaseCheck;
      const checkGate = new Promise((resolve) => {
        releaseCheck = resolve;
      });
      try {
        lumine.workspace.getActivePane().splitRight({ items: [other], activate: false });
        const manager = main.getInstance(main.globalArgs);
        const dictionaryCheck = manager.check.bind(manager);
        let firstResult;
        const check = t.mock.method(manager, "check", (args, text) => {
          const result = dictionaryCheck(args, text);
          if (firstResult) return result;
          firstResult = result;
          return checkGate.then(() => result);
        });

        const first = lint();
        await conditionPromise(() => firstResult);
        assert.equal((await firstResult).misspellings.length, 1);
        lumine.config.set("spell-check.knownWords", ["thiss"]);
        const second = linter.lint(other);
        assert.equal(check.mock.callCount(), 1);

        releaseCheck();
        assert.equal(await first, null);
        assert.deepEqual(await second, []);
        assert.equal(check.mock.callCount(), 2);
      } finally {
        releaseCheck();
        other.destroy();
      }
    });

    it("clears its messages for an editor checking has been toggled off in", async () => {
      editor.setText("thiss");
      assert.equal((await lint()).length, 1);

      lumine.commands.dispatch(editor.getElement(), "spell-check:toggle");

      assert.deepEqual(await lint(), []);
    });

    it("reports again once checking is toggled back on", async () => {
      editor.setText("thiss");
      lumine.commands.dispatch(editor.getElement(), "spell-check:toggle");
      assert.deepEqual(await lint(), []);

      lumine.commands.dispatch(editor.getElement(), "spell-check:toggle");

      assert.equal((await lint()).length, 1);
    });
  });

  // Which editors are checked at all is the linter's question now — documents
  // only, plus whatever a package registered through `linter.editors` — so the
  // provider declares nothing about it.
  describe("which editors it asks for", () => {
    it("declares no editor target of its own", () => {
      assert.equal("editors" in linter, false);
    });

    // A buffer nobody has saved yet is still a document, which is why the
    // narrowed default does not cost the untitled case.
    it("still reports for an editor with no path", async () => {
      editor.setText("documnet");

      assert.equal((await lint()).length, 1);
    });
  });

  describe("explicit spelling checks", () => {
    let published;

    beforeEach(() => {
      published = [];
      main.consumeLinterRegistry(() => ({
        name: "Spell Check/Selection",
        setAllMessages: (messages) => published.push(messages),
        clearMessages: () => published.push("cleared"),
        dispose: () => {},
      }));
    });

    const checkSpelling = () => main.checkSpelling({ target: lumine.views.getView(editor) });

    it("reports only what is selected, at its buffer position", async () => {
      editor.setText("line one\nhas a documnet here\n");
      editor.setSelectedBufferRange([
        [1, 6],
        [1, 14],
      ]);

      await checkSpelling();

      assert.equal(published.length, 1);
      assert.equal(published[0].length, 1);
      assert.deepEqual(published[0][0].location.position, [
        [1, 6],
        [1, 14],
      ]);
      assert.equal(editor.getTextInBufferRange(published[0][0].location.position), "documnet");
    });

    // Only the first row of a selection starts partway along a buffer row, so
    // only its columns shift.
    it("offsets a selection that starts mid-line and spans rows", async () => {
      editor.setText("line one\nhas a documnet here\n");
      editor.setSelectedBufferRange([
        [0, 5],
        [1, 18],
      ]);

      await checkSpelling();

      const words = published[0].map((m) => editor.getTextInBufferRange(m.location.position));
      assert.deepEqual(words, ["documnet"]);
    });

    // The whole point: the text a user selects is usually text `grammars` does
    // not cover, whose ordinary lint reports nothing.
    it("checks a selection in a grammar that is not checked at all", async () => {
      lumine.config.set("spell-check.grammars", ["text.restructuredtext"]);
      editor.setText("a documnet here");
      assert.deepEqual(await lint(), []);

      editor.setSelectedBufferRange([
        [0, 2],
        [0, 10],
      ]);
      await checkSpelling();

      assert.equal(published[0].length, 1);
    });

    it("reports every selection when there are several", async () => {
      editor.setText("documnet and mispelled\n");
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 8],
        ],
        [
          [0, 13],
          [0, 22],
        ],
      ]);

      await checkSpelling();

      assert.equal(published[0].length, 2);
    });

    it("locates a selection by buffer while the buffer has no path", async () => {
      editor.setText("a documnet here");
      editor.setSelectedBufferRange([
        [0, 2],
        [0, 10],
      ]);

      await checkSpelling();

      assert.equal(published[0][0].location.buffer, editor.getBuffer());
      assert.equal(published[0][0].location.file, undefined);
    });

    it("checks the whole buffer when every selection is empty", async () => {
      editor.setText("a documnet here\na mispelled word");
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 0],
        ],
        [
          [1, 0],
          [1, 0],
        ],
      ]);
      await checkSpelling();

      assert.equal(published.length, 1);
      assert.deepEqual(wordsIn(published[0]), ["documnet", "mispelled"]);
      assert.deepEqual(
        published[0].map((message) => message.location.position),
        [
          [
            [0, 2],
            [0, 10],
          ],
          [
            [1, 2],
            [1, 11],
          ],
        ],
      );
      assert.equal(published[0][0].location.buffer, editor.getBuffer());
      assert.notEqual(main.checkers.get(editor).correctionsAt([1, 4]), null);
    });

    it("checks only allowed descendant scopes and preserves exclusions for a whole file", async () => {
      lumine.config.set("spell-check.grammars", ["source.js comment"]);
      lumine.config.set("spell-check.excludedScopes", ["comment.block"]);
      editor.setText('// thiss\nconst text = "thatt";\n/* documnet */');
      editor.setCursorBufferPosition([1, 0]);
      for (const [position, prefix] of [
        [[0, 3], "comment.line"],
        [[1, 15], "string.quoted"],
        [[2, 3], "comment.block"],
      ]) {
        await conditionPromise(() =>
          editor
            .scopeDescriptorForBufferPosition(position)
            .getScopesArray()
            .some((scope) => scope.startsWith(prefix)),
        );
      }

      await checkSpelling();

      assert.equal(published.length, 1);
      assert.deepEqual(wordsIn(published[0]), ["thiss"]);
      assert.deepEqual(published[0][0].location.position, [
        [0, 3],
        [0, 8],
      ]);
    });

    it("skips a whole file whose grammar is not checked", async (t) => {
      lumine.config.set("spell-check.grammars", ["text.restructuredtext"]);
      editor.setText("a documnet here");
      editor.setCursorBufferPosition([0, 0]);
      const manager = main.getInstance(main.globalArgs);
      t.mock.method(manager, "check");

      await checkSpelling();

      assert.deepEqual(published, [[]]);
      assert.equal(manager.check.mock.callCount(), 0);
    });

    it("checks only nonempty selections and bypasses scope settings when some cursors have no selection", async () => {
      lumine.config.set("spell-check.grammars", []);
      lumine.config.set("spell-check.excludedScopes", ["source.js"]);
      editor.setText("documnet and mispelled");
      editor.setSelectedBufferRanges([
        [
          [0, 0],
          [0, 0],
        ],
        [
          [0, 13],
          [0, 22],
        ],
      ]);

      await checkSpelling();

      assert.equal(published.length, 1);
      assert.deepEqual(wordsIn(published[0]), ["mispelled"]);
    });

    it("cancels a whole file's pending grammar wait when its results are cleared", async (t) => {
      lumine.config.set("spell-check.grammars", ["source.js comment"]);
      editor.setText("// thiss");
      editor.setCursorBufferPosition([0, 0]);
      let signal;
      const whenGrammarSettled = t.mock.method(editor, "whenGrammarSettled", (options) => {
        signal = options.signal;
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      });
      const pending = checkSpelling();
      await conditionPromise(() => whenGrammarSettled.mock.callCount() > 0);

      lumine.commands.dispatch(
        lumine.workspace.getElement(),
        "spell-check:clear-checked-selection",
      );
      await pending;

      assert.equal(signal.aborted, true);
      assert.deepEqual(published, ["cleared"]);
    });

    it("says so when a whole file has no misspellings", async (t) => {
      t.mock.method(lumine.notifications, "addInfo", () => {});
      editor.setText("every word here is correct");
      editor.setCursorBufferPosition([0, 0]);

      await checkSpelling();

      assert.deepEqual(published, [[]]);
      globalThis.assertCalledWith(lumine.notifications.addInfo, "No misspellings in the file.");
    });

    it("says so when the selection has no misspellings", async (t) => {
      t.mock.method(lumine.notifications, "addInfo", () => {});
      editor.setText("every word here is correct");
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 26],
      ]);

      await checkSpelling();

      assert.deepEqual(published[0], []);
      globalThis.assertCalledWith(
        lumine.notifications.addInfo,
        "No misspellings in the selection.",
      );
    });

    it("replaces the previous results rather than adding to them", async () => {
      editor.setText("documnet and mispelled\n");
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 8],
      ]);
      await checkSpelling();
      editor.setSelectedBufferRange([
        [0, 13],
        [0, 22],
      ]);
      await checkSpelling();

      assert.equal(published.length, 2);
      assert.equal(published[1].length, 1);
      assert.equal(editor.getTextInBufferRange(published[1][0].location.position), "mispelled");
    });

    it("clears them on request", () => {
      lumine.commands.dispatch(
        lumine.views.getView(lumine.workspace),
        "spell-check:clear-checked-selection",
      );

      assert.deepEqual(published, ["cleared"]);
    });

    // The linter shows these, so they are underlined like anything else — and a
    // word you can see marked has to be a word you can act on. They reach the
    // corrections through the checker, the same way the buffer's own
    // misspellings do, even though an ordinary lint of this file reports none.
    describe("the corrections for them", () => {
      beforeEach(async () => {
        // A grammar the `grammars` setting does not cover: the case the command
        // exists for, and the one where `lint` contributes nothing.
        lumine.config.set("spell-check.grammars", ["source.gfm"]);
        editor.setText("a documnet here");
        editor.setSelectedBufferRange([
          [0, 2],
          [0, 10],
        ]);
        await checkSpelling();
      });

      it("offers them at the cursor", () => {
        const found = main.checkers.get(editor).correctionsAt([0, 4]);

        assert.notEqual(found, null);
        assert.ok(found.corrections.map((correction) => correction.label).includes("document"));
      });

      it("offers them through the autocomplete provider", async () => {
        const suggestions = await main.provideAutocomplete().getSuggestions({
          editor,
          bufferPosition: [0, 4],
          activatedManually: true,
        });

        assert.ok(suggestions.map((suggestion) => suggestion.text).includes("document"));
      });

      it("adds one to Known Words by command", () => {
        lumine.config.set("spell-check.knownWords", []);
        editor.setCursorBufferPosition([0, 4]);

        lumine.commands.dispatch(lumine.views.getView(editor), "spell-check:add-known-word");

        assert.ok(lumine.config.get("spell-check.knownWords").includes("documnet"));
      });

      it("forgets them once the results are cleared", () => {
        lumine.commands.dispatch(
          lumine.views.getView(lumine.workspace),
          "spell-check:clear-checked-selection",
        );

        assert.equal(main.checkers.get(editor).correctionsAt([0, 4]), null);
      });

      // An ordinary lint replaces `messages`; these live beside it and must
      // survive that, or they would vanish on the next keystroke.
      it("survives an ordinary lint of the same buffer", async () => {
        await lint();

        assert.notEqual(main.checkers.get(editor).correctionsAt([0, 4]), null);
      });
    });

    // A selection check and the ongoing check of the same buffer are different
    // questions; neither may cancel the other.
    it("checks a manual selection independently of the buffer's own lint", async (t) => {
      lumine.config.set("spell-check.grammars", ["source.js comment"]);
      const text = "// thiss\nconst documnet = 1;";
      editor.setText(text);
      editor.setSelectedBufferRange([
        [1, 6],
        [1, 14],
      ]);
      const check = t.mock.method(main.getInstance(main.globalArgs), "check");

      const buffered = lint();
      await checkSpelling();

      assert.deepEqual(wordsIn(await buffered), ["thiss"]);
      assert.deepEqual(wordsIn(published[0]), ["documnet"]);
      assert.deepEqual(published[0][0].location.position, [
        [1, 6],
        [1, 14],
      ]);
      assert.equal(check.mock.callCount(), 2);
      assert.deepEqual(
        globalThis.callArgs(check).map(([, checkedText]) => checkedText),
        [text, "documnet"],
      );
    });

    it("shares identical selected text and publishes only the latest view's range", async (t) => {
      editor.setText("documnet\nthe documnet");
      editor.setSelectedBufferRange([
        [0, 0],
        [0, 8],
      ]);
      const other = editor.copy();
      const otherSelection = [
        [1, 4],
        [1, 12],
      ];
      try {
        lumine.workspace.getActivePane().splitRight({ items: [other], activate: false });
        other.setSelectedBufferRange(otherSelection);
        const check = t.mock.method(main.getInstance(main.globalArgs), "check");

        lumine.commands.dispatch(editor.getElement(), "spell-check:check-spelling");
        lumine.commands.dispatch(other.getElement(), "spell-check:check-spelling");
        await conditionPromise(() => published.length > 0);

        assert.equal(check.mock.callCount(), 1);
        assert.equal(check.mock.calls[0].arguments[1], "documnet");
        assert.deepEqual(
          published.map((messages) => messages.map(({ location }) => location.position)),
          [[otherSelection]],
        );
      } finally {
        other.destroy();
      }
    });
  });

  describe("scope filtering", () => {
    // Scope filtering can only work once the grammar has parsed, and which
    // parse completes asynchronously. Wait until the editor reports a comment
    // scope where we put one.
    const commentIsParsed = (position) =>
      conditionPromise(() =>
        editor
          .scopeDescriptorForBufferPosition(position)
          .getScopesArray()
          .some((scope) => scope.startsWith("comment")),
      );

    it("skips a misspelling whose scope is excluded", async () => {
      lumine.config.set("spell-check.excludedScopes", ["comment"]);
      editor.setText("// thiss");
      await commentIsParsed([0, 3]);

      assert.deepEqual(await lint(), []);
    });

    it("reports the same misspelling once nothing excludes its scope", async () => {
      editor.setText("// thiss");
      await commentIsParsed([0, 3]);

      assert.deepEqual(wordsIn(await lint()), ["thiss"]);
    });

    it("checks only the named descendant scope when the setting names one", async () => {
      lumine.config.set("spell-check.grammars", ["source.js comment"]);
      editor.setText("// thiss\nthatt();");
      await commentIsParsed([0, 3]);

      const messages = await lint();
      assert.deepEqual(wordsIn(messages), ["thiss"]);
      // A raw range pair, not a `Range`: normalizing these into the editor's
      // types is the linter's job, not the provider's.
      assert.equal(messages[0].location.position[0][0], 0);
    });

    it("shares the raw check between split views and filters scopes in each view", async (t) => {
      lumine.config.set("spell-check.grammars", ["source.js comment"]);
      editor.setText("// thiss\nthatt();");
      const other = editor.copy();
      let releaseGrammar;
      const grammarGate = new Promise((resolve) => {
        releaseGrammar = resolve;
      });
      try {
        lumine.workspace.getActivePane().splitRight({ items: [other], activate: false });
        assert.equal(other.getBuffer(), editor.getBuffer());
        const check = t.mock.method(main.getInstance(main.globalArgs), "check");
        const firstScopes = t.mock.method(editor, "getScopeDescriptorsForBufferPositions");
        const otherScopes = t.mock.method(other, "getScopeDescriptorsForBufferPositions");
        const whenGrammarSettled = editor.whenGrammarSettled.bind(editor);
        t.mock.method(editor, "whenGrammarSettled", async (options) => {
          await grammarGate;
          return whenGrammarSettled(options);
        });

        const first = lint();
        const otherMessages = await linter.lint(other);
        assert.deepEqual(wordsIn(otherMessages), ["thiss"]);
        assert.equal(otherScopes.mock.callCount(), 1);
        assert.equal(firstScopes.mock.callCount(), 0);

        releaseGrammar();
        const firstMessages = await first;
        assert.deepEqual(wordsIn(firstMessages), ["thiss"]);
        assert.notEqual(firstMessages[0].location.position, otherMessages[0].location.position);
        assert.equal(firstScopes.mock.callCount(), 1);
        assert.equal(check.mock.callCount(), 1);
      } finally {
        releaseGrammar();
        other.destroy();
      }
    });

    it("does not resolve scope descriptors when nothing narrows the buffer", async (t) => {
      t.mock.method(editor, "getScopeDescriptorsForBufferPositions");
      editor.setText("thiss and thatt");

      assert.equal((await lint()).length, 2);
      // Every checked grammar is a bare root scope and nothing is excluded, so
      // no descriptor can change the outcome and none should be asked for.
      assert.equal(editor.getScopeDescriptorsForBufferPositions.mock.callCount(), 0);
    });

    it("resolves scope descriptors once something does narrow the buffer", async (t) => {
      lumine.config.set("spell-check.excludedScopes", ["comment"]);
      t.mock.method(editor, "getScopeDescriptorsForBufferPositions");
      editor.setText("thiss and thatt");

      await lint();

      assert.equal(editor.getScopeDescriptorsForBufferPositions.mock.callCount(), 1);
    });
  });

  // Code is not prose. The default Excluded Scopes keep it out of the check:
  // fenced and indented blocks and the fence's own info string, inline spans,
  // and embedded source regions, whatever language the fence names.
  describe("code inside a prose grammar", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage("language-gfm");
      lumine.config.set("spell-check.grammars", ["source.gfm"]);
      lumine.config.set(
        "spell-check.excludedScopes",
        require("../../package.json").configSchema.excludedScopes.default,
      );
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.gfm"));
      assert.equal(await editor.whenGrammarSettled(), true);
    });

    it("ships defaults that exclude code", () => {
      const excludedScopes = require("../../package.json").configSchema.excludedScopes.default;
      for (const scope of ["markup.raw", "markup.code", "meta.embedded"]) {
        assert.ok(excludedScopes.includes(scope));
      }
    });

    it("reports prose misspellings and leaves every kind of code alone", async () => {
      editor.setText(
        "# One heddingmistak\n" +
          "\n" +
          "Prose with a prosemistak and `inlinemistak` span.\n" +
          "\n" +
          "```js\n" +
          "const fencedmistak = 1;\n" +
          "```\n" +
          "\n" +
          "    indentedmistak block\n",
      );
      // The inline span's scopes come from an injected grammar, so wait until
      // they are actually in the tree before asking for messages.
      await editor.whenGrammarSettled();
      const [descriptor] = await editor.getScopeDescriptorsForBufferPositions([[2, 32]]);
      assert.equal(
        descriptor.getScopesArray().some((scope) => /markup\.raw|meta\.embedded/.test(scope)),
        true,
      );

      assert.deepEqual(wordsIn(await lint()), ["heddingmistak", "prosemistak"]);
    });

    it("leaves the README's HTML picture markup out of prose results", async () => {
      await lumine.packages.activatePackage("language-html");
      editor.setText(
        "A prosemistak outside the picture.\n" +
          "\n" +
          "<picture>\n" +
          '  <source media="(prefers-color-scheme: dark)" srcset="resources/brand/banner-dark.png">\n' +
          '  <img src="resources/brand/banner.png" alt="Lumine — your editor, your way." width="1600">\n' +
          "</picture>\n",
      );

      assert.deepEqual(wordsIn(await lint()), ["prosemistak"]);
    });

    it("checks inline and block HTML text while excluding tags and attributes", async () => {
      await lumine.packages.activatePackage("language-html");
      editor.setText(
        "Text <custommistak attributemistak=\"doublemistak\" singlemistak='singlevaluemistak' baremistak=unquotedmistak>inlinemistak</custommistak>.\n" +
          "\n" +
          "<div>\n" +
          "blockmistak\n" +
          "</div>\n",
      );

      assert.deepEqual(wordsIn(await lint()), ["inlinemistak", "blockmistak"]);
    });

    it("checks HTML attribute values again when the exclusions are cleared", async () => {
      await lumine.packages.activatePackage("language-html");
      editor.setText('<span title="thiss">thiss</span>\n');
      lumine.config.set("spell-check.excludedScopes", []);

      assert.deepEqual(wordsIn(await lint()), ["thiss", "thiss"]);
    });

    it("uses the public waiter for an editor whose parse is already settled", async (t) => {
      editor.setText("Prose with a prosemistak.\n");
      assert.equal(await editor.whenGrammarSettled(), true);
      const whenGrammarSettled = t.mock.method(editor, "whenGrammarSettled");

      assert.deepEqual(wordsIn(await lint()), ["prosemistak"]);
      globalThis.assertCalledWith(whenGrammarSettled, { signal: undefined });
    });

    // The linter lints an editor as it opens, before it is attached to
    // anything, and a language mode that has not parsed does not refuse a
    // scope descriptor — it answers every position with the root scope alone,
    // so nothing is `markup.raw` yet and nothing is excluded. Nothing re-lints
    // once parsing catches up either, so a check that came back first left
    // every fenced block and inline span in the buffer underlined until the
    // next edit.
    it("holds its messages until the grammar has settled", async (t) => {
      editor.setText("Prose with a prosemistak and `inlinemistak` span.\n");
      const checker = main.checkerFor(editor);
      const settleGrammar = editor.whenGrammarSettled.bind(editor);
      let releaseParsing;
      const parsingReleased = new Promise((resolve) => (releaseParsing = resolve));
      // Releasing the test gate must still await the real injected grammar work.
      const whenGrammarSettled = t.mock.method(editor, "whenGrammarSettled", (options) =>
        parsingReleased.then(() => settleGrammar(options)),
      );

      let messages = null;
      const pending = checker.lint().then((result) => (messages = result));
      // The check itself has come back by now; only the wait is left.
      await conditionPromise(() => whenGrammarSettled.mock.callCount() > 0);
      assert.equal(messages, null);

      releaseParsing(true);
      await pending;

      assert.deepEqual(wordsIn(messages), ["prosemistak"]);
    });

    it("returns null when a grammar change invalidates the pending parse", async (t) => {
      editor.setText("a prosemistak here\n");
      const checker = main.checkerFor(editor);
      const whenGrammarSettled = t.mock.method(
        editor,
        "whenGrammarSettled",
        () =>
          new Promise((resolve) => {
            const subscription = editor.onDidChangeGrammar(() => {
              subscription.dispose();
              resolve(false);
            });
          }),
      );

      const pending = checker.lint();
      await conditionPromise(() => whenGrammarSettled.mock.callCount() > 0);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));

      assert.equal(await pending, null);
    });

    it("gives up the wait when the editor goes away", async (t) => {
      const fresh = await lumine.workspace.open();
      fresh.setGrammar(lumine.grammars.grammarForScopeName("source.gfm"));
      fresh.setText("a prosemistak here\n");
      const checker = main.checkerFor(fresh);
      const whenGrammarSettled = t.mock.method(
        fresh,
        "whenGrammarSettled",
        () =>
          new Promise((resolve) => {
            const subscription = fresh.onDidDestroy(() => {
              subscription.dispose();
              resolve(false);
            });
          }),
      );

      const pending = checker.lint();
      await conditionPromise(() => whenGrammarSettled.mock.callCount() > 0);
      fresh.destroy();

      // Null, not an empty array: the editor is gone, so there is nothing to
      // say about it rather than nothing wrong with it.
      assert.equal(await pending, null);
    });

    it("forwards an AbortSignal and returns null when it is aborted", async (t) => {
      editor.setText("a prosemistak here\n");
      const checker = main.checkerFor(editor);
      const controller = new AbortController();
      const whenGrammarSettled = t.mock.method(
        editor,
        "whenGrammarSettled",
        ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => resolve(false), { once: true });
          }),
      );

      const pending = checker.lint({ signal: controller.signal });
      await conditionPromise(() => whenGrammarSettled.mock.callCount() > 0);
      controller.abort();

      assert.equal(await pending, null);
      globalThis.assertCalledWith(whenGrammarSettled, { signal: controller.signal });
    });

    it("returns null when the waiter reports a parse error", async (t) => {
      editor.setText("a prosemistak here\n");
      const checker = main.checkerFor(editor);
      t.mock.method(editor, "whenGrammarSettled", () => Promise.resolve(false));
      const scopes = t.mock.method(editor, "scopeDescriptorForBufferPosition");

      assert.equal(await checker.lint(), null);
      assert.equal(scopes.mock.callCount(), 0);
    });
  });

  describe("the corrections", () => {
    let intentions;

    beforeEach(() => {
      intentions = main.provideIntentionsList();
    });

    const intentionsAt = (bufferPosition) =>
      intentions.getIntentions({ textEditor: editor, bufferPosition });

    it("does not apply an old correction to a replacement at the same coordinates", async () => {
      editor.setText("thiss");
      await lint();
      const offered = intentionsAt([0, 2]);
      const correction = offered.find((item) => item.title === "this");
      editor.setText("other");
      assert.deepEqual(intentionsAt([0, 2]), []);
      correction.selected();
      assert.equal(editor.getText(), "other");
    });

    it("looks up the last word of a dense result without scanning previous diagnostics", () => {
      const checker = main.checkerFor(editor);
      const reads = [];
      checker.messages = Array.from({ length: 10000 }, (_, i) => ({
        get location() {
          reads.push(i);
          return {
            position: [
              [i, 1],
              [i, 4],
            ],
          };
        },
      }));
      assert.deepEqual(checker.misspellingAt([9999, 4]).serialize(), [
        [9999, 1],
        [9999, 4],
      ]);
      assert.equal(checker.misspellingAt([9999, 5]), null);
      assert.ok(reads.length < 32);
    });

    it("offers the dictionary's suggestions at a misspelling", async () => {
      editor.setText("thiss");
      await lint();

      const offered = await intentionsAt([0, 2]);
      assert.ok(offered.length > 0);
      assert.ok(offered.map((intention) => intention.title).includes("this"));
    });

    it("offers nothing away from a misspelling", async () => {
      editor.setText("correct thiss");
      await lint();

      assert.deepEqual(await intentionsAt([0, 2]), []);
    });

    it("offers nothing before anything has been checked", async () => {
      editor.setText("thiss");

      assert.deepEqual(await intentionsAt([0, 2]), []);
    });

    it("applies the correction it is asked for", async () => {
      editor.setText("thiss");
      await lint();
      const offered = await intentionsAt([0, 2]);
      const correction = offered.find((intention) => intention.title === "this");

      await correction.selected();

      assert.equal(editor.getText(), "this");
    });

    it("offers the known-word action by default", async () => {
      editor.setText("thiss");
      await lint();

      const offered = await intentionsAt([0, 2]);

      assert.ok(offered.map((intention) => intention.title).includes("Add to Known Words"));
    });

    // What the setting governs: the code action, not the capability.
    it("withholds that action from the code actions when the setting is off", async () => {
      lumine.config.set("spell-check.addKnownWords", false);
      editor.setText("thiss");
      await lint();

      const offered = await intentionsAt([0, 2]);

      assert.ok(offered.length > 0);
      assert.ok(!offered.map((intention) => intention.title).includes("Add to Known Words"));
    });

    // The command is the user asking outright, so it needs no permission from a
    // setting about what a menu offers.
    it("still adds the word by command with the setting off", async () => {
      lumine.config.set("spell-check.addKnownWords", false);
      lumine.config.set("spell-check.knownWords", []);
      editor.setText("thiss");
      await lint();
      editor.setCursorBufferPosition([0, 2]);

      lumine.commands.dispatch(lumine.views.getView(editor), "spell-check:add-known-word");

      assert.deepEqual(lumine.config.get("spell-check.knownWords"), ["thiss"]);
    });

    it("says so when there is no misspelling to add", async (t) => {
      t.mock.method(lumine.notifications, "addWarning", () => {});
      editor.setText("correct");
      await lint();
      editor.setCursorBufferPosition([0, 2]);

      lumine.commands.dispatch(lumine.views.getView(editor), "spell-check:add-known-word");

      assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
      assert.deepEqual(lumine.config.get("spell-check.knownWords"), []);
    });

    describe("the correction command", () => {
      const command = "spell-check:correct-misspelling";
      const register = (service) =>
        lumine.packages.serviceHub.provide("autocomplete.suggestion-list", "1.0.0", service);
      let service, registration;

      beforeEach((t) => {
        service = { activate: t.mock.fn(), cancel() {} };
        registration = register(service);
      });

      afterEach(() => registration.dispose());

      it("passes its replacement suggestions and the dispatch editor to a substitute", async () => {
        editor.setText("thiss");
        editor.setCursorBufferPosition([0, 2]);
        await lint();

        lumine.commands.dispatch(editor.getElement(), command);

        assert.equal(service.activate.mock.callCount(), 1);
        const [target, { suggestions = [] } = {}] = service.activate.mock.calls[0].arguments;
        assert.equal(target, editor);
        const correction = suggestions.find((suggestion) => suggestion.text === "this");
        assert.equal(correction?.text, "this");
        assert.deepEqual(
          correction?.ranges?.map((range) => range.serialize()),
          [
            [
              [0, 0],
              [0, 5],
            ],
          ],
        );
      });

      it("opens corrections for the dispatch target when it is a checked mini editor", () => {
        const miniEditor = lumine.workspace.buildTextEditor({ mini: true });
        const editorRegistration = lumine.textEditors.add(miniEditor, { role: "input" });
        const miniElement = lumine.views.getView(miniEditor);
        lumine.workspace.getElement().appendChild(miniElement);
        miniEditor.setGrammar(editor.getGrammar());
        miniEditor.setText("thiss");
        const range = miniEditor.getBuffer().getRange();
        main.checkers.set(miniEditor, {
          correctionsAt: () => ({
            range,
            corrections: [{ isSuggestion: true, suggestion: "this" }],
          }),
        });

        try {
          assert.equal(lumine.workspace.getActiveTextEditor(), editor);
          lumine.commands.dispatch(miniElement, command);

          assert.equal(service.activate.mock.callCount(), 1);
          const [target, { suggestions = [] } = {}] = service.activate.mock.calls[0].arguments;
          assert.equal(target, miniEditor);
          assert.deepEqual(
            suggestions.map((suggestion) => suggestion.text),
            ["this"],
          );
          assert.deepEqual(
            suggestions[0]?.ranges?.map((range) => range.serialize()),
            [
              [
                [0, 0],
                [0, 5],
              ],
            ],
          );
        } finally {
          editorRegistration.dispose();
          miniEditor.destroy();
        }
      });

      it("opens nothing from the command away from a misspelling", async () => {
        editor.setText("correct");
        await lint();

        lumine.commands.dispatch(editor.getElement(), command);

        assert.equal(service.activate.mock.callCount(), 0);
      });

      it("keeps live provider registrations and disables the command after the last is withdrawn", async (t) => {
        editor.setText("thiss");
        await lint();
        const target = editor.getElement();
        const replacement = { ...service, activate: t.mock.fn() };
        const override = register(replacement);
        const duplicate = register(service);
        try {
          registration.dispose();
          lumine.commands.dispatch(target, command);
          assert.equal(service.activate.mock.callCount(), 1);
          assert.equal(replacement.activate.mock.callCount(), 0);

          duplicate.dispose();
          lumine.commands.dispatch(target, command);
          assert.equal(replacement.activate.mock.callCount(), 1);

          override.dispose();
          assert.equal(lumine.commands.canDispatch(target, command), false);
          lumine.commands.dispatch(target, command);
          assert.equal(service.activate.mock.callCount(), 1);
          assert.equal(replacement.activate.mock.callCount(), 1);
        } finally {
          duplicate.dispose();
          override.dispose();
        }
      });
    });
  });

  // The corrections are autocomplete suggestions: one list in the editor, and
  // no picker of this package's own. Three fields carry the whole contract —
  // `ranges` for the geometry, the priorities for the ordering, and
  // `activatedManually` for when they appear at all.
  describe("the autocomplete provider", () => {
    let provider;

    beforeEach(() => {
      provider = main.provideAutocomplete();
    });

    const suggestionsAt = (bufferPosition, overrides = {}) =>
      provider.getSuggestions({
        editor,
        bufferPosition,
        activatedManually: true,
        ...overrides,
      });

    it("declares itself above the buffer's own words", () => {
      assert.equal(provider.scopeSelector, "*");
      assert.equal(provider.inclusionPriority, 100);
      assert.equal(provider.suggestionPriority, 100);
      // What the user typed says nothing about which correction applies.
      assert.equal(provider.filterSuggestions, false);
    });

    it("serves the editors packages register, not just the workspace center", () => {
      // Corrections follow the linter into editors watched under the `default`
      // label — the commit box — and a provider without labels never reaches
      // them.
      assert.deepEqual(provider.labels, ["workspace-center", "default"]);
    });

    it("replaces the whole misspelling through `ranges`", async () => {
      editor.setText("thiss");
      await lint();

      const suggestions = await suggestionsAt([0, 2]);

      assert.ok(suggestions.map((suggestion) => suggestion.text).includes("this"));
      const [first] = suggestions;
      // The cursor sits mid-word, so a prefix-based insertion would mangle it;
      // the range covers the misspelling however the menu was reached.
      assert.equal(first.ranges.length, 1);
      assert.deepEqual(first.ranges[0].serialize(), [
        [0, 0],
        [0, 5],
      ]);
    });

    // Typing a word raises the same `triggerKind` as asking for the menu, so
    // this flag is the only thing that separates them. Without it every prose
    // keystroke would offer corrections.
    it("offers nothing when the menu was not asked for", async () => {
      editor.setText("thiss");
      await lint();

      assert.deepEqual(await suggestionsAt([0, 2], { activatedManually: false }), []);
    });

    it("offers nothing away from a misspelling", async () => {
      editor.setText("correct thiss");
      await lint();

      assert.deepEqual(await suggestionsAt([0, 2]), []);
    });

    // A suggestion inserts text. Adding a word to the dictionary changes a
    // setting instead, so it is a command rather than a menu row that would
    // have to insert the word it already found there.
    it("leaves the known-word action out of the menu and does it by command", async () => {
      lumine.config.set("spell-check.addKnownWords", true);
      editor.setText("thiss");
      await lint();

      const suggestions = await suggestionsAt([0, 2]);
      assert.ok(!suggestions.map((suggestion) => suggestion.text).includes("Add to Known Words"));
      assert.equal(
        suggestions.every((suggestion) => suggestion.ranges),
        true,
      );

      editor.setCursorBufferPosition([0, 2]);
      lumine.commands.dispatch(lumine.views.getView(editor), "spell-check:add-known-word");

      assert.ok(lumine.config.get("spell-check.knownWords").includes("thiss"));
    });
  });

  it("removes service checkers when their registration is disposed", () => {
    const checkerPath = path.join(__dirname, "../../spec", "fixtures", "service-checker.js");
    const checker = require(checkerPath);
    checker.deactivated = false;
    const firstRegistration = main.consumeSpellCheckers(checkerPath);
    const secondRegistration = main.consumeSpellCheckers(checkerPath);

    assert.ok(main.instance.checkers.includes(checker));
    firstRegistration.dispose();

    assert.ok(main.instance.checkers.includes(checker));
    assert.equal(checker.deactivated, false);
    secondRegistration.dispose();

    assert.ok(!main.instance.checkers.includes(checker));
    assert.equal(checker.deactivated, true);
  });

  it("matches ordered descendant scopes and comma-separated alternatives", () => {
    const descriptor = ["source.js", "meta.function.js", "comment.block.js"];

    assert.equal(scopeDescriptorMatchesSelector(descriptor, "source comment"), true);
    assert.equal(scopeDescriptorMatchesSelector(descriptor, "string, comment.block"), true);
    assert.equal(scopeDescriptorMatchesSelector(descriptor, "comment source"), false);
  });
});
