# Measuring dictionary startup

Run `node script/test-renderer.js ../spell-check/benchmark/dictionary.test.js` from the sibling Lumine checkout with `CI` unset and the development package linked. Keep the same Electron version, dictionary and foreground window for each comparison.

The two `SPELL_DICTIONARY` records use the packaged English dictionary on the same 1,500 lines. The first call loads the dictionary. The second reuses it. Compare the synchronous cost of submitting the check separately from elapsed time through all 1,500 corrections. The frame measurements include two callbacks after completion. The native module is already imported when these measurements start.

For an end-to-end comparison, start a fresh development window for each trial, leave the linter and minimap enabled, and type in Find immediately after opening a plain-text document. Record the time to the correct highlight and count, missing highlights, and frame intervals through the first spelling report. Check the actual refresh rate and loaded native revision in each window.

## Large results and underline continuity

On Windows with Node 24.24.0, two runs per version in A B B A order used the packaged English dictionary, no known words and a 10,000-word limit. Each cell gives the range of two medians, with nine warm manager checks per run. A used spell-check `9cb3376` and native-spelling `0ac82c5`. B used compact offsets from native-spelling `930ec6c` and collected the words during range conversion.

| Input                                                     |        A (ms) |     B (ms) |
| --------------------------------------------------------- | ------------: | ---------: |
| 26,000 lines of correct prose                             |   12.29–16.18 |  4.44–5.29 |
| 9,000 lines with one typo each                            |   12.77–20.79 |  4.05–5.36 |
| 250,000 occurrences of `zz`, rejected at the result limit | 240.89–263.83 | 7.20–12.26 |

For the renderer check, start an IPython Markdown cell with `documnet`, add 900 paragraphs containing two errors each and follow them with 900 Python assignments containing two dictionary hits each. After the first report, type ` hello world` immediately after the first typo, pause for 950 ms and send ten downward and six upward wheel pulses of 100 px. Sample the live diagnostic at column 3 on each animation callback while the scroll offset is zero. Verify the underline itself separately in the linter UI test.

The original marker was absent for 138 and 163 callbacks with linter `ac72345`. It was present on every sample with `ac95ad0` and the provider's `inside` policy. Both versions ended 400 px down with 1,801 diagnostics from 3,601 hits and three distinct scope decisions. Building the new report made zero editor range reads, down from 1,801.

The two focused development windows per version used a wrapped 724 × 1276 editor at a 6.07 ms cadence. Other suites were active and the development checkout changed during the comparison. Total lint time including syntax analysis varied from 340 to 615 ms. These runs establish marker continuity and reduced work during publication. They do not establish an improvement in overall typing latency.
