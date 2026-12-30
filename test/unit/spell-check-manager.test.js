const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const manager = require("../../lib/spell-check-manager");
const KnownWordsChecker = require("../../lib/known-words-checker");

// A checker whose results are dictated by the spec. `incorrect` ranges use the
// half-open `{ start, end }` shape the native spellchecker returns.
function fakeChecker(id, results, { priority = 100, enabled = true } = {}) {
  return {
    getId: () => id,
    getName: () => id,
    getPriority: () => priority,
    isEnabled: () => enabled,
    getStatus: () => "ok",
    providesSpelling: () => true,
    providesSuggestions: () => false,
    providesAdding: () => false,
    check: () => ({ id, ...results }),
    suggest: () => [],
  };
}

// A checker that answers about whatever text it is handed, tokenizing the way
// the Windows spelling service does: a hyphen or a dot stays inside a word but
// never begins or ends one, so `graviss-sofistik` is flagged whole where
// Hunspell flags each run of letters separately. A checker that replays a fixed
// answer cannot stand in for one here, because the remainders are put to it as a
// text of their own.
function compoundChecker(id, dictionary) {
  const known = new Set(dictionary.map((word) => word.toLowerCase()));
  const tokenPattern = /[\p{L}\p{M}](?:[\p{L}\p{M}'’.-]*[\p{L}\p{M}])?/gu;
  return {
    getId: () => id,
    getName: () => id,
    getPriority: () => 100,
    isEnabled: () => true,
    getStatus: () => "ok",
    providesSpelling: () => true,
    providesSuggestions: () => false,
    providesAdding: () => false,
    check(_args, text) {
      const incorrect = [];
      for (const match of text.matchAll(tokenPattern)) {
        const parts = [...match[0].matchAll(/[\p{L}\p{M}]+/gu)];
        if (parts.every((part) => known.has(part[0].toLowerCase()))) continue;
        incorrect.push({ start: match.index, end: match.index + match[0].length });
      }
      return { id, invertIncorrectAsCorrect: true, incorrect };
    },
    suggest: () => [],
  };
}

// Finds every occurrence of `word` in `text` as an `incorrect` range.
function occurrences(text, word) {
  const found = [];
  let index = text.indexOf(word);
  while (index !== -1) {
    found.push({ start: index, end: index + word.length });
    index = text.indexOf(word, index + 1);
  }
  return found;
}

describe("SpellCheckerManager#check", () => {
  let savedCheckers;

  beforeEach((t) => {
    savedCheckers = manager.checkers;
    manager.checkers = [];
    manager.log = () => {};
    // `check` calls `init`, which would otherwise append the real system,
    // known-words and locale checkers to whatever the spec set up.
    t.mock.method(manager, "init", () => {});
  });

  afterEach(() => {
    manager.checkers = savedCheckers;
  });

  const check = (text) => manager.check({ projectPath: null, relativePath: "a.txt" }, text);

  it("intersects offset pairs before budgeting and keeps provider arrays intact", async (t) => {
    const text = "zz ".repeat(12000) + "documnet";
    const offsets = new Uint32Array(24002);
    for (let i = 0; i < 12000; i++) offsets.set([i * 3, i * 3 + 2], i * 2);
    offsets.set([36000, 36008], 24000);
    const locale = fakeChecker("native", { incorrectOffsets: offsets });
    const original = manager.localeCheckers;
    manager.localeCheckers = [locale];
    t.after(() => {
      manager.localeCheckers = original;
    });
    const call = t.mock.method(locale, "check");
    const unsorted = Object.freeze([
      { start: 36000, end: 36008 },
      { start: 0, end: 2 },
    ]);
    manager.checkers = [
      locale,
      fakeChecker("service", { incorrect: unsorted }),
      fakeChecker("known", { correct: [{ start: 0, end: 2 }] }),
    ];
    assert.deepEqual((await manager.check({ maxResults: 1 }, text)).misspellings, [
      [
        [0, 36000],
        [0, 36008],
      ],
    ]);
    assert.deepEqual(call.mock.calls[0].arguments[2], { offsets: true });
    manager.checkers = [locale];
    await assert.rejects(manager.check({ maxResults: 1 }, text), { code: "ERR_SPELL_CHECK_LIMIT" });
  });

  it("maps a combined second answer across all rechecked fragments", async () => {
    const text = "aa-bb cc dd-ee";
    const provider = fakeChecker("negative", {});
    provider.check = (_args, input) => ({
      incorrect:
        input === text
          ? [
              { start: 0, end: 5 },
              { start: 6, end: 8 },
              { start: 9, end: 14 },
            ]
          : [{ start: 0, end: input.length }],
    });
    manager.checkers = [
      provider,
      fakeChecker("positive", {
        correct: [
          { start: 0, end: 3 },
          { start: 11, end: 14 },
        ],
      }),
    ];
    assert.deepEqual((await check(text)).misspellings, [
      [
        [0, 3],
        [0, 5],
      ],
      [
        [0, 6],
        [0, 8],
      ],
      [
        [0, 9],
        [0, 11],
      ],
    ]);
  });

  it("slices only the built-in known-word pass and preserves the provider contract", async (t) => {
    const original = manager.knownWordsChecker;
    const known = new KnownWordsChecker(["SOFiSTiK"]);
    manager.knownWordsChecker = known;
    t.after(() => {
      manager.knownWordsChecker = original;
    });
    const scan = t.mock.method(known, "checkDocument");
    const text = "good ".repeat(2000) + "SOFiSTiK bad";
    const plugin = fakeChecker("plugin", {
      incorrect: [...occurrences(text, "SOFiSTiK"), ...occurrences(text, "bad")],
    });
    const provider = t.mock.method(plugin, "check");
    manager.checkers = [known, plugin];
    assert.deepEqual((await check(text)).misspellings, [
      [
        [0, 10009],
        [0, 10012],
      ],
    ]);
    assert.equal(scan.mock.callCount(), 1);
    assert.equal(provider.mock.callCount(), 1);
    assert.equal(provider.mock.calls[0].arguments[1], text);
  });

  it("counts each word in a combined report and preserves UTF-16 columns across newlines", async () => {
    const text = "ok łódź\t\t𐐀x\r\n \u00a0σs end";
    const flagged = [{ start: 3, end: text.indexOf(" end") }];
    manager.checkers = [
      fakeChecker("many", { invertIncorrectAsCorrect: true, incorrect: flagged }),
    ];
    const { misspellings } = await manager.check({ maxResults: 3 }, text);
    assert.deepEqual(misspellings, [
      [
        [0, 3],
        [0, 7],
      ],
      [
        [0, 9],
        [0, 12],
      ],
      [
        [1, 2],
        [1, 4],
      ],
    ]);
    await assert.rejects(manager.check({ maxResults: 2 }, text), { code: "ERR_SPELL_CHECK_LIMIT" });
  });

  it("stops a long whitespace-separated report as soon as it reaches the configured limit", () => {
    const text = "bad\t".repeat(12000);
    const marks = [];
    assert.throws(() => manager.addMisspellings(marks, 5, [0, text.length], 0, text, 2), {
      code: "ERR_SPELL_CHECK_LIMIT",
    });
    assert.deepEqual(marks, [
      [
        [5, 0],
        [5, 3],
      ],
      [
        [5, 4],
        [5, 7],
      ],
    ]);
  });

  it("reports nothing when no checker flags anything", async () => {
    manager.checkers = [fakeChecker("a", { invertIncorrectAsCorrect: true, incorrect: [] })];

    const { misspellings } = await check("every word here is fine");

    assert.deepEqual(misspellings, []);
  });

  it("converts a flagged range into buffer coordinates", async () => {
    const text = "one thiss two";
    manager.checkers = [
      fakeChecker("a", { invertIncorrectAsCorrect: true, incorrect: occurrences(text, "thiss") }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 4],
        [0, 9],
      ],
    ]);
  });

  // `occurrences` walks the text left to right, so nothing built on it can hand
  // over a set that is out of order or self-overlapping. A checker is free to do
  // both, and the ranges are collected raw and normalized once per set rather
  // than merged on every append — which is only correct if normalizing is what
  // sorts and merges them.
  it("orders a checker's ranges that arrive out of order", async () => {
    manager.checkers = [
      fakeChecker("a", {
        invertIncorrectAsCorrect: true,
        incorrect: [
          { start: 8, end: 11 },
          { start: 0, end: 3 },
        ],
      }),
    ];

    const { misspellings } = await check("aaa bbb ccc");

    assert.deepEqual(misspellings, [
      [
        [0, 0],
        [0, 3],
      ],
      [
        [0, 8],
        [0, 11],
      ],
    ]);
  });

  it("merges a checker's ranges that overlap or repeat", async () => {
    manager.checkers = [
      fakeChecker("a", {
        invertIncorrectAsCorrect: true,
        incorrect: [
          { start: 0, end: 5 },
          { start: 3, end: 9 },
          { start: 0, end: 5 },
        ],
      }),
    ];

    const { misspellings } = await check("abcdefghi jkl");

    assert.deepEqual(misspellings, [
      [
        [0, 0],
        [0, 9],
      ],
    ]);
  });

  it("keeps each row's columns relative to that row", async () => {
    const text = "alpha thiss\nbeta thiss gamma\n\nthiss";
    manager.checkers = [
      fakeChecker("a", { invertIncorrectAsCorrect: true, incorrect: occurrences(text, "thiss") }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 6],
        [0, 11],
      ],
      [
        [1, 5],
        [1, 10],
      ],
      [
        [3, 0],
        [3, 5],
      ],
    ]);
  });

  it("splits a run of adjacent flagged words instead of marking the whitespace", async () => {
    const text = "zz zz zz";
    manager.checkers = [
      fakeChecker("a", {
        invertIncorrectAsCorrect: true,
        incorrect: [
          { start: 0, end: 2 },
          { start: 3, end: 5 },
          { start: 6, end: 8 },
        ],
      }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 0],
        [0, 2],
      ],
      [
        [0, 3],
        [0, 5],
      ],
      [
        [0, 6],
        [0, 8],
      ],
    ]);
  });

  // Only whitespace splits a run back apart, so two words the checker flagged
  // either side of a single `(` have to stay two ranges all the way through.
  it("keeps two flagged words apart when one character separates them", async () => {
    const text = "call openDatabase(databasePath) here";
    manager.checkers = [
      fakeChecker("a", {
        invertIncorrectAsCorrect: true,
        incorrect: [...occurrences(text, "openDatabase"), ...occurrences(text, "databasePath")],
      }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 5],
        [0, 17],
      ],
      [
        [0, 18],
        [0, 30],
      ],
    ]);
  });

  it("flags a word only when every inverting checker flags it", async () => {
    const text = "alpha bravo charlie";
    manager.checkers = [
      fakeChecker("a", {
        invertIncorrectAsCorrect: true,
        incorrect: [...occurrences(text, "alpha"), ...occurrences(text, "bravo")],
      }),
      fakeChecker("b", {
        invertIncorrectAsCorrect: true,
        incorrect: [...occurrences(text, "bravo"), ...occurrences(text, "charlie")],
      }),
    ];

    const { misspellings } = await check(text);

    // Only `bravo` is in both.
    assert.deepEqual(misspellings, [
      [
        [0, 6],
        [0, 11],
      ],
    ]);
  });

  it("reports nothing when two inverting checkers agree on nothing", async () => {
    const text = "alpha bravo";
    manager.checkers = [
      fakeChecker("a", { invertIncorrectAsCorrect: true, incorrect: occurrences(text, "alpha") }),
      fakeChecker("b", { invertIncorrectAsCorrect: true, incorrect: occurrences(text, "bravo") }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, []);
  });

  it("lets a positive-only provider clear a word the dictionary flagged", async () => {
    const text = "alpha bravo charlie";
    manager.checkers = [
      fakeChecker("dictionary", {
        invertIncorrectAsCorrect: true,
        incorrect: [...occurrences(text, "alpha"), ...occurrences(text, "charlie")],
      }),
      fakeChecker("known-words", { correct: occurrences(text, "charlie") }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 0],
        [0, 5],
      ],
    ]);
  });

  it("clears a word in the middle of a flagged run", async () => {
    const text = "aa bb cc";
    manager.checkers = [
      fakeChecker("dictionary", {
        invertIncorrectAsCorrect: true,
        incorrect: [
          { start: 0, end: 2 },
          { start: 3, end: 5 },
          { start: 6, end: 8 },
        ],
      }),
      fakeChecker("known-words", { correct: [{ start: 3, end: 5 }] }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 0],
        [0, 2],
      ],
      [
        [0, 6],
        [0, 8],
      ],
    ]);
  });

  it("ignores a disabled checker entirely", async () => {
    const text = "alpha bravo";
    manager.checkers = [
      fakeChecker(
        "off",
        { invertIncorrectAsCorrect: true, incorrect: occurrences(text, "alpha") },
        { enabled: false },
      ),
      fakeChecker("on", {
        invertIncorrectAsCorrect: true,
        incorrect: occurrences(text, "bravo"),
      }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 6],
        [0, 11],
      ],
    ]);
  });

  // The old implementation built the complement of the misspelling set — every
  // correctly spelled span in the buffer — and subtracted it at the end. That
  // subtraction was quadratic in the number of misspellings, so a buffer with
  // four times as many took roughly sixteen times as long. Scaling is the
  // property worth pinning; the absolute numbers belong to whatever machine is
  // running the suite.
  it("scales with the number of misspellings, not their square", async () => {
    // Alternate a flagged word with a clean one. Ranges that sit a single
    // character apart merge into one under the inclusive range arithmetic, and
    // a buffer of nothing but misspellings would collapse to a single range and
    // measure nothing.
    const build = (count) => {
      let text = "";
      const incorrect = [];
      const correct = [];
      for (let i = 0; i < count; i++) {
        incorrect.push({ start: text.length, end: text.length + 4 });
        // Every third word is also cleared by a positive provider, which is the
        // shape a populated Known Words list produces.
        if (i % 3 === 0) correct.push({ start: text.length, end: text.length + 4 });
        text += "zzzz good ";
      }
      return { text, incorrect, correct };
    };

    const time = async (count) => {
      const { text, incorrect, correct } = build(count);
      manager.checkers = [
        fakeChecker("dictionary", { invertIncorrectAsCorrect: true, incorrect }),
        fakeChecker("known-words", { correct }),
      ];

      // Best of several runs; one garbage collection should not decide this.
      let best = Infinity;
      for (let run = 0; run < 4; run++) {
        const started = performance.now();
        const { misspellings } = await check(text);
        best = Math.min(best, performance.now() - started);
        assert.equal(misspellings.length, count - correct.length);
      }
      return best;
    };

    const small = await time(4000);
    const large = await time(16000);

    // Four times the misspellings. Linear lands near 4x. The version that built
    // the complement of the buffer took ~15x — 41ms against 636ms on the
    // machine this was written on, where the linear one takes under 2ms at both
    // sizes. The slack keeps a loaded runner green without letting quadratic
    // back in.
    assert.ok(large < small * 8 + 100);
  });

  it("does not report a misspelling that lands past the last newline", async () => {
    const text = "first line\nsecond thiss";
    manager.checkers = [
      fakeChecker("a", { invertIncorrectAsCorrect: true, incorrect: occurrences(text, "thiss") }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [1, 7],
        [1, 12],
      ],
    ]);
  });

  it("does not mark an empty line a flagged range crosses", async () => {
    const text = "aa\n\nbb";
    manager.checkers = [
      fakeChecker("a", { invertIncorrectAsCorrect: true, incorrect: [{ start: 0, end: 6 }] }),
    ];

    const { misspellings } = await check(text);

    assert.deepEqual(misspellings, [
      [
        [0, 0],
        [0, 2],
      ],
      [
        [2, 0],
        [2, 2],
      ],
    ]);
  });

  // The checkers disagree about where a word ends, so subtracting a known word
  // from a range flagged around it leaves text nobody judged.
  describe("what a correct range leaves behind", () => {
    const dictionary = ["and", "is", "broken", "source"];
    const knownWords = () => new KnownWordsChecker(["Graviss", "SOFiSTiK"]);

    it("drops the punctuation between two known words", async () => {
      const text = "# graviss-sofistik";
      manager.checkers = [compoundChecker("service", dictionary), knownWords()];

      const { misspellings } = await check(text);

      // Was reported as `- is not in the dictionary`.
      assert.deepEqual(misspellings, []);
    });

    it("drops a remainder the second pass considers a word", async () => {
      const text = "graviss.source";
      manager.checkers = [compoundChecker("service", dictionary), knownWords()];

      const { misspellings } = await check(text);

      // `source` is in the dictionary; only `graviss` ever made the compound
      // one the service would flag.
      assert.deepEqual(misspellings, []);
    });

    it("reports a remainder the second pass still flags, at its own range", async () => {
      const text = "SOFiSTiK-zzzzq is broken";
      manager.checkers = [compoundChecker("service", dictionary), knownWords()];

      const { misspellings } = await check(text);

      // `zzzzq`, without the hyphen the subtraction left in front of it.
      assert.deepEqual(misspellings, [
        [
          [0, 9],
          [0, 14],
        ],
      ]);
    });

    it("asks again only about the ranges the subtraction changed", async (t) => {
      const text = "zzzzq and SOFiSTiK";
      const service = compoundChecker("service", dictionary);
      t.mock.method(service, "check");
      manager.checkers = [service, knownWords()];

      const { misspellings } = await check(text);

      // `SOFiSTiK` is cleared outright and `zzzzq` was never touched, so there
      // is nothing left to put back to the checker.
      assert.equal(service.check.mock.callCount(), 1);
      assert.deepEqual(misspellings, [
        [
          [0, 0],
          [0, 5],
        ],
      ]);
    });
  });
});
