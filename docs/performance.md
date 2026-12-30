# Measuring dictionary startup

Run `node script/test-renderer.js ../spell-check/benchmark/dictionary.test.js` from the sibling Lumine checkout with `CI` unset and the development package linked. Keep the same Electron version, dictionary and foreground window for each comparison.

The two `SPELL_DICTIONARY` records use the packaged English dictionary on the same 1,500 lines. The first call loads the dictionary. The second reuses it. Compare the synchronous cost of submitting the check separately from elapsed time through all 1,500 corrections. The frame measurements include two callbacks after completion. The native module is already imported when these measurements start.

For an end-to-end comparison, start a fresh development window for each trial, leave the linter and minimap enabled, and type in Find immediately after opening a plain-text document. Record the time to the correct highlight and count, missing highlights, and frame intervals through the first spelling report. Check the actual refresh rate and loaded native revision in each window.
