const { it } = require("node:test");
const assert = require("node:assert/strict");
const LocaleChecker = require("../lib/locale-checker");

const frame = () => new Promise(requestAnimationFrame);
const round = (ms) => Number(ms.toFixed(3));

// Keep input and dictionary choice identical between calls. A timer around
// the awaited check alone cannot show whether dictionary loading blocked UI.
it("reports renderer time and completion time for the first and repeated checks", async (t) => {
  const checker = new LocaleChecker("en-US", [], false, false);
  checker.checkDefaultPaths = false;
  t.after(() => checker.deactivate());
  const text = "correct thiss word\n".repeat(1500);
  const idle = [];
  let last = await frame();
  for (let i = 0; i < 15; i++) {
    const now = await frame();
    idle.push(now - last);
    last = now;
  }
  const cadence = idle.toSorted((a, b) => a - b)[7];
  for (const phase of ["cold", "warm"]) {
    const gaps = [];
    last = await frame();
    let id;
    const tick = (now) => {
      gaps.push(now - last);
      last = now;
      id = requestAnimationFrame(tick);
    };
    id = requestAnimationFrame(tick);
    try {
      const start = performance.now();
      const pending = checker.check({}, text);
      const synchronous = performance.now() - start;
      const result = await pending;
      const total = performance.now() - start;
      await frame();
      await frame();
      assert.equal(checker.source, "packaged");
      assert.equal(result.incorrect.length, 1500);
      assert.deepEqual(result.incorrect[0], { start: 8, end: 13 });
      console.log(
        "SPELL_DICTIONARY=" +
          JSON.stringify({
            phase,
            synchronousMs: round(synchronous),
            completeMs: round(total),
            focused: document.hasFocus(),
            cadenceMs: round(cadence),
            maxFrameMs: round(Math.max(...gaps)),
            missed: gaps.reduce((sum, gap) => sum + Math.max(0, Math.round(gap / cadence) - 1), 0),
          }),
      );
    } finally {
      cancelAnimationFrame(id);
    }
  }
});
