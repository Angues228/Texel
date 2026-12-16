# Changelog

## [Unreleased]
- A revision compiled in the temporary copy can no longer overwrite the original's build output: XeLaTeX/LuaLaTeX `.xdv`/`.dvi`, BibTeX/Biber (`.bbl`, `.blg`, `.bcf`, `.run.xml`), Beamer, and index files are no longer symlinked into it, and subdirectories are mirrored as real directories with file-level symlinks so `\include` chapter `.aux` files stay isolated too. Previously a broken XeLaTeX revision could corrupt `<name>.xdv`, and the next **Compile PDF** turned it into a garbled PDF.
- **Compile PDF** now reports a failed build instead of silently showing the previous PDF, and the error lists the TeX error lines (`file:line: message`) rather than the trailing missing-character warnings. A failed temporary build no longer leaves its folder behind.
- AI replies that are not valid JSON are never compiled as LaTeX: raw line breaks inside JSON strings are repaired, other malformed JSON is reported as a parse error, and replies whose LaTeX backslashes were lost (`\begin` read as a backspace) are rejected with a clear message. The prompt now asks for escaped backslashes and `\n`.

## [0.1.2] - 2026-12-15
- Adaptive PDF-first workspace layout: fit-to-width rendering by default with pane-resize refitting, viewport-lazy page rasterization, and scroll-position preservation across zoom, layout, and diff transitions.
- Collapsible, responsive **AI & Notes** drawer that expands automatically on annotation or revision, docking at the bottom in narrow split panes and on the right in wide panes, with composer/review view switching.
- Compact single-row toolbar (folding to icons on narrow panes), on-demand **Original** / **Typeset Diff** / **Side-by-Side** switcher (auto-choosing single-column diff in narrow panes), and bottom footer bar with live status, page counter, and `中文 / EN` toggle.

## [0.1.1] - 2026-12-15
- Compile with XeLaTeX or LuaLaTeX when the document needs it: a `% !TEX program = ...` line wins, otherwise packages such as `fontspec` or `xeCJK` in the root file or a local `.cls` / `.sty` select the engine. Templates that require XeLaTeX no longer print their font setup as body text.
- Clicking **Compile PDF** while reviewing a revision keeps its typeset diff and side-by-side view, instead of hiding the diff while the proposed edits stay in the sidebar.

## [0.1.0] - 2026-11-20
- Initial public release of Texel: lightweight PDF-centric AI LaTeX workspace inside VS Code.
- Interactive `pdf.js` PDF viewer with **Box** and **Text** selection tools, color-grouped annotations, and double-click reverse SyncTeX jump.
- Automatic SyncTeX coordinate-to-LaTeX environment expansion and word-level printed-text line matching for text selections.
- Multi-backend AI revisions (`vscode-lm`, `openai-compatible` with `SecretStorage` API keys, and local `cli`) with 6 built-in skills (**Grammar**, **Clarity**, **Tighten**, **Notation**, **Address Comment**, **Build Warnings**) plus custom `.texel/skills/*.md`.
- Per-edit **Accept** / **Reject** review, inline feedback for multi-round AI revisions, and live-buffer snippet relocation before writing `.tex` edits.
- Isolated `latexdiff` + `latexmk` typeset diff preview (**Original**, **Typeset Diff**, **Side-by-Side**) and native `vscode.diff` source comparison.
- Machine-scoped execution/endpoint settings (`texel.apiBaseUrl`, `texel.cliCommand`, `texel.texBinPath`), Workspace Trust enforcement, nonce-based webview CSP, and `THIRD-PARTY-NOTICES.md` for `pdf.js`.
- Bilingual English / Simplified Chinese UI (`package.nls*.json`, `texel.language`, and live toolbar `中文 / EN` switch), plus custom extension and light/dark toolbar icons.
