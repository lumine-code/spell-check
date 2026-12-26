const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");

describe("spell-check dictionary path specifications", () => {
  let main, pathspec;

  beforeEach(async () => {
    lumine.config.set("spell-check.useSystem", false);
    lumine.config.set("spell-check.useLocales", true);
    lumine.config.set("spell-check.locales", ["en-US"]);
    lumine.config.unset("spell-check.localePaths");
    main = (await lumine.packages.activatePackage("spell-check")).mainModule;
    pathspec = require("../../lib/pathspec");
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("spell-check");
    for (const setting of ["useSystem", "useLocales", "locales", "localePaths"]) {
      lumine.config.unset(`spell-check.${setting}`);
    }
  });

  it("resolves ordinary relative dictionary directories from the working directory", () => {
    for (const spec of [
      "dictionaries",
      "dictionaries/custom",
      "./dictionaries",
      "../dictionaries",
    ]) {
      assert.equal(pathspec.getPath(spec), path.join(process.cwd(), spec));
    }
  });

  it("retains blank and absolute path specifications", () => {
    for (const spec of [
      "",
      null,
      path.join(process.cwd(), "dictionaries"),
      "/dictionaries",
      "\\dictionaries",
      "C:\\dictionaries",
      "C:/dictionaries",
    ]) {
      assert.equal(pathspec.getPath(spec), spec);
    }
  });

  it("resolves the existing home, application and configuration pseudo-drives", () => {
    const home = os.homedir();
    for (const [prefix, root] of [
      ["home:", home],
      ["~", home],
      ["application:", path.dirname(process.execPath)],
      ["config:", lumine.getConfigDirPath()],
      ["desktop:", path.join(home, "Desktop")],
      ["documents:", path.join(home, "Documents")],
      ["downloads:", path.join(home, "Downloads")],
    ]) {
      assert.equal(pathspec.getPath(`${prefix}/dictionaries`), path.join(root, "dictionaries"));
    }
    assert.equal(pathspec.getPath("HOME:/dictionaries"), path.join(home, "dictionaries"));
    assert.equal(
      pathspec.getPath("app-lication:/dictionaries"),
      path.join(path.dirname(process.execPath), "dictionaries"),
    );
  });

  it("retains unknown pseudo-drives and drive-relative Windows paths", () => {
    for (const spec of ["unknown:dictionary", "other-drive:/dictionaries", "C:dictionaries"]) {
      assert.equal(pathspec.getPath(spec), spec);
    }
  });

  it("still rejects project-scoped paths in global dictionary specifications", () => {
    assert.throws(() => pathspec.getPath("project:dictionaries"), {
      message: "Cannot use `project:` paths with global path specifications",
    });
  });

  it("loads a real dictionary through the current package's relative localePaths setting", async () => {
    const spellchecker = require("@lumine-code/native-spelling");
    const relative = path.relative(process.cwd(), spellchecker.getDictionaryPath());
    assert.equal(path.isAbsolute(relative), false);
    lumine.config.set("spell-check.localePaths", [relative]);
    const manager = main.getInstance(main.globalArgs);
    manager.init();
    const checker = manager.localeCheckers[0];
    assert.deepEqual(checker.paths, [relative]);
    const result = await checker.check({}, "correct thiss word");
    assert.equal(checker.source, path.join(process.cwd(), relative));
    assert.equal(result.incorrect.length, 1);
    assert.ok(checker.suggest({}, "thiss").includes("this"));
  });

  it("continues to the packaged dictionary after a missing relative search directory", async () => {
    lumine.config.set("spell-check.localePaths", ["missing-spell-check-dictionaries"]);
    const manager = main.getInstance(main.globalArgs);
    manager.init();
    const checker = manager.localeCheckers[0];
    // A host may have /usr/share/hunspell or another default dictionary.
    // Select the packaged fallback explicitly for this fixture.
    checker.checkDefaultPaths = false;
    const result = await checker.check({}, "correct thiss word");
    assert.equal(checker.source, "packaged");
    assert.equal(result.incorrect.length, 1);
  });
});
