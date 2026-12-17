import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  type AiProvider,
  type AiProviderConfig,
  BUILTIN_SKILLS,
  type LmRunner,
  type ProposedEdit,
  generateRevision,
  loadSkills,
  reviseWithFeedback
} from './ai';
import { applyEdits, buildTypesetDiff, compileLatex } from './compiler';
import {
  BUILTIN_SKILL_LABELS_ZH,
  HOST_STRINGS,
  type LanguageSetting,
  type Locale,
  WEBVIEW_STRINGS,
  formatMessage,
  resolveLocale
} from './i18n';
import type { ExtensionMessage, WebviewMessage } from './protocol';
import { type PdfBox, resolveBoxToSource } from './synctex';

const SECRET_KEY = 'texel.apiKey';
const PDFJS_DIR = ['node_modules', 'pdfjs-dist', 'legacy', 'build'];
const BUILTIN_SKILL_SET = new Set(BUILTIN_SKILLS);

function currentLocale(): Locale {
  const setting = vscode.workspace.getConfiguration('texel').get<LanguageSetting>('language');
  return resolveLocale(setting, vscode.env.language);
}

class TexelDiffContentProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  setContent(uri: vscode.Uri, text: string): void {
    this.contents.set(uri.toString(), text);
    this.onDidChangeEmitter.fire(uri);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }
}

/** Text of `file` as the user sees it: the open (possibly unsaved) buffer, else disk. */
function currentText(file: string): string {
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  return doc ? doc.getText() : fs.readFileSync(file, 'utf8');
}

function groupByFile(edits: ProposedEdit[]): Map<string, ProposedEdit[]> {
  const byFile = new Map<string, ProposedEdit[]>();
  for (const edit of edits) {
    byFile.set(edit.file, [...(byFile.get(edit.file) || []), edit]);
  }
  return byFile;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

class TexelWorkspacePanel {
  static currentPanel: TexelWorkspacePanel | undefined;

  private readonly disposables: vscode.Disposable[] = [];
  private tempWorkDir: string | null = null;
  private diffSeq = 0;
  private lastCompileLog = '';
  private locale: Locale = currentLocale();

  static createOrShow(
    context: vscode.ExtensionContext,
    diffProvider: TexelDiffContentProvider,
    texPath: string,
    compileFirst: boolean
  ): void {
    const column = vscode.ViewColumn.Beside;
    const existing = TexelWorkspacePanel.currentPanel;
    if (existing) {
      existing.rootTexPath = texPath;
      existing.panel.reveal(column);
      void existing.report(existing.load(compileFirst));
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'texelWorkspace',
      `Texel: ${path.basename(texPath)}`,
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, 'media'),
          vscode.Uri.joinPath(context.extensionUri, ...PDFJS_DIR)
        ]
      }
    );

    TexelWorkspacePanel.currentPanel = new TexelWorkspacePanel(
      panel,
      context,
      diffProvider,
      texPath,
      compileFirst
    );
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly diffProvider: TexelDiffContentProvider,
    private rootTexPath: string,
    private readonly compileOnStart: boolean
  ) {
    this.panel.webview.html = this.getHtml();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      (msg) => void this.report(this.handleMessage(msg)),
      null,
      this.disposables
    );
    vscode.workspace.onDidChangeConfiguration(
      (ev) => {
        if (ev.affectsConfiguration('texel.language')) {
          const next = currentLocale();
          if (next !== this.locale) {
            this.locale = next;
            this.sendLocale();
          }
        }
      },
      null,
      this.disposables
    );
  }

  /** The PDF latexmk writes next to the root .tex file. */
  private get pdfPath(): string {
    return this.rootTexPath.replace(/\.tex$/i, '.pdf');
  }

  /** Shows any failure of `task` in the panel's error banner. */
  private async report(task: Promise<void>): Promise<void> {
    try {
      await task;
    } catch (err) {
      this.post({ type: 'error', text: errorText(err) });
    }
  }

  private async load(compileFirst: boolean): Promise<void> {
    this.sendLocale();
    await (compileFirst ? this.compileAndSend() : this.loadExistingOrCompile());
  }

  private async getConfig(): Promise<{ ai: AiProviderConfig; texBinPath: string }> {
    // Defaults come from package.json; get() only returns undefined for unknown keys.
    const cfg = vscode.workspace.getConfiguration('texel');
    const get = <T>(key: string) => cfg.get<T>(key) as T;
    // SecretStorage first; the plain setting is only a deprecated fallback.
    const apiKey = (await this.context.secrets.get(SECRET_KEY)) || get<string>('apiKey');
    return {
      ai: {
        provider: get<AiProvider>('aiProvider'),
        apiBaseUrl: get<string>('apiBaseUrl'),
        apiKey,
        model: get<string>('model'),
        cliCommand: get<string>('cliCommand')
      },
      texBinPath: get<string>('texBinPath')
    };
  }

  private workspaceDir(): string {
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(this.rootTexPath));
    return folder ? folder.uri.fsPath : path.dirname(this.rootTexPath);
  }

  /** Workspace skills are prompt text from the repository, so only trusted workspaces get them. */
  private skills() {
    return loadSkills(vscode.workspace.isTrusted ? this.workspaceDir() : undefined);
  }

  private hostText() {
    return HOST_STRINGS[this.locale];
  }

  /** latexmk runs project latexmkrc files, and AI revisions get written back into the project. */
  private requireTrust(action: string): void {
    if (!vscode.workspace.isTrusted) {
      throw new Error(formatMessage(this.hostText().trustRequired, { action }));
    }
  }

  /** Sends the UI strings, and the skills since their labels are localized too. */
  private sendLocale(): void {
    this.post({ type: 'locale', locale: this.locale, strings: WEBVIEW_STRINGS[this.locale] });
    this.sendSkills();
  }

  private async setLanguage(locale: Locale): Promise<void> {
    this.locale = locale;
    this.sendLocale();
    try {
      await vscode.workspace.getConfiguration('texel').update('language', locale, vscode.ConfigurationTarget.Global);
    } catch {
      // Still applied live in the current panel even if user settings are read-only.
    }
  }

  private sendSkills(): void {
    const skills = this.skills().map((s) => ({
      id: s.id,
      label:
        this.locale === 'zh-CN' && BUILTIN_SKILL_SET.has(s)
          ? BUILTIN_SKILL_LABELS_ZH[s.id] || s.label
          : s.label
    }));
    this.post({ type: 'skills', skills });
  }

  private cleanupTempWorkDir(): void {
    if (this.tempWorkDir && fs.existsSync(this.tempWorkDir)) {
      fs.rmSync(this.tempWorkDir, { recursive: true, force: true });
    }
    this.tempWorkDir = null;
  }

  private dispose(): void {
    TexelWorkspacePanel.currentPanel = undefined;
    this.cleanupTempWorkDir();
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }

  private post(message: ExtensionMessage): void {
    void this.panel.webview.postMessage(message);
  }

  private sendPdf(pdfPath: string): void {
    this.post({ type: 'pdfData', originalBase64: fs.readFileSync(pdfPath).toString('base64') });
  }

  private async loadExistingOrCompile(): Promise<void> {
    if (!fs.existsSync(this.pdfPath)) {
      await this.compileAndSend();
      return;
    }
    this.sendPdf(this.pdfPath);
    this.post({
      type: 'status',
      text: formatMessage(this.hostText().loadedPdf, { file: path.basename(this.pdfPath) }),
      busy: false
    });
  }

  private async compileAndSend(): Promise<void> {
    const t = this.hostText();
    this.requireTrust(t.actionCompile);
    const { texBinPath } = await this.getConfig();
    this.post({
      type: 'status',
      text: formatMessage(t.compilingTex, { file: path.basename(this.rootTexPath) }),
      busy: true
    });
    const { pdfPath, log } = await compileLatex(this.rootTexPath, texBinPath);
    this.lastCompileLog = log;
    this.sendPdf(pdfPath);
    this.post({ type: 'status', text: this.hostText().compiledReady, busy: false });
  }

  private async jumpToSource(page: number, x: number, y: number): Promise<void> {
    const { texBinPath } = await this.getConfig();
    const loc = await resolveBoxToSource(this.pdfPath, { page, x, y, width: 1, height: 1 }, texBinPath);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(loc.file));
    const column =
      vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === doc.uri.fsPath)?.viewColumn ??
      vscode.ViewColumn.One;
    const editor = await vscode.window.showTextDocument(doc, column);
    const pos = new vscode.Position(Math.max(0, loc.startLine - 1), 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }

  private async resolveAnnotation(box: PdfBox): Promise<void> {
    const { texBinPath } = await this.getConfig();
    try {
      const loc = await resolveBoxToSource(this.pdfPath, box, texBinPath);
      this.post({
        type: 'annotationResolved',
        boxId: box.id,
        file: loc.file,
        startLine: loc.startLine,
        endLine: loc.endLine,
        snippet: loc.snippet
      });
    } catch (err) {
      this.post({ type: 'annotationError', boxId: box.id, error: errorText(err) });
    }
  }

  private async runVscodeLm(prompt: string, preferredModel: string): Promise<string> {
    let models = await vscode.lm.selectChatModels({ family: preferredModel });
    if (models.length === 0) {
      models = await vscode.lm.selectChatModels({});
    }
    if (models.length === 0) {
      throw new Error(this.hostText().noLmModel);
    }
    const response = await models[0].sendRequest(
      [vscode.LanguageModelChatMessage.User(prompt)],
      {},
      new vscode.CancellationTokenSource().token
    );
    let text = '';
    for await (const chunk of response.text) {
      text += chunk;
    }
    return text;
  }

  /** Compiles the typeset before/after diff for every edit not rejected, then hands the round to the webview. */
  private async previewEdits(edits: ProposedEdit[], groupColor: string): Promise<void> {
    const { texBinPath } = await this.getConfig();
    this.post({ type: 'status', text: this.hostText().compilingDiff, busy: true });
    this.cleanupTempWorkDir();

    // Limitation: the typeset diff covers the first edited file only; other files still get .tex diffs.
    const shown = edits.filter((e) => e.decision !== 'reject');
    const primaryFile = shown[0]?.file || this.rootTexPath;
    const proposedContent = applyEdits(
      currentText(primaryFile),
      shown.filter((e) => e.file === primaryFile)
    );

    const diffResult = await buildTypesetDiff({
      rootTexPath: this.rootTexPath,
      targetTexPath: primaryFile,
      proposedTargetContent: proposedContent,
      texBinPath
    });
    this.tempWorkDir = diffResult.workDir;

    this.post({
      type: 'revisionReady',
      groupColor,
      edits,
      diffBase64: fs.readFileSync(diffResult.diffPdfPath).toString('base64'),
      usedDiffFallback: diffResult.usedDiffFallback
    });
    this.post({
      type: 'status',
      text: diffResult.usedDiffFallback
        ? this.hostText().revisionReadyFallback
        : this.hostText().revisionReadyDiff,
      busy: false
    });
  }

  private latexWarnings(): string {
    const warnings = this.lastCompileLog
      .split(/\r?\n/)
      .filter((l) => /Warning|Overfull|Underfull|Undefined/.test(l))
      .slice(0, 40);
    return warnings.length ? `\nLaTeX warnings from the last compile:\n${warnings.join('\n')}` : '';
  }

  /** Asks the configured model for edits, then previews their typeset diff (auto-repairing compile errors once). */
  private async reviseWithAi(
    status: string,
    color: string,
    generate: (ai: AiProviderConfig, vscodeLm: LmRunner) => Promise<ProposedEdit[]>
  ): Promise<void> {
    this.requireTrust(this.hostText().actionAi);
    const { ai } = await this.getConfig();
    const vscodeLm: LmRunner = (prompt) => this.runVscodeLm(prompt, ai.model);
    this.post({ type: 'status', text: status, busy: true });
    const edits = await generate(ai, vscodeLm);
    try {
      await this.previewEdits(edits, color);
    } catch (err) {
      if (!(err instanceof Error && err.message.startsWith('LaTeX compilation failed'))) {
        throw err;
      }
      const accepted = edits.filter((e) => e.decision === 'accept');
      const toRepair = edits.filter((e) => e.decision !== 'accept');
      if (toRepair.length === 0) {
        throw new Error(formatMessage(this.hostText().aiCompileFailed, { error: err.message }));
      }
      this.post({ type: 'status', text: this.hostText().fixingCompileError, busy: true });
      const comment = [
        'Your revised LaTeX failed to compile:',
        err.message,
        'Fix the LaTeX syntax error (never put $ or $$ inside equation/align environments, keep all $ and {} balanced) while keeping the requested edit.'
      ].join('\n');
      const repaired = await reviseWithFeedback(
        { items: toRepair.map((edit) => ({ edit, comment })), instruction: '', providerConfig: ai },
        vscodeLm
      );
      try {
        await this.previewEdits([...accepted, ...repaired], color);
      } catch (retryErr) {
        throw new Error(formatMessage(this.hostText().aiCompileFailed, { error: errorText(retryErr) }));
      }
    }
  }

  private async runRevision(msg: Extract<WebviewMessage, { type: 'runRevision' }>): Promise<void> {
    const skill = msg.skill ? this.skills().find((s) => s.id === msg.skill) : undefined;
    const instruction = msg.instruction + (skill?.id === 'build-warnings' ? this.latexWarnings() : '');
    await this.reviseWithAi(this.hostText().generatingRevision, msg.color, (providerConfig, vscodeLm) =>
      generateRevision({ annotations: msg.annotations, instruction, skill, providerConfig }, vscodeLm)
    );
  }

  private async reviseRound(msg: Extract<WebviewMessage, { type: 'reviseRound' }>): Promise<void> {
    await this.reviseWithAi(this.hostText().revisingFeedback, msg.color, async (providerConfig, vscodeLm) => [
      ...msg.kept,
      ...(await reviseWithFeedback({ items: msg.items, instruction: msg.instruction, providerConfig }, vscodeLm))
    ]);
  }

  private async openTexDiff(edit: ProposedEdit): Promise<void> {
    const proposedContent = applyEdits(currentText(edit.file), [edit]);
    const virtualUri = vscode.Uri.parse(`texel-diff:/${path.basename(edit.file)}?seq=${++this.diffSeq}`);
    this.diffProvider.setContent(virtualUri, proposedContent);
    await vscode.commands.executeCommand(
      'vscode.diff',
      vscode.Uri.file(edit.file),
      virtualUri,
      formatMessage(this.hostText().sourceDiffTitle, {
        file: path.basename(edit.file),
        start: edit.startLine,
        end: edit.endLine
      })
    );
  }

  private async acceptEdits(edits: ProposedEdit[], annotationIds: string[]): Promise<void> {
    this.post({ type: 'status', text: this.hostText().applyingEdits, busy: true });
    const wsEdit = new vscode.WorkspaceEdit();
    const docs: vscode.TextDocument[] = [];
    // Relocate against the live buffer; throws before touching anything if a region moved away.
    for (const [file, fileEdits] of groupByFile(edits)) {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
      const updated = applyEdits(doc.getText(), fileEdits);
      const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
      wsEdit.replace(doc.uri, fullRange, updated);
      docs.push(doc);
    }
    if (!(await vscode.workspace.applyEdit(wsEdit))) {
      throw new Error(this.hostText().editRejected);
    }
    await Promise.all(docs.map((d) => d.save()));
    this.cleanupTempWorkDir();
    this.post({ type: 'clearedRevision', removeAnnotationIds: annotationIds });
    await this.compileAndSend();
  }

  private async handleMessage(msg: WebviewMessage): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.load(this.compileOnStart);
        break;
      case 'compile':
        this.sendSkills();
        await this.compileAndSend();
        break;
      case 'setLanguage':
        await this.setLanguage(msg.locale);
        break;
      case 'jumpToSource':
        await this.jumpToSource(msg.page, msg.x, msg.y);
        break;
      case 'resolveAnnotation':
        await this.resolveAnnotation(msg.box);
        break;
      case 'runRevision':
        await this.runRevision(msg);
        break;
      case 'reviseRound':
        await this.reviseRound(msg);
        break;
      case 'openTexDiff':
        await this.openTexDiff(msg.edit);
        break;
      case 'acceptEdits':
        await this.acceptEdits(msg.edits, msg.annotationIds);
        break;
      case 'rejectRevision':
        this.cleanupTempWorkDir();
        this.post({ type: 'status', text: this.hostText().revisionDiscarded, busy: false });
        break;
    }
  }

  private getHtml(): string {
    const webview = this.panel.webview;
    const asset = (...segments: string[]) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, ...segments));
    const pdfJsUri = asset(...PDFJS_DIR, 'pdf.min.js');
    const pdfWorkerUri = asset(...PDFJS_DIR, 'pdf.worker.min.js');
    const cssUri = asset('media', 'webview.css');
    const jsUri = asset('media', 'webview.js');
    const nonce = randomBytes(16).toString('base64');
    const icon = (d: string) => `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${d}"/></svg>`;
    // Escaped so a string containing "</script>" cannot end the JSON block early.
    const strings = JSON.stringify(WEBVIEW_STRINGS[this.locale]).replace(/</g, '\\u003c');

    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="${this.locale}">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Texel PDF Workspace</title>
  <link rel="stylesheet" href="${cssUri}" />
</head>
<body>
  <div class="app">
    <header class="toolbar">
      <button id="btn-compile" class="primary" type="button" data-i18n-title="compileBtn">
        ${icon('M6 4l13 8-13 8Z')}<span data-i18n="compileBtn"></span>
      </button>
      <div class="toolbar-group tools" data-i18n-title="selectionToolTitle">
        <button id="tool-box" type="button" data-i18n-title="toolBoxTitle">
          ${icon('M8 4H4v4m8-4h1m3 0h4v4m0 4v1m0 3v4h-4m-4 0h-1m-3 0H4v-4m0-4v-1')}<span data-i18n="toolBox"></span>
        </button>
        <button id="tool-text" type="button" data-i18n-title="toolTextTitle">
          ${icon('M5 8V5h14v3m-7-3v14m-3 0h6')}<span data-i18n="toolText"></span>
        </button>
      </div>
      <div class="toolbar-group colors" data-i18n-title="colorGroupTitle">
        <button class="color-dot color-red" data-color="red" type="button" data-i18n-title="colorRed"></button>
        <button class="color-dot color-blue" data-color="blue" type="button" data-i18n-title="colorBlue"></button>
        <button class="color-dot color-green" data-color="green" type="button" data-i18n-title="colorGreen"></button>
        <button class="color-dot color-amber" data-color="amber" type="button" data-i18n-title="colorAmber"></button>
      </div>
      <div class="toolbar-group zoom">
        <button id="zoom-out" type="button" data-i18n-title="zoomOut">${icon('M5 12h14')}</button>
        <span id="zoom-label"></span>
        <button id="zoom-in" type="button" data-i18n-title="zoomIn">${icon('M5 12h14m-7-7v14')}</button>
        <button id="fit-width" type="button" data-i18n-title="fitWidth">${icon('M2 5v14M22 5v14M6 12h12m-9-3-3 3 3 3m6-6 3 3-3 3')}</button>
      </div>
      <button id="toggle-panel" type="button" aria-controls="panel" aria-expanded="false" data-i18n-title="panelTitle">
        ${icon('M10 4q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9Zm9-2v6m-3-3h6')}<span data-i18n="panelTitle"></span><b id="mark-count"></b>
      </button>
    </header>
    <div id="error-slot" role="alert"></div>
    <div id="view-modes" class="toolbar-group" hidden>
      <button id="mode-original" type="button" data-i18n="modeOriginal"></button>
      <button id="mode-diff" type="button" data-i18n="modeDiff"></button>
      <button id="mode-side" type="button" data-i18n="modeSide"></button>
    </div>

    <div class="workspace">
      <div class="pdf-pane">
        <div id="pdf-columns" class="pdf-columns"></div>
      </div>

      <aside id="panel" hidden>
        <div class="panel-heading">
          <span class="sidebar-title" id="panel-title"></span>
          <button id="switch-panel" type="button" hidden></button>
          <button id="close-panel" type="button" data-i18n-title="closePanel">${icon('M6 6l12 12M6 18 18 6')}</button>
        </div>
        <div id="composer">
          <div class="annotations">
            <div class="section-heading">
              <span data-i18n="annotationsTitle"></span>
              <button id="btn-clear-boxes" type="button" data-i18n="clearBtn"></button>
            </div>
            <div id="annotation-list"></div>
          </div>
          <div class="instructions">
            <textarea id="instruction-input" rows="2" data-i18n-placeholder="instructionPlaceholder"></textarea>
            <div id="skill-row" class="skill-row"></div>
            <button id="btn-run-ai" class="primary" type="button" data-i18n="runAiBtn"></button>
          </div>
        </div>
        <div id="review-section" hidden></div>
      </aside>
    </div>
    <footer>
      <span id="status-pill" role="status"></span>
      <span id="page-count"></span>
      <button id="btn-lang" type="button" data-i18n="langToggleLabel" data-i18n-title="langToggleTitle"></button>
    </footer>
  </div>
  <button id="mark-btn" class="primary mark-btn" type="button" style="display:none;" data-i18n="markSelectionBtn"></button>

  <script id="texel-strings" type="application/json">${strings}</script>
  <script nonce="${nonce}" src="${pdfJsUri}"></script>
  <!-- Preload pdf.js worker on the page so VS Code webviews skip failing cross-origin Worker setup. -->
  <script nonce="${nonce}" src="${pdfWorkerUri}"></script>
  <script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
  }
}

async function pickTargetTexPath(uri?: vscode.Uri): Promise<string | undefined> {
  const t = HOST_STRINGS[currentLocale()];
  if (uri && uri.fsPath.endsWith('.tex')) {
    return uri.fsPath;
  }
  const active = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (active && active.endsWith('.tex')) {
    return active;
  }
  const found = await vscode.workspace.findFiles('**/*.tex', '**/node_modules/**', 20);
  if (found.length === 1) {
    return found[0].fsPath;
  }
  if (found.length > 1) {
    const picked = await vscode.window.showQuickPick(
      found.map((f) => ({ label: vscode.workspace.asRelativePath(f), fsPath: f.fsPath })),
      { placeHolder: t.pickTexPlaceholder }
    );
    return picked?.fsPath;
  }
  vscode.window.showErrorMessage(t.noTexFound);
  return undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  const diffProvider = new TexelDiffContentProvider();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider('texel-diff', diffProvider)
  );

  const open = (compileFirst: boolean) => async (uri?: vscode.Uri) => {
    const texPath = await pickTargetTexPath(uri);
    if (texPath) {
      TexelWorkspacePanel.createOrShow(context, diffProvider, texPath, compileFirst);
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('texel.openPreview', open(false)),
    vscode.commands.registerCommand('texel.compileAndPreview', open(true)),
    vscode.commands.registerCommand('texel.setApiKey', async () => {
      const t = HOST_STRINGS[currentLocale()];
      const key = await vscode.window.showInputBox({
        prompt: t.apiKeyPrompt,
        password: true,
        ignoreFocusOut: true
      });
      if (key === undefined) {
        return;
      }
      if (key.trim()) {
        await context.secrets.store(SECRET_KEY, key.trim());
        vscode.window.showInformationMessage(t.apiKeySaved);
      } else {
        await context.secrets.delete(SECRET_KEY);
        vscode.window.showInformationMessage(t.apiKeyRemoved);
      }
    })
  );
}
