const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("IPython Markdown spelling defaults", () => {
  let editor, main;
  const wordsIn = (messages) =>
    messages.map((message) => editor.getTextInBufferRange(message.location.position));

  beforeEach(async () => {
    for (const name of ["language-gfm", "language-python", "language-ipython"])
      await lumine.packages.activatePackage(name);
    lumine.config.unset("spell-check.grammars");
    lumine.config.unset("spell-check.excludedScopes");
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", true);
    lumine.config.set("spell-check.locales", ["en-US"]);
    lumine.config.set("spell-check.knownWords", []);
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    editor = await lumine.workspace.open();
    lumine.grammars.assignLanguageMode(editor.getBuffer(), "source.python.ipy");
  });

  afterEach(async () => {
    editor?.destroy();
    await lumine.packages.deactivatePackage("spell-check");
  });

  it("filters repeated spelling scopes once per result and keeps distinct paths separate", (t) => {
    const checker = main.checkerFor(editor);
    const filter = t.mock.method(checker, "scopeIsExcluded");
    editor.setText("bad\n".repeat(80));
    const hits = Array.from({ length: 80 }, (_, i) => [
      [i, 0],
      [i, 3],
    ]);
    const paths = [
      ["source.python.ipy", "source.gfm", "comment"],
      ["source.python.ipy", "comment", "source.gfm"],
      ["source.python.ipy", "source.gfm.comment"],
      ["source.python.ipy", "source.python"],
    ];
    const scopes = hits.map((_, i) => {
      const names = paths[i % paths.length].slice();
      return i % 8 < 4 ? names : { getScopesArray: () => names };
    });
    const rows = (messages) => messages.map((m) => m.location.position[0][0]);
    const options = { allowedScopes: ["source.gfm comment"], excludedScopes: [] };
    const repeated = checker.buildMessages(hits, scopes, options);
    assert.deepEqual(
      rows(repeated),
      Array.from({ length: 20 }, (_, i) => i * 4),
    );
    assert.equal(filter.mock.callCount(), paths.length);
    options.excludedScopes = ["comment"];
    assert.deepEqual(checker.buildMessages(hits, scopes, options), []);
    assert.equal(filter.mock.callCount(), paths.length * 2);
    const again = checker.buildMessages(hits, scopes, { allowedScopes: true, excludedScopes: [] });
    assert.equal(again.length, hits.length);
    assert.equal(filter.mock.callCount(), paths.length * 2);
  });

  it("checks Markdown prose while excluding Python, raw cells, code spans and link targets", async () => {
    editor.setText(
      '# %% Code\npythonmistak = "stringmistak"\n# commentmistak\n' +
        "# %% [markdown] headermistak\n# headingmistak\n\n" +
        "prosemistak **boldmistak** `inlinemistak`\n\n" +
        '[labelmistak](folder/pathmistak "titlemistak")\n\n' +
        "```python\nfencedmistak = 1\n```\n\n    indentedmistak\n\n" +
        "# %% [raw]\nrawmistak\n# %% Code\nlastmistak = 1\n",
    );

    assert.deepEqual(wordsIn(await main.provideLinter().lint(editor)), [
      "headingmistak",
      "prosemistak",
      "boldmistak",
      "labelmistak",
      "titlemistak",
    ]);
  });

  it("checks md markers and markdown magics and follows cell type changes", async () => {
    editor.setText(
      "# %% [md]\nmarkermistak\n# %% Code\n%%markdown\nmagicmistak `inlinemistak`\n" +
        "# %% End\npythonmistak = 1\n",
    );
    assert.deepEqual(wordsIn(await main.provideLinter().lint(editor)), [
      "markermistak",
      "magicmistak",
    ]);

    editor.setText(editor.getText().replace("[md]", "[raw]"));
    assert.deepEqual(wordsIn(await main.provideLinter().lint(editor)), ["magicmistak"]);
  });
});
