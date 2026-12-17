# Changelog

## 0.1.5 - 2026-12-17
- **Cross-page box & text selection**: Dragging a box or selecting text now works smoothly across page breaks (up or down), without getting clipped at page borders or pulled off-target by running headers.
- **Natural text selection**: Fixed Text mode selecting upward from the bottom of the page when dragging from or across empty whitespace.
- **Auto-fix AI syntax slips**: When an AI revision fails to compile (for example, putting `$` inside `\begin{equation}`), Texel now feeds the exact TeX error back to the model once to fix it automatically before showing an error.
- **Better TeX error context & Chinese clarity**: Compile errors now include the offending `l.<line>` source line even across multi-line TeX diagnostics, and the **Clarity** skill keeps your document's language instead of forcing English.

## 0.1.4 - 2026-12-16
- **No-escape AI output**: Switched AI revisions from JSON strings to raw `<edit>` blocks so LaTeX backslashes (`\begin`, `\frac`, `\|`, `\\`) and quotes never need escaping. Kept JSON parsing as a fallback with automatic backslash repair and clearer truncation/parse errors.

## 0.1.3 - 2026-12-16
- **Isolated diff builds**: Temp builds no longer touch your project's build files (`.xdv`, `.bbl`, or chapter `.aux` files in `\include` folders). A broken revision can no longer corrupt your next **Compile PDF**.
- **Safer AI parsing**: Broken JSON from a model is never compiled as LaTeX. Raw line breaks in JSON strings are fixed automatically, and replies that drop LaTeX backslashes fail fast with a clear message.
- **Clearer compile errors**: **Compile PDF** now flags failed builds instead of showing an old PDF, and surfaces the actual `file:line` TeX errors instead of trailing missing-character warnings.

## 0.1.2 - 2026-12-15
- **Fit-to-width PDF view**: Pages fit your split pane out of the box, resize smoothly, and hold your scroll position when zooming or switching views.
- **Collapsible AI drawer**: Hide **AI & Notes** while reading without losing your marks. It opens automatically when you mark a region or get edits—at the bottom in narrow splits, or on the right in wide panes.
- **Cleaner controls**: One-row toolbar that folds to icons in narrow windows, a diff switcher that only shows up when you have a diff, and a compact footer with status, page count, and `中文 / EN`.

## 0.1.1 - 2026-12-15
- **Auto TeX engine**: Picks `xelatex` or `lualatex` automatically from `% !TEX program` or packages like `fontspec` and `xeCJK`—no more font config printed as body text.
- **Keep diff on recompile**: Clicking **Compile PDF** during review keeps your typeset diff instead of clearing it.

## 0.1.0 - 2026-11-20
- **First release**: Mark equations or text directly on the compiled PDF, map them to `.tex` with SyncTeX, and revise with AI inside VS Code.
- **Visual diff review**: Preview changes with `latexdiff`, accept or reject per edit, leave feedback for another round, and apply safely to `.tex`.
- **Bring your own model**: Works with VS Code language models (`vscode-lm`), OpenAI-compatible APIs, local CLIs, 6 built-in skills, and custom `.texel/skills/*.md`.
- **Bilingual & safe by default**: English and Simplified Chinese UI, Workspace Trust checks, and machine-scoped tool/API settings.
