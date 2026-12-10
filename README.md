# spell-check

Report misspelled words as linter diagnostics with contextual corrections.

Fork of [pulsar-edit/pulsar](https://github.com/pulsar-edit/pulsar) (`packages/spell-check`).

Misspellings are reported to the [`linter`](https://github.com/lumine-code/linter) package, which is what shows them: underlined in the editor, listed in its panel, walked with its navigation commands, and marked on the scrollbar and minimap by its marker layer. **Without `linter` installed, nothing is shown** — spell-check has no surfaces of its own.

## Features

- **Native checking**: uses system spelling services where supported and Hunspell dictionaries everywhere.
- **Scoped proofreading**: checks entire grammars or selected descendant scopes and respects exclusions.
- **Diagnostics**: reports each misspelling to the linter, so the panel, the navigation commands and the overview layer all cover spelling.
- **Corrections**: offers the dictionary's suggestions in the autocomplete menu and as code actions, drawing no list of its own.
- **Unsaved buffers**: checks a buffer that has never been saved, not only files on disk.
- **Known words**: keeps a configurable case-sensitive or case-insensitive personal word list.
- **Checker services**: combines optional spelling providers with the built-in native and locale checkers.

![Identify spelling mistakes in project notes through linter diagnostics.](.github/demo.png)

## Installation

To install `spell-check` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/spell-check`.

## Commands

Commands available in `lumine-text-editor:not([mini])`:

- `spell-check:toggle`: enable or disable checking in this editor,
- `spell-check:add-known-word`: add the misspelling under the cursor to Known Words,
- `spell-check:check-spelling`: check selected text regardless of scope settings, or the file's configured scopes when nothing is selected.

Commands available in `lumine-text-editor:not([readonly])`:

- `spell-check:correct-misspelling`: show corrections for the misspelling under the cursor.

Commands available in `lumine-workspace`:

- `spell-check:clear-checked-selection`: drop the results of the last explicit spelling check.

## Usage

Selecting **None** as a file's grammar disables spelling checks, including explicit selection checks, and clears its cached corrections. Checking becomes available again when a grammar is selected.

A misspelling is reported as a hint by default: a subtle underline without a gutter dot. Set **Severity** to `error` to use a red underline.

Corrections are autocomplete suggestions. `spell-check:correct-misspelling` opens the autocomplete menu on the misspelling under the cursor and the corrections are at the top of it; picking one replaces the whole word, wherever inside it the cursor happened to be. A misspelling with exactly one correction is simply fixed, since the menu confirms a lone suggestion without opening. They do not appear while typing — only when the menu is asked for. With the `intentions` package installed the same set is in its code-action menu too, beside a language server's own fixes.

`spell-check:add-known-word` is a command rather than a menu row, because adding a word to the dictionary changes a setting instead of replacing text. It always works. **Offer Known Word Actions** is a separate question — whether the same action is also offered among the code actions at the cursor — and does not gate the command.

**Checked Grammars** decides which files and descendant scopes are checked as you type. With no selection, `spell-check:check-spelling` checks the whole file using those grammar settings and **Excluded Scopes**. Select text to check every nonempty selection regardless of both settings — a docstring or a comment block in a source file the settings do not cover, without turning checking on for that whole language. Those results are reported separately and stay put until the command is run again, cleared, or the words are edited. Corrections work on them exactly as on anything else, so a word the command marked can be fixed or added to Known Words where it stands.

**Excluded Scopes** keeps code and link targets out of prose by default: fenced and indented code blocks, inline code spans, embedded source regions, link destinations and URLs, HTML tag names, attribute names and attribute values inside a checked grammar are not checked. Visible link text, image descriptions, link titles and text between HTML tags are still checked. Clear the setting to check those regions too, or add selectors of your own to exclude more.

Where checking happens is the linter's decision, not this package's: only documents are linted — the pane items open in the workspace, saved or not, plus any editor its owner registered through the `linter.editors` service, such as a commit message box. A diff view, a patch preview or the field inside a picker is never checked; none of them is a document.

## Customization

Native dictionaries and external checker modules receive complete strings under a 2 Mi UTF-16 input budget. Queued requests retain immutable snapshots and materialize only when selected to run; editing, grammar changes or cancellation retire stale requests. Automatic checks pause with one notification and clear old diagnostics when the input or 10,000-result presentation budget is exceeded, then resume after shrinking. Explicit selection checks apply the input budget to their combined text and report failure without publishing partial results or claiming that no misspellings exist.

Misspellings are the linter's markers, so they are styled with its severity classes. To make them stand out from other diagnostics of the same severity, target the excerpt in your `styles.css`:

```css
.diagnostics-row .diagnostics-excerpt {
  font-style: italic;
}
```

## Services

- [`spell-check`](docs/spell-check.md): consumed to combine external checker modules with the built-in checkers.
- `linter.provider`: provided to report each misspelling as a diagnostic.
- `autocomplete.provider`: provided to offer the corrections in the autocomplete menu, above the buffer's own words.
- `intentions.list`: provided to offer the corrections as code actions at the cursor.
- `linter.registry`: consumed to publish explicit spelling results, which persist until they are replaced.
- `linter.lint`: consumed to refresh document diagnostics when spelling settings change.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
