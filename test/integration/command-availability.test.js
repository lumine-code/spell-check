const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("Spell Check command availability", () => {
  // Processing fixtures use a real grammar; None deliberately disables this package.
  beforeEach(async () => {
    await lumine.packages.activatePackage("language-text");
  });

  let main, editor;
  beforeEach(async () => {
    window.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    editor = await lumine.workspace.open();
  });
  afterEach(async () => {
    editor.destroy();
    await lumine.packages.deactivatePackage("spell-check");
  });
  it("uses cached results-sink presence without constructing a dictionary", (t) => {
    const previous = main.indie;
    t.mock.method(main, "getInstance");
    main.indie = null;
    assert.equal(lumine.commands.canDispatch(editor.element, "spell-check:check-spelling"), false);
    main.indie = {};
    assert.equal(lumine.commands.canDispatch(editor.element, "spell-check:check-spelling"), true);
    main.indie = previous;
    assert.equal(main.getInstance.mock.callCount(), 0);
  });
});
