const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Completed selection corrections", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
      t.mock.method(lumine.shell, method, () => Promise.resolve());
    t.mock.method(lumine.application, "openWindow", () => Promise.resolve());
    lumine.config.set("spell-check.grammars", []);
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", true);
    lumine.config.set("spell-check.locales", ["en-US"]);
    window.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("linter");
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("documnet");
    editor.selectAll();
    await main.checkSpelling({ target: editor.getElement() });
    assert.equal(main.indie.getMessages().length, 1);
    assert.ok(
      main.checkers
        .get(editor)
        .correctionsAt([0, 3])
        .corrections.map((x) => x.label)
        .includes("document"),
    );
  });

  afterEach(async () => {
    if (lumine.packages.isPackageActive("spell-check"))
      await lumine.packages.deactivatePackage("spell-check");
    if (lumine.packages.isPackageLoaded("spell-check"))
      await lumine.packages.unloadPackage("spell-check");
    editor?.destroy();
    for (const setting of ["grammars", "useSystem", "useLocales", "locales"])
      lumine.config.unset(`spell-check.${setting}`);
    main = editor = null;
  });

  it("drops old correction ranges after replacing the checked word", () => {
    editor.setText("document");
    assert.equal(main.checkers.get(editor).misspellingAt([0, 3]), null);
    assert.deepEqual(
      main
        .provideAutocomplete()
        .getSuggestions({ editor, bufferPosition: [0, 3], activatedManually: true }),
      [],
    );
  });

  it("does not offer an old selection's correction for different text at the same position", () => {
    editor.setText("ordinary");
    assert.deepEqual(
      main.provideIntentionsList().getIntentions({ textEditor: editor, bufferPosition: [0, 3] }),
      [],
    );
  });

  it("keeps completed corrections when only the selection changes", () => {
    editor.setCursorBufferPosition([0, 3]);
    assert.ok(
      main.checkers
        .get(editor)
        .correctionsAt([0, 3])
        .corrections.map((x) => x.label)
        .includes("document"),
    );
  });
});
