import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export function getEnvWithTexPath(texBinPath?: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const parts = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const dir = texBinPath?.trim();
  if (dir && !parts.includes(dir) && fs.existsSync(dir)) {
    parts.unshift(dir);
  }
  env.PATH = parts.join(path.delimiter);
  return env;
}

export type TexEngine = 'pdflatex' | 'xelatex' | 'lualatex';

const LATEXMK_ENGINE_FLAG: Record<TexEngine, string> = {
  pdflatex: '-pdf',
  xelatex: '-xelatex',
  lualatex: '-lualatex'
};
const MAGIC_PROGRAM_RE = /^%\s*!\s*TeX\s+(?:TS-)?program\s*=\s*(pdflatex|xelatex|lualatex)\b/im;
const loads = (packages: string) =>
  new RegExp(`\\\\(?:usepackage|RequirePackage)\\s*(?:\\[[^\\]]*\\])?\\s*\\{[^}]*\\b(?:${packages})\\b`);
const NEEDS_LUATEX_RE = loads('luatexja|luacode|luaotfload');
const NEEDS_XETEX_OR_LUATEX_RE = loads('fontspec|xeCJK|unicode-math|polyglossia|libertinus-otf');

/**
 * The engine for the root .tex file. A `% !TEX program = ...` line wins. Otherwise the
 * root file and the .cls/.sty files beside it are checked for packages that pdfTeX
 * cannot run (pdflatex would print their font setup as body text); pdflatex if none.
 */
export function detectEngine(texPath: string): TexEngine {
  const root = fs.readFileSync(texPath, 'utf8');
  const magic = root.match(MAGIC_PROGRAM_RE);
  if (magic) {
    return magic[1].toLowerCase() as TexEngine;
  }
  const dir = path.dirname(texPath);
  const localClasses = fs
    .readdirSync(dir)
    .filter((name) => /\.(cls|sty)$/i.test(name))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'));
  const code = [root, ...localClasses].map((text) => text.replace(/(?<!\\)%.*$/gm, '')).join('\n');
  if (NEEDS_LUATEX_RE.test(code)) {
    return 'lualatex';
  }
  return NEEDS_XETEX_OR_LUATEX_RE.test(code) ? 'xelatex' : 'pdflatex';
}

/**
 * The lines that explain a failed run. latexmk prints the TeX errors (`file:line: msg` or
 * `! msg`) on stdout but ends stderr with a long "missing character" warning list that would
 * otherwise fill the tail; fall back to the raw tail only when no error line is found.
 */
export function summarizeTexErrors(stdout: string, stderr = ''): string {
  const lines = stdout.split(/\r?\n/);
  const isErrorLine = (line: string) => /^(! |\S[^:]*:\d+: )/.test(line);
  const errors: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isErrorLine(lines[i])) {
      continue;
    }
    errors.push(lines[i]);
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      if (isErrorLine(lines[j])) {
        break;
      }
      if (/^l\.\d+ /.test(lines[j])) {
        errors.push(lines[j]);
        break;
      }
    }
  }
  const picked = errors.length ? errors.slice(0, 12) : (stdout + '\n' + stderr).trim().split('\n').slice(-25);
  return picked.join('\n');
}

export async function compileLatex(
  texPath: string,
  texBinPath?: string
): Promise<{ pdfPath: string; log: string }> {
  const absTex = path.resolve(texPath);
  const dir = path.dirname(absTex);
  const baseName = path.basename(absTex);
  const pdfPath = absTex.replace(/\.tex$/i, '.pdf');
  const engineFlag = LATEXMK_ENGINE_FLAG[detectEngine(absTex)];
  const pdfStamp = () => (fs.existsSync(pdfPath) ? fs.statSync(pdfPath).mtimeMs : 0);
  const stampBefore = pdfStamp();

  let stdout = '';
  let stderr = '';
  try {
    const res = await execFileAsync(
      'latexmk',
      [engineFlag, '-synctex=1', '-interaction=nonstopmode', '-file-line-error', baseName],
      {
        cwd: dir,
        env: getEnvWithTexPath(texBinPath),
        maxBuffer: 10 * 1024 * 1024
      }
    );
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    stdout = execErr.stdout || '';
    stderr = execErr.stderr || '';
    // A PDF left over from an earlier build is not the result of this run.
    if (pdfStamp() === stampBefore) {
      throw new Error(`LaTeX compilation failed for ${baseName}:\n${summarizeTexErrors(stdout, stderr) || execErr.message}`);
    }
  }

  if (!fs.existsSync(pdfPath)) {
    throw new Error(`latexmk completed but PDF was not created at ${pdfPath}`);
  }

  return { pdfPath, log: stdout + (stderr ? '\n' + stderr : '') };
}

export function applySnippetReplacement(
  originalContent: string,
  startLine: number,
  endLine: number,
  newSnippet: string
): string {
  const eol = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = originalContent.split(/\r?\n/);
  const before = lines.slice(0, Math.max(0, startLine - 1));
  const after = lines.slice(Math.min(lines.length, endLine));
  const replacementLines = newSnippet.replace(/\r\n/g, '\n').split('\n');
  return [...before, ...replacementLines, ...after].join(eol);
}

/**
 * Where `snippet` sits in `content` now. The lines it was read from win if they still
 * match; otherwise the exact match closest to them (the file was edited since the
 * selection). Null when the snippet text no longer exists.
 */
export function relocateSnippet(
  content: string,
  startLine: number,
  snippet: string
): { startLine: number; endLine: number } | null {
  const lines = content.split(/\r?\n/);
  const want = snippet.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd());
  const matchesAt = (i: number) =>
    i >= 0 && i + want.length <= lines.length && want.every((w, k) => lines[i + k].trimEnd() === w);

  let best = matchesAt(startLine - 1) ? startLine - 1 : -1;
  for (let i = 0; best !== startLine - 1 && i + want.length <= lines.length; i++) {
    if (matchesAt(i) && (best < 0 || Math.abs(i - startLine + 1) < Math.abs(best - startLine + 1))) {
      best = i;
    }
  }
  return best < 0 ? null : { startLine: best + 1, endLine: best + want.length };
}

/**
 * Applies edits to `content` after relocating each one, so line drift since the PDF
 * selection never overwrites the wrong text. Throws instead of guessing.
 */
export function applyEdits(
  content: string,
  edits: Array<{ startLine: number; originalSnippet: string; proposedSnippet: string }>
): string {
  const located = edits
    .map((edit) => {
      const loc = relocateSnippet(content, edit.startLine, edit.originalSnippet);
      if (!loc) {
        throw new Error(
          `The source near line ${edit.startLine} changed after it was selected. Re-select that region on the PDF.`
        );
      }
      return { ...loc, text: edit.proposedSnippet };
    })
    .sort((a, b) => b.startLine - a.startLine);

  for (let i = 1; i < located.length; i++) {
    if (located[i].endLine >= located[i - 1].startLine) {
      throw new Error(
        `Two edits overlap (lines ${located[i].startLine}-${located[i].endLine} and ${located[i - 1].startLine}-${located[i - 1].endLine}). Remove one of the overlapping selections.`
      );
    }
  }
  return located.reduce(
    (text, loc) => applySnippetReplacement(text, loc.startLine, loc.endLine, loc.text),
    content
  );
}

// Everything a TeX run writes next to the root file. Symlinking one of these would let the
// temp-dir build overwrite the user's original (e.g. a .xdv that latexmk later turns into the PDF).
const BUILD_ARTIFACT_RE =
  /(\.(aux|log|fls|fdb_latexmk|out|toc|lof|lot|xdv|dvi|bbl|blg|bcf|run\.xml|nav|snm|vrb|idx|ilg|ind|synctex(\.gz)?)|-blx\.bib)$/i;

const SKIP_MIRROR_DIRS = new Set(['.git', 'node_modules', '.vscode', '.texel']);

/**
 * Mirrors rootDir into destDir using real subdirectories and file-level symlinks, skipping
 * build artifacts and targetTexPath so temp-dir compiles (including `\include` chapters)
 * never write back into the original project.
 */
export function mirrorWorkspaceForTarget(
  srcDir: string,
  destDir: string,
  relTargetSegments: string[],
  rootPdfName?: string
): void {
  fs.mkdirSync(destDir, { recursive: true });
  const [head, ...rest] = relTargetSegments;

  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcEntry = path.join(srcDir, entry.name);
    const destEntry = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_MIRROR_DIRS.has(entry.name) && entry.name !== head) {
        continue;
      }
      mirrorWorkspaceForTarget(srcEntry, destEntry, entry.name === head ? rest : []);
      continue;
    }
    if (
      BUILD_ARTIFACT_RE.test(entry.name) ||
      entry.name === rootPdfName ||
      (entry.name === head && rest.length === 0)
    ) {
      continue;
    }
    if (!fs.existsSync(destEntry)) {
      fs.symlinkSync(srcEntry, destEntry);
    }
  }
}

function cleanBuildArtifacts(dir: string, rootPdfName?: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      cleanBuildArtifacts(full);
    } else if (BUILD_ARTIFACT_RE.test(entry.name) || entry.name === rootPdfName) {
      fs.rmSync(full, { force: true });
    }
  }
}

export async function buildTypesetDiff(params: {
  rootTexPath: string;
  targetTexPath: string;
  proposedTargetContent: string;
  texBinPath?: string;
}): Promise<{
  diffPdfPath: string;
  afterPdfPath: string;
  workDir: string;
  usedDiffFallback: boolean;
}> {
  const rootAbs = path.resolve(params.rootTexPath);
  const targetAbs = path.resolve(params.targetTexPath);
  const rootDir = path.dirname(rootAbs);
  const relTarget = path.relative(rootDir, targetAbs);

  if (relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
    throw new Error(`Target file ${targetAbs} must reside under root directory ${rootDir}`);
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'texel-diff-'));
  const relSegments = relTarget.split(path.sep).filter(Boolean);
  const rootPdfName = path.basename(rootAbs).replace(/\.tex$/i, '.pdf');
  mirrorWorkspaceForTarget(rootDir, workDir, relSegments, rootPdfName);

  const workRootTex = path.join(workDir, path.basename(rootAbs));
  const workTargetTex = path.join(workDir, relTarget);
  const afterTargetSnapshot = path.join(workDir, '__after_target.tex');
  const afterPdfSnapshot = path.join(workDir, '__after.pdf');

  let afterResult: { pdfPath: string };
  try {
    fs.writeFileSync(afterTargetSnapshot, params.proposedTargetContent, 'utf8');
    fs.writeFileSync(workTargetTex, params.proposedTargetContent, 'utf8');
    afterResult = await compileLatex(workRootTex, params.texBinPath);
  } catch (err) {
    // The caller only learns workDir on success, so a failed build must clean up after itself.
    fs.rmSync(workDir, { recursive: true, force: true });
    throw err;
  }
  fs.copyFileSync(afterResult.pdfPath, afterPdfSnapshot);

  let diffPdfPath = afterPdfSnapshot;
  let usedDiffFallback = false;

  try {
    const { stdout: diffTex } = await execFileAsync(
      'latexdiff',
      ['--math-markup=whole', targetAbs, afterTargetSnapshot],
      {
        cwd: workDir,
        env: getEnvWithTexPath(params.texBinPath),
        maxBuffer: 10 * 1024 * 1024
      }
    );

    // Clean build artifacts before compiling diff so latexmk sees fresh source
    cleanBuildArtifacts(workDir, rootPdfName);

    fs.writeFileSync(workTargetTex, diffTex, 'utf8');
    const diffResult = await compileLatex(workRootTex, params.texBinPath);
    diffPdfPath = path.join(workDir, '__diff.pdf');
    fs.copyFileSync(diffResult.pdfPath, diffPdfPath);
  } catch {
    // latexdiff output can fail to compile on unusual macros; show the plain after.pdf instead.
    usedDiffFallback = true;
    diffPdfPath = afterPdfSnapshot;
  }

  return {
    diffPdfPath,
    afterPdfPath: afterPdfSnapshot,
    workDir,
    usedDiffFallback
  };
}
