// Integration tests: need latexmk, synctex, and latexdiff. Work in a temp copy of examples/.
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { applyEdits, buildTypesetDiff, compileLatex, getEnvWithTexPath } from '../compiler';
import { resolveBoxToSource } from '../synctex';

const ROOT = path.resolve(__dirname, '../..');
// Same default the extension uses, read from package.json so it is defined only there.
const TEX_BIN: string = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).contributes
  .configuration.properties['texel.texBinPath'].default;
const env = getEnvWithTexPath(TEX_BIN);

const has = (cmd: string, args: string[]) => {
  try {
    execFileSync(cmd, args, { env, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};
const skip = has('latexmk', ['-v']) && has('synctex', ['version']) ? false : 'latexmk/synctex not installed';
const hasLatexdiff = has('latexdiff', ['--version']);

describe('TeX pipeline', { skip }, () => {
  let dir = '';
  let tex = '';

  before(() => {
    // realpath: SyncTeX reports resolved paths (macOS /var -> /private/var).
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'texel-it-')));
    tex = path.join(dir, 'sample.tex');
    fs.copyFileSync(path.join(ROOT, 'examples', 'sample.tex'), tex);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('compiles with SyncTeX, maps a box to the equation, and builds a typeset diff', async () => {
    const { pdfPath } = await compileLatex(tex, TEX_BIN);
    assert.ok(fs.statSync(pdfPath).size > 1000);
    assert.ok(fs.existsSync(path.join(dir, 'sample.synctex.gz')));

    // Ask SyncTeX where the equation was typeset (first line with a non-empty box), then box that spot.
    const lines = fs.readFileSync(tex, 'utf8').split('\n');
    const eqStart = lines.findIndex((l) => l.includes('\\begin{equation}')) + 1;
    const eqEnd = lines.findIndex((l) => l.includes('\\end{equation}')) + 1;
    let record: string | undefined;
    for (let line = eqStart; !record && line <= eqEnd; line++) {
      const view = execFileSync('synctex', ['view', '-i', `${line}:1:${tex}`, '-o', pdfPath], {
        cwd: dir,
        env,
        encoding: 'utf8'
      });
      record = view.split('Output:').slice(1).find((r) => /H:[1-9]/.test(r));
    }
    assert.ok(record, 'SyncTeX found no typeset box for the equation');
    const num = (key: string) => Number(record.match(new RegExp(`^${key}:([0-9.]+)`, 'm'))?.[1]);

    const loc = await resolveBoxToSource(
      pdfPath,
      { page: num('Page'), x: num('x'), y: Math.max(0, num('y') - 8), width: 120, height: 18 },
      TEX_BIN
    );
    assert.equal(path.resolve(loc.file), path.resolve(tex));
    assert.ok(loc.snippet.startsWith('\\begin{equation}'), loc.snippet);
    assert.ok(loc.snippet.endsWith('\\end{equation}'), loc.snippet);

    const proposed = applyEdits(fs.readFileSync(tex, 'utf8'), [
      { startLine: loc.startLine, originalSnippet: loc.snippet, proposedSnippet: '\\begin{equation}\nE^2 = (p c)^2 + (m c^2)^2\n\\end{equation}' }
    ]);
    const diff = await buildTypesetDiff({
      rootTexPath: tex,
      targetTexPath: tex,
      proposedTargetContent: proposed,
      texBinPath: TEX_BIN
    });
    try {
      assert.ok(fs.statSync(diff.afterPdfPath).size > 1000);
      assert.ok(fs.statSync(diff.diffPdfPath).size > 1000);
      const logPath = path.join(diff.workDir, 'sample.log');
      const logTail = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-800) : '';
      assert.equal(diff.usedDiffFallback, !hasLatexdiff, `latexdiff compile fell back:\n${logTail}`);
      assert.equal(fs.readFileSync(tex, 'utf8').includes('(p c)^2'), false, 'original .tex was modified');
    } finally {
      fs.rmSync(diff.workDir, { recursive: true, force: true });
    }
  });

  it('keeps a broken revision and a failed build away from the original build output', { skip: !has('xelatex', ['--version']) && 'xelatex not installed' }, async () => {
    const xe = path.join(dir, 'xe.tex');
    fs.writeFileSync(xe, '% !TEX program = xelatex\n\\documentclass{article}\n\\begin{document}\nhello\n\\end{document}\n');
    const { pdfPath } = await compileLatex(xe, TEX_BIN);
    const outputs = ['xe.xdv', 'xe.pdf'].map((n) => path.join(dir, n));
    const before = outputs.map((f) => fs.readFileSync(f));

    // The revision breaks the build inside the temp copy; its .xdv/.pdf must not be the original's.
    await assert.rejects(
      buildTypesetDiff({
        rootTexPath: xe,
        targetTexPath: xe,
        proposedTargetContent: '\\documentclass{article}\n\\begin{document}\n\\oops\n\\end{document}\n',
        texBinPath: TEX_BIN
      }),
      /xe\.tex:3: Undefined control sequence/
    );
    assert.deepEqual(outputs.map((f) => fs.readFileSync(f)), before);

    // Same for the user's own broken source: the stale PDF must not be reported as a success.
    fs.writeFileSync(xe, '% !TEX program = xelatex\n\\documentclass{article}\n\\begin{document}\n\\oops\n\\end{document}\n');
    await assert.rejects(compileLatex(xe, TEX_BIN), /xe\.tex:4: Undefined control sequence/);
    assert.ok(fs.existsSync(pdfPath));
  });

  it('keeps subdir .aux files isolated when building diffs for \\include chapters', async () => {
    const proj = path.join(dir, 'multi');
    const chDir = path.join(proj, 'chapters');
    fs.mkdirSync(chDir, { recursive: true });
    const main = path.join(proj, 'main.tex');
    const ch1 = path.join(chDir, 'ch1.tex');
    const ch2 = path.join(chDir, 'ch2.tex');
    fs.writeFileSync(main, '\\documentclass{article}\n\\begin{document}\n\\include{chapters/ch1}\n\\include{chapters/ch2}\n\\end{document}\n');
    fs.writeFileSync(ch1, '\\section{One}\\label{sec:one}\nAlpha.\n');
    fs.writeFileSync(ch2, '\\section{Two}\\label{sec:two}\nSee Section~\\ref{sec:one}.\n');

    await compileLatex(main, TEX_BIN);
    const auxFiles = [path.join(chDir, 'ch1.aux'), path.join(chDir, 'ch2.aux')];
    const beforeAux = auxFiles.map((f) => fs.readFileSync(f, 'utf8'));

    const diff = await buildTypesetDiff({
      rootTexPath: main,
      targetTexPath: ch1,
      proposedTargetContent: '\\section{One Revised}\\label{sec:one-new}\nBeta.\n',
      texBinPath: TEX_BIN
    });
    try {
      assert.ok(fs.statSync(diff.diffPdfPath).size > 1000);
      assert.deepEqual(auxFiles.map((f) => fs.readFileSync(f, 'utf8')), beforeAux);
    } finally {
      fs.rmSync(diff.workDir, { recursive: true, force: true });
    }
  });

  it('resolves cross-page box and text selections without running-header drift', async () => {
    const mpDir = path.join(dir, 'multipage');
    fs.mkdirSync(mpDir, { recursive: true });
    const mpTex = path.join(mpDir, 'mp.tex');
    const paras = Array.from(
      { length: 40 },
      (_, i) => `Paragraph ${i + 1}: Sample academic prose used to test cross-page selection mapping.`
    );
    const tailMarker = 'FINAL TAIL SENTENCE ON LAST PAGE.';
    fs.writeFileSync(
      mpTex,
      [
        '\\documentclass{article}',
        '\\pagestyle{headings}',
        '\\begin{document}',
        '\\section{Intro}',
        ...paras.map((p) => `${p}\n`),
        tailMarker,
        '\\end{document}'
      ].join('\n')
    );
    const { pdfPath } = await compileLatex(mpTex, TEX_BIN);
    const lines = fs.readFileSync(mpTex, 'utf8').split('\n');
    const viewPos = (line: number, page?: number) => {
      const view = execFileSync('synctex', ['view', '-i', `${line}:1:${mpTex}`, '-o', pdfPath], {
        cwd: mpDir,
        env,
        encoding: 'utf8'
      });
      const rec = view
        .split('Output:')
        .slice(1)
        .find((r) => /H:[1-9]/.test(r) && (!page || r.includes(`Page:${page}`)));
      assert.ok(rec, `missing SyncTeX view record for line ${line}`);
      const num = (k: string) => Number(rec.match(new RegExp(`^${k}:([0-9.]+)`, 'm'))?.[1]);
      return { page: num('Page'), x: num('x'), y: num('y'), w: num('W'), h: num('H') };
    };

    // Find the first paragraph on page 2 and the one right before it on page 1.
    let splitIdx = -1;
    let p1Pos = viewPos(5);
    let p2Pos = p1Pos;
    for (let i = 0; i < paras.length; i++) {
      const lineNum = lines.findIndex((l) => l.includes(`Paragraph ${i + 1}:`)) + 1;
      const pos = viewPos(lineNum);
      if (pos.page === 2) {
        splitIdx = i;
        p2Pos = pos;
        break;
      }
      p1Pos = pos;
    }
    assert.ok(splitIdx > 1, 'expected paragraphs to cross onto page 2');
    const startLine = lines.findIndex((l) => l.includes(`Paragraph ${splitIdx}:`)) + 1;
    const endLine = lines.findIndex((l) => l.includes(`Paragraph ${splitIdx + 2}:`)) + 1;
    const p2EndPos = viewPos(endLine, 2);

    // Cross-page box: starts on page 1 at p1Pos, touches y=0 (top running-header zone) on page 2, ends at p2EndPos.
    const boxLoc = await resolveBoxToSource(
      pdfPath,
      {
        page: 1,
        x: p1Pos.x,
        y: Math.max(0, p1Pos.y - 10),
        width: 320,
        height: 792 - Math.max(0, p1Pos.y - 10),
        rects: [
          { page: 1, x: p1Pos.x, y: Math.max(0, p1Pos.y - 10), width: 320, height: 792 - Math.max(0, p1Pos.y - 10) },
          { page: 2, x: p2Pos.x, y: 0, width: 320, height: p2EndPos.y + 4 }
        ]
      },
      TEX_BIN
    );
    assert.ok(boxLoc.snippet.includes(`Paragraph ${splitIdx}:`), boxLoc.snippet);
    assert.ok(boxLoc.snippet.includes(`Paragraph ${splitIdx + 2}:`), boxLoc.snippet);
    assert.ok(!boxLoc.snippet.includes(tailMarker), 'running header caused endLine to jump to page 2 bottom');

    // Cross-page text selection spanning the last paragraph on page 1 and the first two on page 2.
    const textLoc = await resolveBoxToSource(
      pdfPath,
      {
        page: 1,
        x: p1Pos.x,
        y: Math.max(0, p1Pos.y - 10),
        width: 320,
        height: 14,
        text: `${paras[splitIdx - 1]} 1 INTRO 2 ${paras[splitIdx]} ${paras[splitIdx + 1]}`,
        rects: [
          { page: 1, x: p1Pos.x, y: Math.max(0, p1Pos.y - 10), width: 320, height: 12 },
          { page: 2, x: p2Pos.x, y: 95, width: 140, height: 12 },
          { page: 2, x: p2EndPos.x, y: Math.max(0, p2EndPos.y - 10), width: 320, height: 12 }
        ]
      },
      TEX_BIN
    );
    assert.equal(textLoc.startLine, startLine);
    assert.equal(textLoc.endLine, endLine);
  });
});
