const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
describe("configured technical known words", () => {
  it("preserves literal known words containing digits and dots in the actual manager result", async () => {
    const main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    lumine.config.set("spell-check.useLocales", false);
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.knownWords", ["ssh-keygen", "i3.large", "Lúmine.3"]);
    const manager = main.getInstance(main.globalArgs);
    // A valid negative checker answer is the only controlled dictionary boundary.
    manager.addPluginChecker({
      getId: () => "technical-word-control",
      getPriority: () => 1,
      isEnabled: () => true,
      providesSpelling: () => true,
      providesSuggestions: () => false,
      providesAdding: () => false,
      check: (_args, text) => ({
        id: "technical-word-control",
        incorrect: [{ start: 0, end: text.length }],
      }),
    });
    try {
      assert.deepEqual((await manager.check({}, "ssh-keygen")).misspellings, []);
      assert.deepEqual((await manager.check({}, "i3.large")).misspellings, []);
      assert.deepEqual((await manager.check({}, "lÚMINE.3")).misspellings, []);
      assert.equal((await manager.check({}, "unrelated")).misspellings.length, 1);
    } finally {
      await lumine.packages.deactivatePackage("spell-check");
    }
  });
});
