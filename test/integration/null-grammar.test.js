const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("spell-check with no grammar", () => {
  let editor, main;
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", false);
    main = (await lumine.packages.activatePackage(path.resolve(__dirname, "../.."))).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("misspeled word");
  });
  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("spell-check");
    lumine.config.unset("spell-check.useSystem");
    lumine.config.unset("spell-check.useLocales");
  });

  it("retires old correction actions across None and a resumed grammar", (t) => {
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    const checker = main.checkerFor(editor);
    t.mock.method(checker, "correctionsAt", () => ({
      range: [
        [0, 0],
        [0, 9],
      ],
      corrections: [{ label: "Correct", isSuggestion: true, suggestion: "correct" }],
    }));
    const [action] = main.provideIntentionsList().getIntentions({
      textEditor: editor,
      bufferPosition: [0, 0],
    });
    t.mock.method(main, "applyCorrection");
    editor.setGrammar(lumine.grammars.nullGrammar);
    action.selected();
    editor.setGrammar(grammar);
    main.checkerFor(editor);
    action.selected();
    assert.equal(main.applyCorrection.mock.callCount(), 0);
    assert.equal(editor.getText(), "misspeled word");
  });

  it("drops cached corrections, skips even explicit selections and resumes on a grammar", async (t) => {
    const grammar = lumine.grammars.grammarForScopeName("text.plain");
    editor.setGrammar(grammar);
    const checker = main.checkerFor(editor);
    checker.setSelectionMessages([
      {
        location: {
          position: [
            [0, 0],
            [0, 9],
          ],
        },
      },
    ]);
    checker.messages = [
      {
        location: {
          position: [
            [0, 0],
            [0, 9],
          ],
        },
      },
    ];
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.deepEqual(checker.messages, []);
    assert.deepEqual(checker.selectionMessages, []);
    assert.equal(main.checkerFor(editor), null);
    const queue = require("../../lib/spell-check-queue");
    const manager = { check: t.mock.fn() };
    t.mock.method(editor.getBuffer(), "getText");
    assert.deepEqual(await queue.check(manager, editor), []);
    assert.equal(manager.check.mock.callCount(), 0);
    assert.ok(!(editor.getBuffer().getText.mock.callCount() > 0));
    t.mock.method(main, "getInstance");
    editor.selectAll();
    await main.checkSpelling({ target: editor.getElement() });
    assert.equal(main.getInstance.mock.callCount(), 0);
    editor.setGrammar(grammar);
    assert.notEqual(main.checkerFor(editor), checker);
    assert.equal(main.checkerFor(editor).spellCheckCurrentGrammar(), true);
  });

  it("retires a captured correction menu across None without flattening the buffer", (t) => {
    const grammar = editor.getGrammar();
    const checker = main.checkerFor(editor);
    checker.messages = [
      {
        location: {
          position: [
            [0, 0],
            [0, 9],
          ],
        },
      },
    ];
    editor.setCursorBufferPosition([0, 3]);
    const read = t.mock.method(editor.getBuffer(), "getText", () => {
      throw new Error("No full-text menu snapshot");
    });
    const context = main.correctionContext({ target: editor.element }, main.activation);
    assert.equal(context.isCurrent(), true);
    editor.setGrammar(lumine.grammars.nullGrammar);
    assert.equal(context.isCurrent(), false);
    editor.setGrammar(grammar);
    assert.equal(context.isCurrent(), false);
    assert.equal(read.mock.callCount(), 0);
  });
});
