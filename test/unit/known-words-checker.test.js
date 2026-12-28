const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const KnownWordsChecker = require("../../lib/known-words-checker");

// The checker's job is to mark ranges of a buffer as correct, and those ranges
// have to line up with the ones a dictionary flags. A dictionary splits a
// hyphenated compound and flags only the part it does not know, so marking the
// whole compound — or nothing at all — leaves a known word underlined.
describe("lib/known-words-checker", () => {
  const rangesFor = (words, text) => new KnownWordsChecker(words).check({}, text).correct;
  const textOf = (text, { start, end }) => text.slice(start, end);

  it("offers the add action without scanning for an empty dictionary", (t) => {
    const checker = new KnownWordsChecker();
    checker.setAddKnownWords(true);
    assert.ok(checker.isEnabled());
    assert.ok(checker.providesAdding());
    assert.equal(checker.providesSpelling(), false);
    const lookup = t.mock.method(checker, "isKnown");
    assert.deepEqual(checker.check({}, "word ".repeat(10000)).correct, []);
    assert.equal(lookup.mock.callCount(), 0);
  });

  it("yields during long documents and uses the dictionary captured at the start", async () => {
    const checker = new KnownWordsChecker(["!API", "naïve", "tree-sitter", "O'CLOCK", "a\u0301"]);
    const text = "😀 API api .naïve. tree-sitter O'clock a\u0301-z\r\n".repeat(1500);
    const expected = checker.check({}, text);
    let done = false;
    const checking = checker.checkDocument(text).then((value) => {
      done = true;
      return value;
    });
    checker.setKnownWords(["z"]);
    await new Promise(setImmediate);
    assert.equal(done, false);
    assert.deepEqual(await checking, expected);
    assert.deepEqual(checker.check({}, "z").correct, [{ start: 0, end: 1 }]);
  });

  it("keeps the original offsets across a long compound and internal dots", async () => {
    const checker = new KnownWordsChecker(["known", "end"]);
    const text = "bad-".repeat(12000) + "known" + ".".repeat(50000) + "end.";
    const { correct } = await checker.checkDocument(text);
    assert.deepEqual(correct, [
      { start: 48000, end: 48005 },
      { start: 98005, end: 98008 },
    ]);
  });

  it("marks a known word standing on its own", () => {
    const text = "SOFiSTiK alone";

    assert.deepEqual(rangesFor(["SOFiSTiK"], text), [{ start: 0, end: 8 }]);
  });

  // The reported case: accepted on its own, still underlined in `to-SOFiSTiK`.
  it("marks a known word inside a hyphenated compound", () => {
    const text = "the to-SOFiSTiK export";

    const ranges = rangesFor(["SOFiSTiK"], text);

    assert.deepEqual(
      ranges.map((range) => textOf(text, range)),
      ["SOFiSTiK"],
    );
    assert.deepEqual(ranges, [{ start: 7, end: 15 }]);
  });

  it("marks it at either end of the compound", () => {
    const text = "SOFiSTiK-export and to-SOFiSTiK";

    const ranges = rangesFor(["SOFiSTiK"], text);

    assert.deepEqual(ranges, [
      { start: 0, end: 8 },
      { start: 23, end: 31 },
    ]);
  });

  it("marks it before an apostrophe", () => {
    const text = "SOFiSTiK's export";

    assert.deepEqual(rangesFor(["SOFiSTiK"], text), [{ start: 0, end: 8 }]);
  });

  // A known word may itself be hyphenated, so the whole token is still tried
  // first — splitting only would never match this.
  it("marks a hyphenated known word as one range", () => {
    const text = "a tree-sitter grammar";

    assert.deepEqual(rangesFor(["tree-sitter"], text), [{ start: 2, end: 13 }]);
  });

  it("leaves the parts it does not know alone", () => {
    const text = "to-SOFiSTiK-exprot";

    const ranges = rangesFor(["SOFiSTiK"], text);

    assert.deepEqual(
      ranges.map((range) => textOf(text, range)),
      ["SOFiSTiK"],
    );
  });

  it("matches case-insensitively unless the entry is prefixed", () => {
    assert.equal(rangesFor(["sofistik"], "to-SOFiSTiK").length, 1);
    assert.equal(rangesFor(["!SOFiSTiK"], "to-sofistik").length, 0);
    assert.equal(rangesFor(["!SOFiSTiK"], "to-SOFiSTiK").length, 1);
  });

  it("reports ranges in ascending order, as the range maths expects", () => {
    const text = "SOFiSTiK to-SOFiSTiK plain SOFiSTiK-export";

    const ranges = rangesFor(["SOFiSTiK"], text);

    const starts = ranges.map((range) => range.start);
    assert.deepEqual(
      starts,
      [...starts].sort((a, b) => a - b),
    );
    assert.equal(ranges.length, 3);
  });
});
