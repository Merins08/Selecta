'use strict';

(() => {
  const api = window.selectaApi;
  const $ = (id) => document.getElementById(id);

  if (!api) {
    document.body.textContent = 'Errore: il collegamento con il processo principale non è disponibile.';
    return;
  }

  const MAX_ROWS = 300;

  const MESSAGES = {
    PROJECT_MISMATCH: 'Il file di selezione appartiene a un altro progetto.',
    MANIFEST_NOT_FOUND: 'In questa cartella non c\'è un progetto Selecta (manca .provini/manifest.json).',
    MANIFEST_CORRUPT: 'Il manifest del progetto è danneggiato.',
    MANIFEST_INVALID: 'Il manifest del progetto non è valido.',
    MANIFEST_VERSION_UNSUPPORTED: 'La versione del manifest non è supportata.',
    SELECTION_TOO_LARGE: 'Il file di selezione supera 5 MB.',
    SELECTION_INVALID_JSON: 'Il file di selezione non è un JSON valido.',
    SELECTION_INVALID: 'Il file di selezione non ha il formato atteso.',
    SELECTION_VERSION_UNSUPPORTED: 'La versione del file di selezione non è supportata.',
    SELECTION_UNREADABLE: 'Impossibile leggere il file di selezione.',
    INVALID_SELECTION_FILE: 'Il file di selezione deve avere estensione .json.',
    SOURCE_UNREADABLE: 'Una cartella sorgente non è leggibile (scheda scollegata?).',
    FOLDER_UNREADABLE: 'La cartella non è più disponibile.',
    NOTHING_TO_COPY: 'Nessun file da copiare: controlla le cartelle sorgente.',
    DESTINATION_INSIDE_SOURCE: 'La destinazione non può trovarsi dentro una cartella sorgente.',
    OUTPUT_NOT_WRITABLE: 'La cartella di destinazione non è scrivibile.',
    EXPORT_ALREADY_RUNNING: 'Una copia è già in corso.',
    JOB_ALREADY_RUNNING: 'Una generazione è già in corso.',
    NO_SHOTS_FOUND: 'Nessuno scatto trovato nelle cartelle selezionate.',
    INVALID_GRANT: 'Autorizzazione non valida: riseleziona la cartella o il file.',
    INVALID_GRANT_KIND: 'Tipo di elemento non adatto a questa casella.',
    INVALID_LOGO: 'Il logo del progetto deve essere un PNG valido.',
    LOGO_INVALID: 'Il file non è un\'immagine valida (PNG, JPG o WebP).',
    LOGO_TOO_LARGE: 'Il logo supera 10 MB.',
    SETTINGS_WRITE_FAILED: 'Impossibile salvare le impostazioni su questo computer.',
    INVALID_SETTINGS: 'Valori delle impostazioni non validi.',
    OPEN_FAILED: 'Impossibile aprire la cartella.',
    GALLERY_BUILD_FAILED: 'Le foto sono pronte ma non è stato possibile creare index.html.',
    INVALID_PAYLOAD: 'Richiesta non valida.',
    LICENSE_REQUIRED: 'Per creare nuove gallerie è necessaria una licenza attiva.',
    LICENSE_EXPIRED: 'La licenza è scaduta da oltre 7 giorni. Inserisci un codice di rinnovo.',
    INVALID_LICENSE_CODE: 'Il codice di licenza non è valido o la firma non è corretta.',
    CODE_ALREADY_REDEEMED: 'Questo codice è già stato utilizzato su questo computer.',
    CLOCK_ROLLBACK_DETECTED: 'La data del computer risulta precedente all’ultimo controllo della licenza.',
    LICENSE_KEY_NOT_CONFIGURED: 'La chiave pubblica di licenza non è configurata in questa versione di Selecta.'
  };

  const WARNING_LABELS = {
    HEIC_UNSUPPORTED: 'File HEIC/HEIF non supportati (ignorati)',
    MAX_DEPTH_REACHED: 'Cartelle troppo profonde (non scansionate)',
    DIR_UNREADABLE: 'Cartelle non leggibili',
    SYMLINK_SKIPPED: 'Collegamenti simbolici ignorati'
  };

  const ERROR_LABELS = {
    PREVIEW_UNAVAILABLE: 'RAW senza preview incorporata',
    SOURCE_FILE_UNREADABLE: 'file non leggibile',
    IMAGE_PROCESS_FAILED: 'immagine non elaborabile',
    PROCESS_FAILED: 'errore di elaborazione'
  };

  /* ---------- Stato ---------- */

  function newCreateState() {
    return {
      sources: [],
      scan: null,
      scanToken: 0,
      scanning: false,
      scanError: '',
      title: '',
      softLimit: 0,
      watermarkEnabled: true,
      opacity: 0.35,
      projectLogo: null,
      configTouched: false,
      output: null,
      running: false,
      jobId: null
    };
  }

  function newImportState() {
    return {
      project: null,
      projectInfo: null,
      projectToken: 0,
      selection: null,
      sources: [],
      rec: null,
      busy: false,
      error: '',
      mode: 'by-type',
      modeTouched: false,
      destination: null,
      report: null
    };
  }

  const state = {
    settings: null,
    recent: [],
    logoPreview: null,
    licenseStatus: null,
    licenseReminderDismissed: false,
    create: newCreateState(),
    imp: newImportState()
  };
  const flows = { create: { step: 1, max: 1 }, imp: { step: 1, max: 1 } };

  /* ---------- Utilità ---------- */

  function h(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function clear(el) {
    el.replaceChildren();
  }

  let toastTimer = null;
  function toast(message, tone) {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast${tone ? ` toast-${tone}` : ''}`;
    el.hidden = false;
    if (toastTimer !== null) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.hidden = true;
    }, 5000);
  }

  function codeOf(err) {
    const match = /([A-Z][A-Z0-9_]{2,})\s*$/.exec(err && err.message ? err.message : '');
    return match ? match[1] : 'INTERNAL_ERROR';
  }

  function messageFor(err) {
    const code = codeOf(err);
    return MESSAGES[code] || `Errore: ${code}`;
  }

  function plural(n, one, many) {
    return n === 1 ? one : many;
  }

  function formatDuration(ms) {
    if (ms === null || ms === undefined) return '—';
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  function makeStat(value, name) {
    const box = h('div', 'stat');
    box.append(h('span', 'value', String(value)), h('span', 'name', name));
    return box;
  }

  function errorSummary(errors) {
    const counts = new Map();
    for (const e of errors) counts.set(e.code, (counts.get(e.code) || 0) + 1);
    return [...counts.entries()]
      .map(([code, n]) => `${ERROR_LABELS[code] || code} ×${n}`)
      .join(', ');
  }

  /** Rende un elemento bersaglio di drag & drop: gli elementi trascinati diventano grant. */
  function attachDrop(el, onItems) {
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('dragover');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) el.classList.remove('dragover');
    });
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      el.classList.remove('dragover');
      const files = Array.from(e.dataTransfer ? e.dataTransfer.files : []);
      if (files.length === 0) return;
      try {
        const items = await api.registerDroppedFiles(files);
        await onItems(items);
      } catch (err) {
        toast(messageFor(err), 'error');
      }
    });
  }

  // Impedisce al browser di aprire i file rilasciati fuori dai bersagli previsti.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  /* ---------- Navigazione e passi ---------- */

  function showView(name) {
    for (const view of document.querySelectorAll('.view')) view.hidden = view.dataset.view !== name;
    for (const item of document.querySelectorAll('.nav-item')) {
      item.classList.toggle('is-active', item.dataset.nav === name);
    }
  }

  function renderStepper(flowName) {
    const flow = flows[flowName];
    for (const btn of $(`stepper-${flowName}`).querySelectorAll('.step-pill')) {
      const n = Number(btn.dataset.goto);
      btn.classList.toggle('is-active', n === flow.step);
      btn.classList.toggle('is-done', n < flow.step);
      btn.disabled = n > flow.max;
    }
  }

  function goToStep(flowName, step) {
    const flow = flows[flowName];
    flow.step = step;
    if (step > flow.max) flow.max = step;
    for (const pane of document.querySelectorAll(`.step[data-flow="${flowName}"]`)) {
      pane.hidden = Number(pane.dataset.step) !== step;
    }
    renderStepper(flowName);
  }

  /* ================= NUOVA GALLERIA ================= */

  function hasShots() {
    const c = state.create;
    return Boolean(c.scan && c.scan.stats.totalShots > 0);
  }

  function updateCreateUi() {
    const c = state.create;
    $('create-next-1').disabled = !(hasShots() && !c.scanning && !c.running);
    $('create-add').disabled = c.running;
    const licenseAllowsGeneration = Boolean(state.licenseStatus && state.licenseStatus.canGenerateGallery);
    $('create-generate').disabled = c.running || !c.output || !hasShots() || !licenseAllowsGeneration;
    $('create-license-warning').hidden = licenseAllowsGeneration;
    if (!licenseAllowsGeneration) {
      $('create-license-warning').textContent = state.licenseStatus && state.licenseStatus.status === 'expired'
        ? 'Licenza scaduta da oltre 7 giorni: rinnova per creare nuove gallerie. I progetti esistenti e lo smistamento restano disponibili.'
        : state.licenseStatus && state.licenseStatus.status === 'clock_rollback'
          ? 'Controlla la data del computer per poter creare nuove gallerie.'
          : 'Attiva una licenza per creare nuove gallerie.';
    }
    $('create-pick-output').disabled = c.running;
    $('create-cancel').hidden = !c.running;
    $('create-cancel').disabled = c.jobId === null;
  }

  function renderCreateSources() {
    const c = state.create;
    const list = $('create-sources');
    clear(list);
    for (const source of c.sources) {
      const li = h('li', 'source-item');
      li.append(h('span', 'source-name', source.label));
      const remove = h('button', 'btn btn-ghost btn-sm', 'Rimuovi');
      remove.type = 'button';
      remove.disabled = c.running;
      remove.addEventListener('click', () => removeCreateSource(source.grantId));
      li.append(remove);
      list.append(li);
    }
  }

  function renderCreateScan() {
    const c = state.create;
    const status = $('create-scan-status');
    const stats = $('create-stats');
    const warnings = $('create-warnings');
    clear(stats);
    clear(warnings);

    if (c.scanning) {
      status.textContent = 'Scansione in corso…';
    } else if (c.scanError) {
      status.textContent = c.scanError;
    } else if (c.scan) {
      const total = c.scan.stats.totalShots;
      status.textContent =
        total === 0
          ? 'Nessuno scatto trovato nelle cartelle selezionate.'
          : `${total} ${plural(total, 'scatto trovato', 'scatti trovati')} in ${c.sources.length} ${plural(c.sources.length, 'cartella', 'cartelle')}.`;
    } else {
      status.textContent = '';
    }

    if (!c.scan) return;
    const s = c.scan.stats;
    stats.append(
      makeStat(s.totalShots, 'Scatti Totali'),
      makeStat(s.rawJpg, 'RAW + JPG'),
      makeStat(s.rawOnly, 'Solo RAW'),
      makeStat(s.jpgOnly, 'Solo JPG')
    );
    for (const w of c.scan.warnings) {
      warnings.append(h('li', '', `${WARNING_LABELS[w.code] || w.code}: ${w.count}`));
    }
    if (s.rawOnly > 0) {
      warnings.append(
        h('li', '', 'Gli scatti Solo RAW usano la preview incorporata nel file: se non è disponibile vengono saltati.')
      );
    }
  }

  async function runCreateScan() {
    const c = state.create;
    const token = (c.scanToken += 1);
    c.scanError = '';
    if (c.sources.length === 0) {
      c.scan = null;
      c.scanning = false;
      renderCreateScan();
      updateCreateUi();
      return;
    }

    c.scanning = true;
    c.scan = null;
    renderCreateScan();
    updateCreateUi();

    let result = null;
    let failure = '';
    try {
      result = await api.scanProject(c.sources.map((s) => s.grantId), true);
    } catch (err) {
      failure = messageFor(err);
    }
    if (token !== c.scanToken) return;

    c.scanning = false;
    c.scan = result;
    c.scanError = failure;
    if (flows.create.step === 1) flows.create.max = 1;
    renderCreateScan();
    renderStepper('create');
    updateCreateUi();
  }

  async function addCreateSources(items) {
    const c = state.create;
    const dirs = items.filter((i) => i.isDirectory !== false);
    if (dirs.length === 0) {
      toast('Trascina cartelle o schede, non singoli file.', 'error');
      return;
    }
    for (const dir of dirs) {
      if (!c.sources.some((s) => s.grantId === dir.grantId)) {
        c.sources.push({ grantId: dir.grantId, label: dir.label });
      }
    }
    renderCreateSources();
    await runCreateScan();
  }

  async function removeCreateSource(grantId) {
    const c = state.create;
    c.sources = c.sources.filter((s) => s.grantId !== grantId);
    renderCreateSources();
    await runCreateScan();
  }

  function renderWatermarkBox() {
    const c = state.create;
    const img = $('create-logo-img');
    const text = $('create-logo-text');
    $('create-wm-enabled').checked = c.watermarkEnabled;
    $('create-opacity').disabled = !c.watermarkEnabled;
    $('create-logo-pick').disabled = !c.watermarkEnabled;
    $('create-logo-reset').hidden = !c.projectLogo;
    $('create-opacity').value = String(Math.round(c.opacity * 100));
    $('create-opacity-value').textContent = `${Math.round(c.opacity * 100)}%`;

    const showStudioLogo = c.watermarkEnabled && !c.projectLogo && Boolean(state.logoPreview);
    img.hidden = !showStudioLogo;
    if (showStudioLogo) img.src = state.logoPreview;

    if (!c.watermarkEnabled) {
      text.textContent = 'Watermark disattivato per questa galleria.';
    } else if (c.projectLogo) {
      text.textContent = `Logo del progetto: ${c.projectLogo.label}`;
    } else if (state.logoPreview) {
      text.textContent = 'Verrà usato il logo dello studio.';
    } else {
      text.textContent =
        'Nessun logo dello studio: caricalo in Impostazioni oppure scegline uno per questo progetto. Senza logo la galleria sarà senza watermark.';
    }
  }

  function renderCreateConfig() {
    const c = state.create;
    $('create-title').value = c.title;
    $('create-soft-limit').value = String(c.softLimit);
    renderWatermarkBox();
  }

  function onCreateProgress(p) {
    const c = state.create;
    c.jobId = p.jobId;
    $('create-bar').value = p.percent;
    $('create-pct').textContent = `${p.percent}%`;
    $('create-current').textContent = p.currentDisplayName || '';
    $('create-eta').textContent = p.etaMs === 0 ? '' : `ETA ${formatDuration(p.etaMs)}`;
    $('create-counts').textContent = `${p.processed}/${p.total} scatti · errori: ${p.failed}`;
    updateCreateUi();
  }

  function showCreateResult(res) {
    $('create-success').hidden = true;
    $('create-failure').hidden = true;

    if (res.status === 'completed') {
      const watermark = res.watermarkApplied ? ' con watermark' : ' senza watermark';
      $('create-success-title').textContent = 'Galleria creata';
      $('create-success-text').textContent =
        `${res.succeeded} ${plural(res.succeeded, 'scatto elaborato', 'scatti elaborati')} su ${res.total}${watermark}, in ${formatDuration(res.durationMs)}. ` +
        'Il pacchetto .provini è pronto da inviare al cliente.';
      $('create-success-errors').textContent =
        res.failed > 0 ? `${res.failed} ${plural(res.failed, 'scatto non elaborato', 'scatti non elaborati')}: ${errorSummary(res.errors)}.` : '';
      $('create-success').hidden = false;
    } else if (res.status === 'canceled') {
      $('create-failure-title').textContent = 'Generazione annullata';
      $('create-failure-text').textContent = `Annullata dopo ${res.processed} scatti. Nessun file è stato modificato nella cartella di output.`;
      $('create-failure').hidden = false;
    } else {
      $('create-failure-title').textContent = 'Nessuno scatto elaborato';
      $('create-failure-text').textContent = `${errorSummary(res.errors)}. Nessun file è stato modificato.`;
      $('create-failure').hidden = false;
    }
  }

  async function runGenerate() {
    const c = state.create;
    if (c.running || !c.output || !hasShots()) return;

    c.running = true;
    c.jobId = null;
    $('create-success').hidden = true;
    $('create-failure').hidden = true;
    $('create-progress').hidden = false;
    $('create-bar').value = 0;
    $('create-pct').textContent = '0%';
    $('create-current').textContent = '';
    $('create-eta').textContent = '';
    $('create-counts').textContent = '';
    renderCreateSources();
    updateCreateUi();

    const stopListening = api.onJobProgress(onCreateProgress);
    try {
      const payload = {
        sourceGrants: c.sources.map((s) => s.grantId),
        outputGrantId: c.output.grantId,
        title: c.title.trim(),
        softLimit: c.softLimit,
        watermarkEnabled: c.watermarkEnabled,
        opacity: c.opacity
      };
      if (c.watermarkEnabled && c.projectLogo) payload.logoGrantId = c.projectLogo.grantId;

      const res = await api.generateGallery(payload);
      showCreateResult(res);
      if (res.status === 'completed') await refreshSettings();
    } catch (err) {
      $('create-failure-title').textContent = 'Operazione non completata';
      $('create-failure-text').textContent = messageFor(err);
      $('create-failure').hidden = false;
    } finally {
      stopListening();
      c.running = false;
      c.jobId = null;
      renderCreateSources();
      updateCreateUi();
    }
  }

  async function cancelGenerate() {
    const c = state.create;
    if (!c.running || c.jobId === null) return;
    $('create-cancel').disabled = true;
    try {
      await api.cancelJob(c.jobId);
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  function resetCreate() {
    state.create = newCreateState();
    applySettingsDefaults();
    flows.create = { step: 1, max: 1 };
    $('create-progress').hidden = true;
    $('create-success').hidden = true;
    $('create-failure').hidden = true;
    $('create-output-label').textContent = 'Nessuna cartella';
    renderCreateSources();
    renderCreateScan();
    renderCreateConfig();
    updateCreateUi();
    goToStep('create', 1);
  }

  async function pickCreateSources() {
    try {
      await addCreateSources(await api.pickFolders(true));
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function pickCreateOutput() {
    try {
      const picked = await api.pickFolders(false);
      if (picked.length === 0) return;
      state.create.output = picked[0];
      $('create-output-label').textContent = picked[0].label;
      updateCreateUi();
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function pickProjectLogo() {
    try {
      const picked = await api.pickFile('logo');
      if (!picked) return;
      state.create.projectLogo = { grantId: picked.grantId, label: picked.label };
      state.create.configTouched = true;
      renderWatermarkBox();
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  /* ================= IMPORTA SELEZIONE ================= */

  function renderImpMode() {
    for (const radio of document.querySelectorAll('input[name="imp-mode"]')) {
      radio.checked = radio.value === state.imp.mode;
    }
  }

  function renderRecent() {
    const list = $('imp-recent');
    clear(list);
    const items = state.recent.slice(0, 10);
    $('imp-recent-empty').hidden = items.length > 0;
    for (const r of items) {
      const li = h('li', 'recent-item');
      const info = h('div');
      info.append(h('div', 'recent-title', r.title || 'Progetto senza titolo'));
      const meta = [formatDate(r.createdAt), `${r.shotCount} ${plural(r.shotCount, 'scatto', 'scatti')}`]
        .filter(Boolean)
        .join(' · ');
      info.append(h('div', 'recent-meta', meta));
      const use = h('button', 'btn btn-sm', r.available ? 'Usa' : 'Non disponibile');
      use.type = 'button';
      use.disabled = !r.available || state.imp.busy;
      use.addEventListener('click', () => setImpProject({ grantId: r.projectGrantId, label: r.title || 'Progetto' }));
      li.append(info, use);
      list.append(li);
    }
  }

  function renderImpStep1() {
    const imp = state.imp;
    $('imp-project-label').textContent = imp.project ? imp.project.label : 'Nessuna';
    $('imp-selection-label').textContent = imp.selection ? imp.selection.label : 'Nessuno';
    const info = imp.projectInfo;
    $('imp-project-info').textContent = info
      ? `${info.title || 'Senza titolo'} · ${formatDate(info.createdAt)} · ${info.validShots} ${plural(info.validShots, 'scatto', 'scatti')} · schede: ${info.sources.map((s) => s.label).join(', ')}`
      : '';
    $('imp-error').textContent = imp.error;
    $('imp-next-1').disabled = !(imp.project && imp.projectInfo && imp.selection && !imp.busy);
  }

  function renderImpStep2() {
    const imp = state.imp;
    const rec = imp.rec;
    const summary = $('imp-summary');
    const warnings = $('imp-warnings');
    const notes = $('imp-notes');
    clear(summary);
    clear(warnings);
    clear(notes);
    $('imp-missing').hidden = true;
    $('imp-next-2').disabled = true;
    if (!rec) return;

    const withNotes = rec.matched.filter((m) => m.note.length > 0);
    summary.append(
      makeStat(rec.clientName || '—', 'Cliente'),
      makeStat(rec.matched.length, 'Foto selezionate'),
      makeStat(withNotes.length, 'Con note di ritocco'),
      makeStat(rec.totalFilesToCopy, 'File da copiare')
    );

    if (rec.missingSources.length > 0) {
      const names = rec.missingSources.map((s) => s.label).join(', ');
      $('imp-missing-text').textContent =
        `${rec.missingSources.length === 1 ? 'Manca la scheda' : 'Mancano le schede'} ${names}. ` +
        'Collega le cartelle degli originali per copiarne gli scatti.';
      $('imp-missing').hidden = false;
    }
    if (rec.unknownShotIds.length > 0) {
      warnings.append(h('li', '', `${rec.unknownShotIds.length} ${plural(rec.unknownShotIds.length, 'scatto della selezione non esiste', 'scatti della selezione non esistono')} in questo progetto.`));
    }
    if (rec.ignoredUnselected > 0) {
      warnings.append(h('li', '', `${rec.ignoredUnselected} ${plural(rec.ignoredUnselected, 'nota su foto non selezionata ignorata', 'note su foto non selezionate ignorate')}.`));
    }
    const withMissing = rec.matched.filter((m) => m.missingCount > 0).length;
    if (withMissing > 0 && rec.missingSources.length === 0) {
      warnings.append(h('li', '', `${withMissing} ${plural(withMissing, 'scatto ha', 'scatti hanno')} file mancanti nelle cartelle sorgente.`));
    }

    if (withNotes.length === 0) {
      notes.append(h('li', 'muted', 'Il cliente non ha lasciato note di ritocco.'));
    }
    for (const m of withNotes.slice(0, MAX_ROWS)) {
      const li = h('li');
      li.append(h('strong', '', m.displayName), h('p', '', m.note));
      notes.append(li);
    }
    $('imp-next-2').disabled = !(rec.totalFilesToCopy > 0 && !imp.busy);
  }

  function renderImpStep3() {
    const imp = state.imp;
    $('imp-dest-label').textContent = imp.destination ? imp.destination.label : 'Nessuna cartella';
    $('imp-export').disabled = !(imp.rec && imp.rec.totalFilesToCopy > 0 && imp.destination && !imp.busy);
    renderImpMode();
    const report = imp.report;
    $('imp-report').hidden = !report;
    if (!report) return;
    const stats = $('imp-report-stats');
    clear(stats);
    stats.append(
      makeStat(report.copiedFiles, 'File copiati'),
      makeStat(report.collisionsRenamed, 'Rinominati (collisioni)'),
      makeStat(report.skippedMissing, 'File mancanti'),
      makeStat(report.notesCount, 'Note di ritocco')
    );
    let text = `Cartella creata: ${report.exportFolderName}.`;
    text += report.notesWritten ? ' Il riepilogo è in note_ritocco.txt.' : ' Attenzione: note_ritocco.txt non è stato scritto.';
    if (report.failedFiles > 0) {
      const codes = new Map();
      for (const e of report.errors) codes.set(e.code, (codes.get(e.code) || 0) + 1);
      text += ` Copie non riuscite: ${report.failedFiles} (${[...codes.entries()].map(([c, n]) => `${c} ×${n}`).join(', ')}).`;
    }
    $('imp-report-text').textContent = text;
  }

  function renderImp() {
    renderRecent();
    renderImpStep1();
    renderImpStep2();
    renderImpStep3();
  }

  function importPayload(withDestination) {
    const imp = state.imp;
    const payload = {
      projectGrantId: imp.project.grantId,
      selectionJsonGrantId: imp.selection.grantId,
      sourceGrants: imp.sources.map((s) => s.grantId)
    };
    if (withDestination) {
      payload.destinationGrantId = imp.destination.grantId;
      payload.mode = imp.mode;
    }
    return payload;
  }

  async function runImpReconcile(autoAdvance) {
    const imp = state.imp;
    if (imp.busy || !imp.project || !imp.projectInfo || !imp.selection) return;
    imp.busy = true;
    imp.error = '';
    imp.report = null;
    renderImp();
    try {
      imp.rec = await api.reconcileSelection(importPayload(false));
      if (autoAdvance && flows.imp.step === 1) goToStep('imp', 2);
    } catch (err) {
      imp.rec = null;
      imp.error = messageFor(err);
      toast(imp.error, 'error');
      goToStep('imp', 1);
    } finally {
      imp.busy = false;
      renderImp();
    }
  }

  async function maybeReconcile() {
    const imp = state.imp;
    if (imp.project && imp.projectInfo && imp.selection) await runImpReconcile(true);
  }

  async function setImpProject(grant) {
    const imp = state.imp;
    const token = (imp.projectToken += 1);
    imp.project = grant;
    imp.projectInfo = null;
    imp.rec = null;
    imp.report = null;
    imp.error = '';
    flows.imp.max = 1;
    renderImp();
    renderStepper('imp');

    let info = null;
    let failure = '';
    try {
      info = await api.inspectProject(grant.grantId);
    } catch (err) {
      failure = messageFor(err);
    }
    if (token !== imp.projectToken) return;

    if (info) {
      imp.projectInfo = info;
    } else {
      imp.project = null;
      imp.error = failure;
      toast(failure, 'error');
    }
    renderImp();
    await maybeReconcile();
  }

  async function setImpSelection(grant) {
    const imp = state.imp;
    imp.selection = grant;
    imp.rec = null;
    imp.report = null;
    imp.error = '';
    flows.imp.max = 1;
    renderImp();
    renderStepper('imp');
    await maybeReconcile();
  }

  /** Assegna gli elementi trascinati: la prima cartella e' il progetto, il primo .json e' la selezione. */
  async function handleImpDrop(items) {
    const dir = items.find((i) => i.isDirectory);
    const json = items.find((i) => !i.isDirectory && /\.json$/i.test(i.label));
    if (!dir && !json) {
      toast('Trascina la cartella del progetto e il file selezione_*.json.', 'error');
      return;
    }
    if (json) {
      state.imp.selection = { grantId: json.grantId, label: json.label };
      state.imp.rec = null;
    }
    if (dir) {
      await setImpProject({ grantId: dir.grantId, label: dir.label });
    } else {
      await setImpSelection(state.imp.selection);
    }
  }

  async function pickImpProject() {
    try {
      const picked = await api.pickFolders(false);
      if (picked.length > 0) await setImpProject(picked[0]);
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function pickImpSelection() {
    try {
      const picked = await api.pickFile('json');
      if (picked) await setImpSelection({ grantId: picked.grantId, label: picked.label });
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function linkMissingSources() {
    const imp = state.imp;
    try {
      const picked = await api.pickFolders(true);
      if (picked.length === 0) return;
      for (const dir of picked) {
        if (!imp.sources.some((s) => s.grantId === dir.grantId)) imp.sources.push(dir);
      }
      await runImpReconcile(false);
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function pickImpDestination() {
    try {
      const picked = await api.pickFolders(false);
      if (picked.length === 0) return;
      state.imp.destination = picked[0];
      renderImpStep3();
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function runImpExport() {
    const imp = state.imp;
    if (imp.busy || !imp.rec || !imp.destination) return;
    imp.busy = true;
    imp.report = null;
    $('imp-export-status').textContent = 'Copia in corso…';
    renderImp();
    try {
      imp.report = await api.exportSelectedFiles(importPayload(true));
      $('imp-export-status').textContent = '';
    } catch (err) {
      $('imp-export-status').textContent = messageFor(err);
    } finally {
      imp.busy = false;
      renderImp();
    }
  }

  function resetImport() {
    state.imp = newImportState();
    applySettingsDefaults();
    flows.imp = { step: 1, max: 1 };
    $('imp-export-status').textContent = '';
    renderImp();
    goToStep('imp', 1);
  }

  /* ================= IMPOSTAZIONI ================= */

  function applySettingsDefaults() {
    const s = state.settings;
    if (!s) return;
    const c = state.create;
    if (!c.configTouched && !c.running) {
      c.softLimit = s.defaultSoftLimit;
      c.watermarkEnabled = s.watermarkEnabled;
      c.opacity = s.watermarkOpacity;
    }
    if (!state.imp.modeTouched) state.imp.mode = s.defaultSortMode;
    renderCreateConfig();
    renderImpMode();
  }

  function renderSettingsLogo() {
    const s = state.settings;
    const img = $('set-logo-img');
    const hasLogo = Boolean(s && s.hasStudioLogo && state.logoPreview);
    img.hidden = !hasLogo;
    if (hasLogo) img.src = state.logoPreview;
    $('set-logo-text').textContent = hasLogo
      ? 'Logo studio salvato: verrà usato come watermark predefinito.'
      : 'Nessun logo salvato. Trascina qui un PNG, JPG o WebP.';
    $('set-logo-remove').hidden = !(s && s.hasStudioLogo);
  }

  function renderSettingsForm() {
    const s = state.settings;
    if (!s) return;
    $('set-studio').value = s.studioName;
    $('set-soft-limit').value = String(s.defaultSoftLimit);
    $('set-wm-enabled').checked = s.watermarkEnabled;
    $('set-opacity').value = String(Math.round(s.watermarkOpacity * 100));
    $('set-opacity-value').textContent = `${Math.round(s.watermarkOpacity * 100)}%`;
    for (const radio of document.querySelectorAll('input[name="set-mode"]')) {
      radio.checked = radio.value === s.defaultSortMode;
    }
    $('studio-label').textContent = s.studioName || 'Studio';
    renderSettingsLogo();
  }

  async function refreshLogoPreview() {
    try {
      state.logoPreview = (await api.getStudioLogoPreview()).dataUrl;
    } catch {
      state.logoPreview = null;
    }
    renderWatermarkBox();
    renderSettingsLogo();
  }

  async function refreshSettings() {
    try {
      const res = await api.getSettings();
      state.settings = res.settings;
      state.recent = res.recentProjects;
    } catch (err) {
      toast(messageFor(err), 'error');
      return;
    }
    applySettingsDefaults();
    renderRecent();
    renderSettingsForm();
  }

  function licenseSummary(status) {
    if (!status) return 'Verifica licenza…';
    if (status.status === 'active') return status.licenseType === 'perpetual' ? 'Licenza perpetua' : 'Licenza Attiva';
    if (status.status === 'expiring_soon') return `Scade tra ${status.daysRemaining} ${plural(status.daysRemaining, 'giorno', 'giorni')}`;
    if (status.status === 'grace_period') return `In tolleranza · ${Math.abs(status.daysRemaining)} gg`;
    if (status.status === 'expired') return 'Licenza Scaduta';
    if (status.status === 'tampered') return 'Licenza non valida';
    if (status.status === 'clock_rollback') return 'Verifica data richiesta';
    return 'Licenza Non Attiva';
  }

  function renderLicenseStatus() {
    const status = state.licenseStatus;
    const badge = $('license-badge');
    badge.dataset.status = status ? status.status : '';
    $('license-badge-text').textContent = licenseSummary(status);
    const modalText = status && status.licensee
      ? `${status.licensee} · ${licenseSummary(status)}${status.expiresAt ? ` · scadenza ${formatDate(status.expiresAt)}` : ''}`
      : status && status.status === 'tampered'
        ? 'I dati locali della licenza non sono leggibili su questo computer. Inserisci un nuovo codice.'
        : status && status.status === 'clock_rollback'
          ? 'La data del computer è precedente all’ultimo controllo registrato.'
          : 'Nessuna licenza attiva. Incolla il codice ricevuto per attivare Selecta.';
    $('license-modal-status').textContent = modalText;

    const reminder = $('license-reminder');
    const reminderStatus = status && ['expiring_soon', 'grace_period', 'expired', 'clock_rollback'].includes(status.status);
    reminder.hidden = !reminderStatus || state.licenseReminderDismissed;
    if (status && status.status === 'expiring_soon') {
      $('license-reminder-text').textContent = `La licenza scade tra ${status.daysRemaining} ${plural(status.daysRemaining, 'giorno', 'giorni')}.`;
    } else if (status && status.status === 'grace_period') {
      $('license-reminder-text').textContent = `La licenza è scaduta da ${Math.abs(status.daysRemaining)} giorni: inserisci il rinnovo per non interrompere le nuove gallerie.`;
    } else if (status && status.status === 'expired') {
      $('license-reminder-text').textContent = 'La licenza è scaduta da oltre 7 giorni. Le nuove gallerie sono bloccate; i progetti esistenti e lo smistamento restano disponibili.';
    } else if (status && status.status === 'clock_rollback') {
      $('license-reminder-text').textContent = 'Controlla la data del computer per verificare la licenza.';
      $('license-renew').hidden = true;
    }
    if (!status || status.status !== 'clock_rollback') $('license-renew').hidden = false;
    updateCreateUi();
  }

  function openLicenseModal() {
    $('license-modal').hidden = false;
    $('license-error').textContent = '';
    $('license-code').focus();
  }

  function closeLicenseModal() {
    $('license-modal').hidden = true;
  }

  async function refreshLicenseStatus() {
    try {
      state.licenseStatus = await api.getLicenseStatus();
      renderLicenseStatus();
      if (['unlicensed', 'tampered'].includes(state.licenseStatus.status)) openLicenseModal();
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function activateLicense() {
    const button = $('license-activate');
    button.disabled = true;
    $('license-error').textContent = '';
    try {
      state.licenseStatus = await api.activateLicenseCode($('license-code').value.trim());
      state.licenseReminderDismissed = false;
      renderLicenseStatus();
      $('license-code').value = '';
      closeLicenseModal();
      toast('Licenza attivata correttamente.', 'ok');
    } catch (err) {
      $('license-error').textContent = messageFor(err);
    } finally {
      button.disabled = false;
    }
  }

  let saveStatusTimer = null;
  function setSaveStatus(text, isError) {
    const el = $('set-status');
    el.textContent = text;
    el.className = isError ? 'save-status status-error' : 'save-status';
    if (saveStatusTimer !== null) clearTimeout(saveStatusTimer);
    saveStatusTimer = setTimeout(() => {
      el.textContent = '';
    }, 3500);
  }

  async function saveSettingsForm() {
    const mode = document.querySelector('input[name="set-mode"]:checked');
    const btn = $('set-save');
    btn.disabled = true;
    try {
      state.settings = await api.saveSettings({
        studioName: $('set-studio').value,
        defaultSoftLimit: Number.parseInt($('set-soft-limit').value, 10) || 0,
        watermarkEnabled: $('set-wm-enabled').checked,
        watermarkOpacity: Number($('set-opacity').value) / 100,
        defaultSortMode: mode ? mode.value : 'by-type'
      });
      renderSettingsForm();
      applySettingsDefaults();
      setSaveStatus('✓ Impostazioni salvate', false);
    } catch (err) {
      setSaveStatus(messageFor(err), true);
    } finally {
      btn.disabled = false;
    }
  }

  async function setStudioLogoFromGrant(grantId) {
    try {
      state.settings = await api.setStudioLogo(grantId);
      await refreshLogoPreview();
      renderSettingsForm();
      applySettingsDefaults();
      toast('Logo dello studio salvato.', 'ok');
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function pickStudioLogo() {
    try {
      const picked = await api.pickFile('logo');
      if (picked) await setStudioLogoFromGrant(picked.grantId);
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  async function removeStudioLogo() {
    try {
      state.settings = await api.removeStudioLogo();
      state.logoPreview = null;
      renderSettingsForm();
      renderWatermarkBox();
      toast('Logo dello studio rimosso.', 'ok');
    } catch (err) {
      toast(messageFor(err), 'error');
    }
  }

  /* ---------- Collegamenti ---------- */

  function wireEvents() {
    $('license-badge').addEventListener('click', openLicenseModal);
    $('license-renew').addEventListener('click', openLicenseModal);
    $('license-activate').addEventListener('click', activateLicense);
    $('license-modal-close').addEventListener('click', closeLicenseModal);
    $('license-reminder-close').addEventListener('click', () => {
      state.licenseReminderDismissed = true;
      renderLicenseStatus();
    });

    for (const item of document.querySelectorAll('.nav-item')) {
      item.addEventListener('click', () => showView(item.dataset.nav));
    }
    for (const flowName of ['create', 'imp']) {
      $(`stepper-${flowName}`).addEventListener('click', (e) => {
        const btn = e.target instanceof Element ? e.target.closest('.step-pill') : null;
        if (btn && !btn.disabled) goToStep(flowName, Number(btn.dataset.goto));
      });
    }

    // Nuova galleria
    attachDrop($('create-drop'), addCreateSources);
    $('create-add').addEventListener('click', pickCreateSources);
    $('create-next-1').addEventListener('click', () => goToStep('create', 2));
    $('create-back-2').addEventListener('click', () => goToStep('create', 1));
    $('create-next-2').addEventListener('click', () => goToStep('create', 3));
    $('create-back-3').addEventListener('click', () => goToStep('create', 2));
    $('create-title').addEventListener('input', (e) => {
      state.create.title = e.target.value;
      state.create.configTouched = true;
    });
    $('create-soft-limit').addEventListener('input', (e) => {
      state.create.softLimit = Math.max(0, Number.parseInt(e.target.value, 10) || 0);
      state.create.configTouched = true;
    });
    $('create-wm-enabled').addEventListener('change', (e) => {
      state.create.watermarkEnabled = e.target.checked;
      state.create.configTouched = true;
      renderWatermarkBox();
    });
    $('create-opacity').addEventListener('input', (e) => {
      state.create.opacity = Number(e.target.value) / 100;
      state.create.configTouched = true;
      $('create-opacity-value').textContent = `${e.target.value}%`;
    });
    $('create-logo-pick').addEventListener('click', pickProjectLogo);
    $('create-logo-reset').addEventListener('click', () => {
      state.create.projectLogo = null;
      renderWatermarkBox();
    });
    $('create-pick-output').addEventListener('click', pickCreateOutput);
    $('create-generate').addEventListener('click', runGenerate);
    $('create-cancel').addEventListener('click', cancelGenerate);
    $('create-open-output').addEventListener('click', () => {
      if (state.create.output) api.revealFolder(state.create.output.grantId).catch((err) => toast(messageFor(err), 'error'));
    });
    $('create-open-provini').addEventListener('click', () => {
      if (state.create.output) {
        api.revealFolder(state.create.output.grantId, { child: 'provini' }).catch((err) => toast(messageFor(err), 'error'));
      }
    });
    $('create-new').addEventListener('click', resetCreate);

    // Importa selezione
    attachDrop($('imp-drop'), handleImpDrop);
    $('imp-pick-project').addEventListener('click', pickImpProject);
    $('imp-pick-selection').addEventListener('click', pickImpSelection);
    $('imp-next-1').addEventListener('click', () => runImpReconcile(true));
    $('imp-back-2').addEventListener('click', () => goToStep('imp', 1));
    $('imp-next-2').addEventListener('click', () => goToStep('imp', 3));
    $('imp-back-3').addEventListener('click', () => goToStep('imp', 2));
    $('imp-link-sources').addEventListener('click', linkMissingSources);
    attachDrop($('imp-missing'), async (items) => {
      const dirs = items.filter((i) => i.isDirectory);
      for (const dir of dirs) {
        if (!state.imp.sources.some((s) => s.grantId === dir.grantId)) {
          state.imp.sources.push({ grantId: dir.grantId, label: dir.label });
        }
      }
      if (dirs.length > 0) await runImpReconcile(false);
    });
    for (const radio of document.querySelectorAll('input[name="imp-mode"]')) {
      radio.addEventListener('change', () => {
        state.imp.mode = radio.value;
        state.imp.modeTouched = true;
      });
    }
    $('imp-pick-dest').addEventListener('click', pickImpDestination);
    $('imp-export').addEventListener('click', runImpExport);
    $('imp-open-export').addEventListener('click', () => {
      const report = state.imp.report;
      if (report && report.exportGrantId) {
        api.revealFolder(report.exportGrantId).catch((err) => toast(messageFor(err), 'error'));
      }
    });
    $('imp-new').addEventListener('click', resetImport);

    // Impostazioni
    $('set-opacity').addEventListener('input', (e) => {
      $('set-opacity-value').textContent = `${e.target.value}%`;
    });
    $('set-save').addEventListener('click', saveSettingsForm);
    $('set-logo-pick').addEventListener('click', pickStudioLogo);
    $('set-logo-remove').addEventListener('click', removeStudioLogo);
    attachDrop($('set-logo-drop'), async (items) => {
      const file = items.find((i) => !i.isDirectory);
      if (!file) {
        toast('Trascina un file immagine (PNG, JPG o WebP).', 'error');
        return;
      }
      await setStudioLogoFromGrant(file.grantId);
    });
  }

  /* ---------- Avvio ---------- */

  async function start() {
    wireEvents();
    renderCreateSources();
    renderCreateScan();
    renderCreateConfig();
    renderImp();
    goToStep('create', 1);
    goToStep('imp', 1);
    showView('create');
    updateCreateUi();

    await refreshSettings();
    await refreshLogoPreview();
    await refreshLicenseStatus();

    try {
      const health = await api.healthCheck();
      if (!health.ok) toast('Un modulo nativo non risponde: l\'elaborazione delle foto potrebbe non funzionare.', 'error');
    } catch {
      toast('Un modulo nativo non risponde: l\'elaborazione delle foto potrebbe non funzionare.', 'error');
    }
  }

  start();
})();