const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

describe("Spell Check startup", () => {
  let main, editor;

  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
    if (lumine.packages.isPackageLoaded("spell-check"))
      await lumine.packages.unloadPackage("spell-check");
    lumine.config.set("spell-check.grammars", []);
    lumine.config.set("spell-check.useLocales", false);
    lumine.config.set("spell-check.useSystem", false);
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
  });

  afterEach(async () => {
    editor?.destroy();
    editor = null;
    await lumine.packages.unloadPackage("spell-check");
    for (const setting of ["grammars", "useLocales", "useSystem", "knownWords"])
      lumine.config.unset(`spell-check.${setting}`);
  });

  it("uses the latest settings on the first eligible check, including after a skipped file", async () => {
    const linter = main.provideLinter();
    assert.ok(!main.instance);
    editor = await lumine.workspace.open();
    editor.setText("Lumine");
    const checker = main.checkerFor(editor);
    assert.equal(checker.active, true);
    assert.deepEqual(await linter.lint(editor), []);
    lumine.config.set("spell-check.knownWords", ["Lumine"]);
    assert.ok(!main.instance);
    assert.ok(lumine.commands.canDispatch(editor.getElement(), "spell-check:toggle"));
    lumine.config.set("spell-check.grammars", [editor.getGrammar().scopeName]);
    assert.deepEqual(await linter.lint(editor), []);
    assert.deepEqual(main.instance.knownWords, ["Lumine"]);
    assert.equal(main.checkerFor(editor), checker);
  });

  it("keeps checker services synchronous even before an editor needs a dictionary", () => {
    const file = path.join(__dirname, "../../spec/fixtures/service-checker.js");
    const first = main.consumeSpellCheckers(file);
    const second = main.consumeSpellCheckers(file);
    const checker = main.instance.checkersByPath.get(file);
    assert.ok(checker);
    assert.equal(main.instance.checkers.filter((item) => item === checker).length, 1);
    first.dispose();
    assert.equal(main.instance.checkersByPath.get(file), checker);
    second.dispose();
    assert.equal(main.instance.checkersByPath.has(file), false);
  });

  it("retires unused checkers and prevents a stale linter starting the next activation", async () => {
    const old = main.provideLinter();
    editor = await lumine.workspace.open();
    const checker = main.checkerFor(editor);
    await lumine.packages.deactivatePackage("spell-check");
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    lumine.config.set("spell-check.grammars", [editor.getGrammar().scopeName]);
    assert.equal(await checker.check(), null);
    assert.deepEqual(await old.lint(editor), []);
    assert.ok(!main.instance);
    assert.notEqual(main.checkerFor(editor), checker);
  });
});
