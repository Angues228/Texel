// Message shapes live in src/protocol.ts.
/** @typedef {import('../src/protocol').WebviewMessage} WebviewMessage */
/** @typedef {import('../src/protocol').ExtensionMessage} ExtensionMessage */
(function () {
  const vscode = acquireVsCodeApi();
  /** @param {WebviewMessage} msg */
  const send = (msg) => vscode.postMessage(msg);

  const state = {
    locale: document.documentElement.lang === 'zh-CN' ? 'zh-CN' : 'en',
    i18n: JSON.parse(document.getElementById('texel-strings').textContent),
    originalBase64: null,
    diffBase64: null,
    viewMode: 'original', // 'original' | 'diff' | 'side-by-side'
    tool: 'box', // 'box' | 'text'
    scale: null, // null fits each page to its column
    reviewing: false,
    activeColor: 'blue',
    skills: [],
    annotations: [], // { id, box, source, error }
    pendingRevision: null, // { groupColor, edits: [{...edit, decision, comment}], usedDiffFallback }
    pendingSelection: null, // { page, rects, text } awaiting "Mark selection"
    busy: false,
    statusText: '',
    statusIsDefault: true,
    errorText: ''
  };

  const els = {
    btnCompile: document.getElementById('btn-compile'),
    toolBox: document.getElementById('tool-box'),
    toolText: document.getElementById('tool-text'),
    modeOriginal: document.getElementById('mode-original'),
    modeDiff: document.getElementById('mode-diff'),
    modeSideBySide: document.getElementById('mode-side'),
    zoomOut: document.getElementById('zoom-out'),
    zoomIn: document.getElementById('zoom-in'),
    zoomLabel: document.getElementById('zoom-label'),
    fitWidth: document.getElementById('fit-width'),
    viewModes: document.getElementById('view-modes'),
    pageCount: document.getElementById('page-count'),
    pdfPane: document.querySelector('.pdf-pane'),
    panel: document.getElementById('panel'),
    togglePanel: document.getElementById('toggle-panel'),
    switchPanel: document.getElementById('switch-panel'),
    panelTitle: document.getElementById('panel-title'),
    markCount: document.getElementById('mark-count'),
    composer: document.getElementById('composer'),
    btnLang: document.getElementById('btn-lang'),
    statusPill: document.getElementById('status-pill'),
    pdfColumns: document.getElementById('pdf-columns'),
    annotationList: document.getElementById('annotation-list'),
    reviewSection: document.getElementById('review-section'),
    instructionInput: document.getElementById('instruction-input'),
    skillRow: document.getElementById('skill-row'),
    btnRunAi: document.getElementById('btn-run-ai'),
    btnClearBoxes: document.getElementById('btn-clear-boxes'),
    errorSlot: document.getElementById('error-slot'),
    markBtn: document.getElementById('mark-btn')
  };

  function t(key, params) {
    const raw = state.i18n[key] || '';
    if (!params) {
      return raw;
    }
    return raw.replace(/\{(\w+)\}/g, (_, k) => (k in params ? String(params[k]) : `{${k}}`));
  }

  function afterLabelText() {
    return state.pendingRevision?.usedDiffFallback ? t('colUpdatedPdf') : t('modeDiff');
  }

  function columnLabelText(kind) {
    if (kind === 'before') return t('colBefore');
    return t('colAfter', { label: afterLabelText() });
  }

  // Static labels name their string key in data-i18n, data-i18n-title, or data-i18n-placeholder.
  function applyLocale() {
    document.documentElement.lang = state.locale;
    document.querySelectorAll('[data-i18n]').forEach((el) => (el.textContent = t(el.dataset.i18n)));
    document.querySelectorAll('[data-i18n-title]').forEach((el) => (el.title = t(el.dataset.i18nTitle)));
    document
      .querySelectorAll('[data-i18n-placeholder]')
      .forEach((el) => (el.placeholder = t(el.dataset.i18nPlaceholder)));
    if (state.statusIsDefault) {
      state.statusText = t('statusReady');
    }
    if (!state.originalBase64) {
      const empty = els.pdfColumns.querySelector('.empty-hint');
      if (empty) empty.innerHTML = t('emptyPdfHint');
    }
    els.pdfColumns.querySelectorAll('.column-label[data-col-kind]').forEach((lbl) => {
      lbl.textContent = columnLabelText(lbl.dataset.colKind);
    });
    renderToolbar();
    renderSkills();
    renderSidebar();
  }

  function base64ToUint8Array(base64) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  const fileName = (p) => p.split(/[\\/]/).pop();
  const lines = ({ startLine, endLine }) => startLine === endLine ? startLine : `${startLine}-${endLine}`;
  const newId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  function setStatus(text, busy) {
    state.statusText = text;
    state.statusIsDefault = false;
    if (typeof busy === 'boolean') {
      state.busy = busy;
    }
    renderToolbar();
  }

  function renderToolbar() {
    els.modeOriginal.classList.toggle('active', state.viewMode === 'original');
    els.modeDiff.classList.toggle('active', state.viewMode === 'diff');
    els.modeSideBySide.classList.toggle('active', state.viewMode === 'side-by-side');
    els.toolBox.classList.toggle('active', state.tool === 'box');
    els.toolText.classList.toggle('active', state.tool === 'text');

    els.viewModes.hidden = !state.pendingRevision;
    els.modeDiff.textContent = afterLabelText();
    els.toolBox.disabled = els.toolText.disabled = state.viewMode === 'diff';
    els.fitWidth.classList.toggle('active', state.scale === null);
    els.statusPill.classList.toggle('busy', state.busy);
    els.statusPill.title = state.statusText;
    els.statusPill.textContent = state.statusText;
    els.btnCompile.disabled = state.busy;
    els.btnRunAi.disabled = state.busy;
    els.skillRow.querySelectorAll('button').forEach((b) => (b.disabled = state.busy));
    els.reviewSection.querySelectorAll('[data-busy-lock]').forEach((b) => (b.disabled = state.busy || b.dataset.empty === '1'));

    document.querySelectorAll('.color-dot').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.color === state.activeColor);
    });
    document.querySelectorAll('.tools button, .color-dot, #view-modes button, #fit-width').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.classList.contains('active'));
    });
    document.querySelectorAll('.overlay').forEach((o) => o.classList.toggle('passthrough', state.tool === 'text'));
  }

  function renderSkills() {
    els.skillRow.innerHTML = '';
    state.skills.forEach((skill) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.disabled = state.busy;
      btn.textContent = skill.label;
      btn.title = t('skillTooltip', { label: skill.label });
      btn.addEventListener('click', () => triggerAiRevision(skill.id));
      els.skillRow.appendChild(btn);
    });
  }

  function renderError() {
    els.statusPill.hidden = Boolean(state.errorText);
    els.errorSlot.innerHTML = state.errorText
      ? `<div class="error-banner">${escapeHtml(state.errorText)}</div>`
      : '';
  }

  const pdfCache = new Map();
  let renderSeq = 0;

  function loadPdfDocument(base64) {
    for (const [key, docPromise] of pdfCache) {
      if (key !== state.originalBase64 && key !== state.diffBase64) {
        pdfCache.delete(key);
        docPromise.then((doc) => doc.destroy()).catch(() => {});
      }
    }
    let cached = pdfCache.get(base64);
    if (!cached) {
      cached = window.pdfjsLib.getDocument({ data: base64ToUint8Array(base64) }).promise;
      pdfCache.set(base64, cached);
    }
    return cached;
  }

  function placeRect(el, r, scale) {
    el.style.left = `${r.x * scale}px`;
    el.style.top = `${r.y * scale}px`;
    el.style.width = `${r.width * scale}px`;
    el.style.height = `${r.height * scale}px`;
  }

  function renderPageBoxes(overlay, pageNum) {
    const scale = Number(overlay.parentElement.dataset.scale);
    overlay.querySelectorAll('.box-rect').forEach((n) => n.remove());
    state.annotations.forEach((ann, index) => {
      if (ann.box.page !== pageNum) {
        return;
      }
      const isText = Boolean(ann.box.rects && ann.box.rects.length);
      const rects = isText ? ann.box.rects : [ann.box];
      rects.forEach((r, i) => {
        const el = document.createElement('div');
        el.className = `box-rect color-${ann.box.color}${isText ? ' text-mark' : ''}`;
        placeRect(el, r, scale);
        if (i === 0) {
          const badge = document.createElement('span');
          badge.className = 'box-badge';
          badge.style.left = `${4 - r.x * scale}px`;
          badge.textContent = String(index + 1);
          if (ann.source) el.title = `${fileName(ann.source.file)}:${lines(ann.source)}`;
          el.appendChild(badge);
        }
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          send({
            type: 'jumpToSource',
            page: ann.box.page,
            x: r.x + r.width * 0.5,
            y: r.y + r.height * 0.5
          });
        });
        overlay.appendChild(el);
      });
    });
  }

  function addAnnotation(box) {
    state.annotations.push({ id: box.id, box, source: null, error: null });
    state.reviewing = false;
    setPanelOpen(true);
    refreshAllOverlays();
    renderSidebar();
    els.annotationList.lastElementChild.scrollIntoView({ block: 'nearest' });
    els.pdfColumns.querySelector(`.overlay[data-page="${box.page}"] .box-rect:last-child`)?.scrollIntoView({ block: 'nearest' });
    send({ type: 'resolveAnnotation', box });
  }

  function attachPageHandlers(wrapper, overlay, pageNum, scale) {
    wrapper.addEventListener('dblclick', (ev) => {
      if (ev.target instanceof Element && ev.target.closest('.box-rect')) {
        return;
      }
      const rect = wrapper.getBoundingClientRect();
      send({
        type: 'jumpToSource',
        page: pageNum,
        x: (ev.clientX - rect.left) / scale,
        y: (ev.clientY - rect.top) / scale
      });
    });

    let dragStart = null;
    let draftEl = null;

    overlay.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0 || ev.target !== overlay || state.tool !== 'box') {
        return;
      }
      const rect = overlay.getBoundingClientRect();
      dragStart = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
      window.addEventListener('mouseup', finishDrag, { once: true });
    });

    overlay.addEventListener('mousemove', (ev) => {
      if (!dragStart) {
        return;
      }
      const rect = overlay.getBoundingClientRect();
      const curX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      const curY = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
      if (!draftEl) {
        if (Math.abs(curX - dragStart.x) < 4 && Math.abs(curY - dragStart.y) < 4) {
          return;
        }
        // Defer creating the preview box and disable pointer events so clicks/dblclicks stay on overlay.
        draftEl = document.createElement('div');
        draftEl.className = `box-rect color-${state.activeColor}`;
        draftEl.style.pointerEvents = 'none';
        overlay.appendChild(draftEl);
      }
      draftEl.style.left = `${Math.min(dragStart.x, curX)}px`;
      draftEl.style.top = `${Math.min(dragStart.y, curY)}px`;
      draftEl.style.width = `${Math.abs(curX - dragStart.x)}px`;
      draftEl.style.height = `${Math.abs(curY - dragStart.y)}px`;
    });

    function finishDrag() {
      if (!dragStart) {
        return;
      }
      dragStart = null;
      if (!draftEl) {
        return;
      }
      const left = parseFloat(draftEl.style.left);
      const top = parseFloat(draftEl.style.top);
      const width = parseFloat(draftEl.style.width) || 0;
      const height = parseFloat(draftEl.style.height) || 0;
      draftEl.remove();
      draftEl = null;
      if (width < 8 || height < 8) {
        return;
      }
      addAnnotation({
        id: newId(),
        page: pageNum,
        x: left / scale,
        y: top / scale,
        width: width / scale,
        height: height / scale,
        color: state.activeColor,
        note: ''
      });
    }
  }

  // Text tool: after a selection inside one page's text layer, offer "+ Mark selection".
  document.addEventListener('mouseup', (ev) => {
    if (state.tool !== 'text' || ev.target === els.markBtn) {
      return;
    }
    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel ? sel.toString().replace(/\s+/g, ' ').trim() : '';
      const anchor = sel && sel.anchorNode;
      const anchorEl = anchor instanceof Element ? anchor : anchor && anchor.parentElement;
      const wrapper = anchorEl ? anchorEl.closest('.page-wrapper[data-interactive="1"]') : null;
      if (!text || text.length < 2 || !wrapper || !sel || sel.rangeCount === 0) {
        state.pendingSelection = null;
        els.markBtn.style.display = 'none';
        return;
      }
      const base = wrapper.getBoundingClientRect();
      const scale = Number(wrapper.dataset.scale);
      const rects = [...sel.getRangeAt(0).getClientRects()]
        .filter((r) => r.width > 1 && r.height > 1 && r.top >= base.top - 1 && r.bottom <= base.bottom + 1)
        .map((r) => ({
          x: (r.left - base.left) / scale,
          y: (r.top - base.top) / scale,
          width: r.width / scale,
          height: r.height / scale
        }));
      if (rects.length === 0) {
        return;
      }
      state.pendingSelection = { page: Number(wrapper.dataset.page), rects: mergeLineRects(rects), text };
      const last = sel.getRangeAt(0).getBoundingClientRect();
      els.markBtn.style.left = `${Math.max(8, Math.min(window.innerWidth - 150, last.right + 6))}px`;
      els.markBtn.style.top = `${Math.min(window.innerHeight - 36, Math.max(8, last.bottom + 6))}px`;
      els.markBtn.style.display = 'block';
    }, 0);
  });

  // The text layer yields one rect per span; join those on the same printed line.
  function mergeLineRects(rects) {
    const lines = [];
    rects
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .forEach((r) => {
        const line = lines.find((l) => Math.abs(l.y + l.height / 2 - (r.y + r.height / 2)) < Math.min(l.height, r.height) / 2);
        if (!line) {
          lines.push({ ...r });
          return;
        }
        const right = Math.max(line.x + line.width, r.x + r.width);
        const bottom = Math.max(line.y + line.height, r.y + r.height);
        line.x = Math.min(line.x, r.x);
        line.y = Math.min(line.y, r.y);
        line.width = right - line.x;
        line.height = bottom - line.y;
      });
    return lines;
  }

  els.markBtn.addEventListener('click', () => {
    const pending = state.pendingSelection;
    els.markBtn.style.display = 'none';
    state.pendingSelection = null;
    if (!pending) {
      return;
    }
    const xs = pending.rects.map((r) => r.x);
    const ys = pending.rects.map((r) => r.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    addAnnotation({
      id: newId(),
      page: pending.page,
      x,
      y,
      width: Math.max(...pending.rects.map((r) => r.x + r.width)) - x,
      height: Math.max(...pending.rects.map((r) => r.y + r.height)) - y,
      rects: pending.rects,
      text: pending.text,
      color: state.activeColor,
      note: ''
    });
    window.getSelection().removeAllRanges();
  });

  async function renderPdfColumn(base64, colKind, interactive, width, seq) {
    const col = document.createElement('div');
    col.className = 'pdf-column';
    if (colKind) {
      const lbl = document.createElement('div');
      lbl.className = 'column-label';
      lbl.dataset.colKind = colKind;
      lbl.textContent = columnLabelText(colKind);
      col.appendChild(lbl);
    }

    const pdf = await loadPdfDocument(base64);
    col.dataset.total = String(pdf.numPages);
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      if (seq !== renderSeq) {
        return;
      }
      const page = await pdf.getPage(pageNum);
      const natural = page.getViewport({ scale: 1 });
      const scale = state.scale ?? Math.min(2.5, width / natural.width);

      const wrapper = document.createElement('div');
      wrapper.className = 'page-wrapper';
      wrapper.dataset.page = String(pageNum);
      wrapper.dataset.interactive = interactive ? '1' : '0';
      wrapper.dataset.scale = String(scale);
      wrapper.style.width = `${natural.width * scale}px`;
      wrapper.style.height = `${natural.height * scale}px`;
      pages.set(wrapper, page);
      col.appendChild(wrapper);
    }
    return col;
  }

  // Reserve page sizes for scrolling, but rasterize only near the viewport during resizing.
  const pages = new WeakMap();
  const visiblePages = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !target.isConnected) continue;
      visiblePages.unobserve(target);
      paintPage(target).catch((err) => {
        if (target.isConnected) showRenderError(err);
      });
    }
  }, { root: els.pdfPane, rootMargin: '600px' });

  async function paintPage(wrapper) {
    const page = pages.get(wrapper);
    const scale = Number(wrapper.dataset.scale);
    const viewport = page.getViewport({ scale });
    const dpr = window.devicePixelRatio || 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    await page.render({ canvasContext: ctx, viewport }).promise;
    if (!wrapper.isConnected) return;
    wrapper.appendChild(canvas);
    if (wrapper.dataset.interactive !== '1') return;

    const textLayer = document.createElement('div');
    textLayer.className = 'textLayer';
    textLayer.style.setProperty('--scale-factor', String(scale));
    const overlay = document.createElement('div');
    overlay.className = `overlay${state.tool === 'text' ? ' passthrough' : ''}`;
    overlay.dataset.page = wrapper.dataset.page;
    wrapper.append(textLayer, overlay);
    renderPageBoxes(overlay, page.pageNumber);
    attachPageHandlers(wrapper, overlay, page.pageNumber, scale);

    const textContentSource = await page.getTextContent();
    if (wrapper.isConnected) {
      await window.pdfjsLib.renderTextLayer({ textContentSource, container: textLayer, viewport }).promise;
    }
  }

  function showRenderError(err) {
    state.errorText = t('renderError', { error: err.message || String(err) });
    renderError();
  }

  function currentPage() {
    const pane = els.pdfPane;
    const middle = pane.scrollTop + pane.clientHeight / 2;
    const column = els.pdfColumns.firstElementChild;
    if (!column) return;
    for (const page of column.children) {
      if (page.dataset.page && page.offsetTop + page.offsetHeight >= middle) return page;
    }
    return column.querySelector('.page-wrapper:last-child');
  }

  function updatePageInfo() {
    const page = currentPage();
    if (!page) return;
    els.pageCount.textContent = `${page.dataset.page} / ${page.parentElement.dataset.total}`;
    const scale = Number(page.dataset.scale);
    els.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    els.zoomOut.disabled = scale <= 0.1;
    els.zoomIn.disabled = scale >= 2.5;
  }

  async function renderPdfPane() {
    const seq = ++renderSeq;
    els.markBtn.style.display = 'none';
    if (!state.originalBase64) {
      els.pdfColumns.innerHTML = `<div class="empty-hint">${t('emptyPdfHint')}</div>`;
      return;
    }

    try {
      const pane = els.pdfPane;
      const side = state.viewMode === 'side-by-side';
      const gap = parseFloat(getComputedStyle(els.pdfColumns).columnGap);
      const available = pane.clientWidth - 2 * parseFloat(getComputedStyle(pane).paddingLeft);
      if (available <= gap) return;
      const width = Math.floor(side ? (available - gap) / 2 : available);
      const columns = [];
      if (state.viewMode !== 'diff') {
        columns.push(renderPdfColumn(state.originalBase64, side ? 'before' : null, true, width, seq));
      }
      if (state.viewMode !== 'original') {
        columns.push(renderPdfColumn(state.diffBase64, side ? 'after' : null, false, width, seq));
      }
      const rendered = await Promise.all(columns);
      if (seq !== renderSeq) return;

      // Keep the same part of the page in view across zoom, layout and review changes.
      const old = currentPage();
      const offset = old && (pane.scrollTop - old.offsetTop) / old.offsetHeight;
      visiblePages.disconnect();
      els.pdfColumns.replaceChildren(...rendered);
      const next = old && rendered[0].querySelector(`[data-page="${old.dataset.page}"]`);
      if (next) pane.scrollTop = next.offsetTop + offset * next.offsetHeight;
      els.pdfColumns.querySelectorAll('.page-wrapper').forEach((wrapper) => visiblePages.observe(wrapper));
      updatePageInfo();
    } catch (err) {
      if (seq === renderSeq) showRenderError(err);
    }
  }

  function renderAnnotations() {
    els.markCount.textContent = state.annotations.length || '';
    els.btnClearBoxes.hidden = !state.annotations.length;
    if (state.annotations.length === 0) {
      els.annotationList.innerHTML = `<div class="empty-hint">${t('emptyAnnotationsHint')}</div>`;
      return;
    }
    els.annotationList.innerHTML = '';
    state.annotations.forEach((ann, index) => {
      const card = document.createElement('div');
      card.className = 'card';
      const locLabel = ann.source
        ? `${fileName(ann.source.file)}:${lines(ann.source)}`
        : ann.error
        ? t('synctexFailed')
        : t('synctexMapping');

      const header = document.createElement('div');
      header.className = 'card-header';
      header.innerHTML = `
        <span class="tag">
          <span class="tag-swatch color-${ann.box.color}"></span>
          #${index + 1} · p.${ann.box.page} · ${escapeHtml(locLabel)}
        </span>
        <button type="button">${escapeHtml(t('removeBtn'))}</button>
      `;
      header.querySelector('button').addEventListener('click', () => {
        state.annotations = state.annotations.filter((a) => a.id !== ann.id);
        refreshAllOverlays();
        renderSidebar();
      });
      card.appendChild(header);

      if (ann.box.text) {
        const quote = document.createElement('div');
        quote.className = 'quote';
        quote.textContent = `“${ann.box.text}”`;
        card.appendChild(quote);
      }

      if (ann.error) {
        const errDiv = document.createElement('div');
        errDiv.className = 'error-banner';
        errDiv.textContent = ann.error;
        card.appendChild(errDiv);
      } else if (ann.source) {
        const pre = document.createElement('pre');
        pre.className = 'snippet-preview';
        pre.textContent = ann.source.snippet;
        card.appendChild(pre);

        const noteInput = document.createElement('input');
        noteInput.type = 'text';
        noteInput.placeholder = t('notePlaceholder');
        noteInput.value = ann.box.note || '';
        noteInput.addEventListener('input', (e) => {
          ann.box.note = e.target.value;
        });
        card.appendChild(noteInput);
      }
      els.annotationList.appendChild(card);
    });
  }

  function renderReview() {
    const rev = state.pendingRevision;
    const title = rev && t('proposedEditsTitle', { count: rev.edits.length });
    els.panelTitle.textContent = state.reviewing ? title : t('aiSectionTitle');
    els.switchPanel.hidden = !rev;
    els.switchPanel.textContent = state.reviewing ? t('panelTitle') : title;
    els.composer.hidden = state.reviewing;
    els.reviewSection.hidden = !state.reviewing;
    const scrollTop = els.reviewSection.querySelector('.edits')?.scrollTop || 0;
    els.reviewSection.replaceChildren();
    if (!state.reviewing) return;
    const list = document.createElement('div');
    list.className = 'edits';
    els.reviewSection.appendChild(list);

    rev.edits.forEach((edit) => {
      const card = document.createElement('div');
      card.className = `card decision-${edit.decision || 'pending'}`;
      card.innerHTML = `
        <div class="card-header">
          <b>${escapeHtml(fileName(edit.file))} L${lines(edit)}</b>
          <button type="button" data-act="texdiff">${escapeHtml(t('viewTexDiffBtn'))}</button>
        </div>
        <div class="explanation">${escapeHtml(edit.explanation)}</div>
        <pre class="snippet-preview">${escapeHtml(edit.proposedSnippet)}</pre>
        <div class="action-row decision-row">
          <button type="button" data-act="accept" class="${edit.decision === 'accept' ? 'active' : ''}">${escapeHtml(t('acceptBtn'))}</button>
          <button type="button" data-act="reject" class="${edit.decision === 'reject' ? 'active' : ''}">${escapeHtml(t('rejectBtn'))}</button>
        </div>
        <input type="text" data-act="comment" placeholder="${escapeHtml(t('feedbackPlaceholder'))}" value="${escapeHtml(edit.comment || '')}" />
      `;
      card.querySelector('[data-act="texdiff"]').addEventListener('click', () => {
        send({ type: 'openTexDiff', edit: stripUi(edit) });
      });
      ['accept', 'reject'].forEach((d) =>
        card.querySelector(`[data-act="${d}"]`).addEventListener('click', () => {
          edit.decision = edit.decision === d ? undefined : d;
          renderReview();
        })
      );
      card.querySelector('[data-act="comment"]').addEventListener('input', (e) => {
        edit.comment = e.target.value;
        updateReviewButtons();
      });
      list.appendChild(card);
    });

    const actions = document.createElement('div');
    actions.className = 'review-actions';
    actions.innerHTML = `
      <div class="action-row">
        <button type="button" data-act="accept-all">${escapeHtml(t('acceptAllBtn'))}</button>
        <button type="button" data-act="apply" class="primary" data-busy-lock style="flex:1"></button>
      </div>
      <div class="action-row">
        <button type="button" data-act="revise" data-busy-lock style="flex:1"></button>
        <button type="button" data-act="discard" class="danger">${escapeHtml(t('discardBtn'))}</button>
      </div>
    `;
    els.reviewSection.appendChild(actions);

    actions.querySelector('[data-act="accept-all"]').addEventListener('click', () => {
      rev.edits.forEach((e) => (e.decision = 'accept'));
      renderReview();
    });
    actions.querySelector('[data-act="apply"]').addEventListener('click', () => {
      const accepted = rev.edits.filter((e) => e.decision === 'accept').map(stripUi);
      if (accepted.length === 0) return;
      send({
        type: 'acceptEdits',
        edits: accepted,
        annotationIds: state.annotations.filter((a) => a.box.color === rev.groupColor).map((a) => a.id)
      });
    });
    actions.querySelector('[data-act="revise"]').addEventListener('click', () => {
      const items = feedbackItems();
      if (items.length === 0) return;
      send({
        type: 'reviseRound',
        kept: rev.edits.filter((e) => e.decision === 'accept').map(stripUi),
        items,
        instruction: els.instructionInput.value.trim(),
        color: rev.groupColor
      });
    });
    actions.querySelector('[data-act="discard"]').addEventListener('click', () => {
      clearRevision();
      send({ type: 'rejectRevision' });
    });
    updateReviewButtons();
    list.scrollTop = scrollTop;
  }

  // Edits the author commented on and did not accept go back to the AI.
  function feedbackItems() {
    return state.pendingRevision.edits
      .filter((e) => e.decision !== 'accept' && (e.comment || '').trim())
      .map((e) => ({ edit: stripUi(e), comment: e.comment.trim() }));
  }

  function updateReviewButtons() {
    const rev = state.pendingRevision;
    if (!rev) return;
    const accepted = rev.edits.filter((e) => e.decision === 'accept').length;
    const feedback = feedbackItems().length;
    const apply = els.reviewSection.querySelector('[data-act="apply"]');
    const revise = els.reviewSection.querySelector('[data-act="revise"]');
    apply.textContent = t('applyAcceptedBtn', { count: accepted });
    apply.dataset.empty = accepted ? '0' : '1';
    revise.textContent = t('reviseFeedbackBtn', { count: feedback });
    revise.dataset.empty = feedback ? '0' : '1';
    renderToolbar();
  }

  function stripUi(edit) {
    const { comment, ...rest } = edit;
    return rest;
  }

  function clearRevision() {
    state.pendingRevision = null;
    state.reviewing = false;
    state.diffBase64 = null;
    state.viewMode = 'original';
    renderToolbar();
    renderSidebar();
    renderPdfPane();
  }

  function renderSidebar() {
    renderAnnotations();
    renderReview();
  }

  function refreshAllOverlays() {
    document.querySelectorAll('.overlay').forEach((overlay) => {
      renderPageBoxes(overlay, parseInt(overlay.dataset.page || '1', 10));
    });
  }

  function triggerAiRevision(skill) {
    state.errorText = '';
    renderError();

    // Marks of the active color group, or every resolved mark if that group is empty.
    const resolved = state.annotations.filter((a) => Boolean(a.source));
    const colorMatched = resolved.filter((a) => a.box.color === state.activeColor);
    const selected = colorMatched.length > 0 ? colorMatched : resolved;

    if (selected.length === 0) {
      state.errorText = t('needRegionError');
      renderError();
      return;
    }

    const instruction = els.instructionInput.value.trim();
    if (!skill && !instruction) {
      state.errorText = t('needInstructionError');
      renderError();
      return;
    }

    send({
      type: 'runRevision',
      annotations: selected.map((a) => ({ box: a.box, source: a.source })),
      instruction,
      skill,
      color: selected[0].box.color
    });
  }

  // Wire toolbar controls
  function setPanelOpen(open) {
    els.panel.hidden = !open;
    els.togglePanel.setAttribute('aria-expanded', String(open));
  }

  els.togglePanel.addEventListener('click', () => setPanelOpen(els.panel.hidden));
  document.getElementById('close-panel').addEventListener('click', () => {
    setPanelOpen(false);
    els.togglePanel.focus();
  });
  els.switchPanel.addEventListener('click', () => {
    state.reviewing = !state.reviewing;
    renderReview();
  });

  els.btnCompile.addEventListener('click', () => {
    state.errorText = '';
    renderError();
    send({ type: 'compile' });
  });

  [
    [els.toolBox, 'box'],
    [els.toolText, 'text']
  ].forEach(([btn, tool]) =>
    btn.addEventListener('click', () => {
      state.tool = tool;
      els.markBtn.style.display = 'none';
      renderToolbar();
    })
  );

  [
    [els.modeOriginal, 'original'],
    [els.modeDiff, 'diff'],
    [els.modeSideBySide, 'side-by-side']
  ].forEach(([btn, mode]) =>
    btn.addEventListener('click', () => {
      if (mode !== 'original' && !state.diffBase64) return;
      if (mode === state.viewMode) return;
      if (mode === 'side-by-side' || state.viewMode === 'side-by-side') state.scale = null;
      state.viewMode = mode;
      renderToolbar();
      renderPdfPane();
    })
  );

  function zoomBy(delta) {
    const page = currentPage();
    if (!page) return;
    const scale = state.scale ?? Number(page.dataset.scale);
    state.scale = Math.min(2.5, Math.max(0.1, +(scale + delta).toFixed(2)));
    renderToolbar();
    renderPdfPane();
  }

  els.zoomOut.addEventListener('click', () => zoomBy(-0.15));
  els.zoomIn.addEventListener('click', () => zoomBy(0.15));
  els.fitWidth.addEventListener('click', () => {
    state.scale = null;
    renderToolbar();
    renderPdfPane();
  });

  els.pdfPane.addEventListener('scroll', updatePageInfo);
  let lastWidth;
  let resizeTimer;
  new ResizeObserver(([{ contentRect }]) => {
    updatePageInfo();
    if (lastWidth === contentRect.width) return;
    lastWidth = contentRect.width;
    clearTimeout(resizeTimer);
    if (state.originalBase64 && state.scale === null) resizeTimer = setTimeout(renderPdfPane, 100);
  }).observe(els.pdfPane);

  document.querySelectorAll('.color-dot').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeColor = btn.dataset.color;
      renderToolbar();
    });
  });

  els.btnLang.addEventListener('click', () => {
    send({ type: 'setLanguage', locale: state.locale === 'zh-CN' ? 'en' : 'zh-CN' });
  });

  els.btnRunAi.addEventListener('click', () => triggerAiRevision());

  els.btnClearBoxes.addEventListener('click', () => {
    state.annotations = [];
    refreshAllOverlays();
    renderSidebar();
  });

  window.addEventListener('message', (event) => {
    /** @type {ExtensionMessage} */
    const msg = event.data;
    switch (msg.type) {
      case 'locale':
        state.locale = msg.locale;
        state.i18n = msg.strings;
        applyLocale();
        break;
      case 'skills':
        state.skills = msg.skills || [];
        renderSkills();
        renderToolbar();
        break;
      case 'pdfData':
        // A pending revision keeps its diff; only clearRevision() drops it.
        state.originalBase64 = msg.originalBase64;
        renderPdfPane();
        break;
      case 'annotationResolved': {
        const item = state.annotations.find((a) => a.id === msg.boxId);
        if (item) {
          item.source = { file: msg.file, startLine: msg.startLine, endLine: msg.endLine, snippet: msg.snippet };
          item.error = null;
          refreshAllOverlays();
          renderSidebar();
        }
        break;
      }
      case 'annotationError': {
        const item = state.annotations.find((a) => a.id === msg.boxId);
        if (item) {
          item.error = msg.error;
          renderSidebar();
        }
        break;
      }
      case 'revisionReady':
        state.pendingRevision = {
          groupColor: msg.groupColor,
          edits: msg.edits.map((e) => ({ ...e, comment: '' })),
          usedDiffFallback: Boolean(msg.usedDiffFallback)
        };
        state.diffBase64 = msg.diffBase64;
        state.reviewing = true;
        setPanelOpen(true);
        state.scale = null;
        state.viewMode = els.pdfPane.clientWidth < 820 ? 'diff' : 'side-by-side';
        renderToolbar();
        renderSidebar();
        renderPdfPane();
        break;
      case 'clearedRevision':
        if (Array.isArray(msg.removeAnnotationIds)) {
          const drop = new Set(msg.removeAnnotationIds);
          state.annotations = state.annotations.filter((a) => !drop.has(a.id));
        }
        clearRevision();
        break;
      case 'status':
        setStatus(msg.text, msg.busy);
        break;
      case 'error':
        state.errorText = msg.text;
        state.busy = false;
        renderToolbar();
        renderError();
        break;
    }
  });

  applyLocale();
  renderPdfPane();
  send({ type: 'ready' });
})();
