const { it } = require("node:test");
const assert = require("node:assert/strict");

it("follows a shifted underline between automatic checks and drops a corrected word", async (t) => {
  await lumine.packages.activatePackage("language-text");
  const linter = (await lumine.packages.activatePackage("linter")).mainModule;
  const editor = await lumine.workspace.open();
  t.after(async () => {
    editor.destroy();
    await lumine.packages.deactivatePackage("spell-check");
    for (const setting of [
      "grammars",
      "excludedScopes",
      "useLocales",
      "useSystem",
      "locales",
      "knownWords",
    ])
      lumine.config.unset(`spell-check.${setting}`);
  });
  lumine.config.set("spell-check.grammars", [editor.getGrammar().scopeName]);
  lumine.config.set("spell-check.excludedScopes", []);
  lumine.config.set("spell-check.useLocales", true);
  lumine.config.set("spell-check.useSystem", false);
  lumine.config.set("spell-check.locales", ["en-US"]);
  lumine.config.set("spell-check.knownWords", []);
  const main = (await lumine.packages.activatePackage("spell-check")).mainModule;
  editor.setText("good documnet");
  const lint = linter.provideLinterLint();
  const hub = linter.provideLinterHub();
  const result = await lint.lintEditor(editor);
  assert.ok(
    result.providers.some((p) => p.name === "Spell Check" && p.messageCount === 1),
    JSON.stringify(result),
  );
  const checker = main.checkerFor(editor);
  const spelling = () =>
    hub.getMessagesAtPosition(editor, [0, 16]).find((m) => m.linterName === "Spell Check");
  editor.getBuffer().insert([0, 5], "another ");
  assert.ok(spelling(), "the original underline should follow the word");
  assert.equal(checker.misspellingAt([0, 7]), null);
  assert.deepEqual(checker.misspellingAt([0, 16]).serialize(), [
    [0, 13],
    [0, 21],
  ]);
  editor.getBuffer().insert([0, 21], ".");
  assert.ok(spelling(), "typing punctuation should keep the underline");
  assert.deepEqual(checker.misspellingAt([0, 21]).serialize(), [
    [0, 13],
    [0, 21],
  ]);
  editor.getBuffer().insert([0, 21], "s");
  assert.equal(checker.misspellingAt([0, 16]), null);
  editor.getBuffer().delete([
    [0, 21],
    [0, 22],
  ]);
  editor.setTextInBufferRange(
    [
      [0, 13],
      [0, 21],
    ],
    "document",
  );
  assert.equal(checker.misspellingAt([0, 16]), null);
});
