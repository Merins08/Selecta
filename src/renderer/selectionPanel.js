'use strict';

(() => {
  const api = window.selectaApi;
  const panel = document.getElementById('sel-panel');
  if (!api || !panel) return;

  const MAX_ROWS = 500;

  const MESSAGES = {
    PROJECT_MISMATCH: 'Il file di selezione appartiene a un altro progetto.',
    MANIFEST_NOT_FOUND: 'Nella cartella progetto non esiste .provini/manifest.json.',
    MANIFEST_CORRUPT: 'Il manifest del progetto è danneggiato.',
    MANIFEST_INVALID: 'Il manifest del progetto non è valido.',
    MANIFEST_VERSION_UNSUPPORTED: 'La versione del manifest non è supportata.',
    SELECTION_TOO_LARGE: 'Il file di selezione supera 5 MB.',
    SELECTION_INVALID_JSON: 'Il file di selezione non è un JSON valido.',
    SELECTION_INVALID: 'Il file di selezione non ha il formato atteso.',
    SELECTION_VERSION_UNSUPPORTED: 'La versione del file di selezione non è supportata.',
    SELECTION_UNREADABLE: 'Impossibile leggere il file di selezione.',
    INVALID_SELECTION_FILE: 'Il file di selezione deve avere estensione .json.',
    SOURCE_UNREADABLE: 'Una delle cartelle sorgente non è leggibile (scheda scollegata?).',
    NOTHING_TO_COPY: 'Nessun file da copiare: controlla le cartelle sorgente.',
    DESTINATION_INSIDE_SOURCE: 'La destinazione non può trovarsi dentro una cartella sorgente.',
    OUTPUT_NOT_WRITABLE: 'La cartella di destinazione non è scrivibile.',
    EXPORT_ALREADY_RUNNING: 'Una copia è già in corso.',
    INVALID_GRANT: 'Autorizzazione non valida: riseleziona la cartella o il file.',
    INVALID_GRANT_KIND: 'Tipo di elemento non adatto a questa casella.',
    INVALID_PAYLOAD: 'Richiesta non valida.'
  };

  const WARNING_LABELS = {
    ignored: 'Note su foto non selezionate ignorate',
    unknown: 'Scatti della selezione non presenti in questo progetto',
    missingFiles: 'Scatti con file mancanti'
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    values: {
      project: $('sel-value-project'),
      selection: $('sel-value-selection'),
      sources: $('sel-value-sources'),
      destination: $('sel-value-destination')
    },
    clearSources: $('sel-clear-sources'),
    btnReconcile: $('btn-reconcile'),
    btnExport: $('btn-export'),
    status: $('sel-status'),
    stats: $('sel-stats'),
    warnings: $('sel-warnings'),
    tableWrap: $('sel-table-wrap'),
    body: $('sel-body'),
    note: $('sel-note'),
    folderName: $('sel-folder-name'),
    exportStats: $('sel-export-stats'),
    exportText: $('sel-export-text')
  };

  const state = {
    project: null,
    selection: null,
    sources: [],
    destination: null,
    reconciliation: null,
    busy: false
  };

  function setStatus(text, tone) {
    el.status.className = `badge badge-${tone}`;
    el.status.textContent = text;
  }

  function codeOf(err) {
    const match = /([A-Z][A-Z0-9_]{2,})\s*$/.exec(err && err.message ? err.message : '');
    return match ? match[1] : 'INTERNAL_ERROR';
  }

  function messageFor(err) {
    const code = codeOf(err);
    return MESSAGES[code] || `Errore: ${code}`;
  }

  function makeStat(value, name) {
    const box = document.createElement('div');
    box.className = 'stat';
    const v = document.createElement('span');
    v.className = 'value';
    v.textContent = String(value);
    const n = document.createElement('span');
    n.className = 'name';
    n.textContent = name;
    box.append(v, n);
    return box;
  }

  function makeCell(text, className) {
    const td = document.createElement('td');
    td.textContent = text;
    if (className) td.className = className;
    return td;
  }

  function addWarning(text) {
    const li = document.createElement('li');
    li.textContent = text;
    el.warnings.append(li);
  }

  function clearResults() {
    el.stats.replaceChildren();
    el.warnings.replaceChildren();
    el.body.replaceChildren();
    el.tableWrap.hidden = true;
    el.note.textContent = '';
    el.exportStats.replaceChildren();
    el.exportText.textContent = '';
  }

  function renderSlots() {
    el.values.project.textContent = state.project ? state.project.label : 'Nessuna';
    el.values.selection.textContent = state.selection ? state.selection.label : 'Nessuno';
    el.values.sources.textContent = state.sources.length > 0 ? state.sources.map((s) => s.label).join(', ') : 'Nessuna';
    el.values.destination.textContent = state.destination ? state.destination.label : 'Nessuna';
  }

  function updateButtons() {
    const canReconcile = state.project && state.selection && state.sources.length > 0 && !state.busy;
    el.btnReconcile.disabled = !canReconcile;
    const rec = state.reconciliation;
    el.btnExport.disabled = !(rec && rec.totalFilesToCopy > 0 && state.destination && !state.busy);
    el.clearSources.disabled = state.busy || state.sources.length === 0;
  }

  /** Qualsiasi cambio di input invalida la riconciliazione precedente. */
  function inputsChanged() {
    state.reconciliation = null;
    clearResults();
    renderSlots();
    updateButtons();
    if (state.project && state.selection && state.sources.length > 0) {
      setStatus('Pronto per la verifica', 'idle');
    } else {
      setStatus('Scegli progetto, selezione e sorgenti', 'idle');
    }
  }

  function setBusy(busy) {
    state.busy = busy;
    updateButtons();
  }

  /* ---------- Selezione degli elementi ---------- */

  async function pickSlot(slot) {
    if (state.busy) return;
    try {
      if (slot === 'project') {
        const picked = await api.pickFolders(false);
        if (picked.length === 0) return;
        state.project = picked[0];
      } else if (slot === 'selection') {
        const picked = await api.pickFile('json');
        if (!picked) return;
        state.selection = picked;
      } else if (slot === 'sources') {
        const picked = await api.pickFolders(true);
        if (picked.length === 0) return;
        for (const item of picked) {
          if (!state.sources.some((s) => s.grantId === item.grantId)) state.sources.push(item);
        }
      } else if (slot === 'destination') {
        const picked = await api.pickFolders(false);
        if (picked.length === 0) return;
        state.destination = picked[0];
      }
      inputsChanged();
    } catch (err) {
      setStatus(messageFor(err), 'fail');
    }
  }

  /** Assegna gli elementi trascinati alla casella giusta, scartando quelli non adatti. */
  function assignDropped(slot, items) {
    const dirs = items.filter((i) => i.isDirectory);
    const files = items.filter((i) => !i.isDirectory);

    if (slot === 'project' || slot === 'destination') {
      if (dirs.length === 0) return false;
      state[slot] = { grantId: dirs[0].grantId, label: dirs[0].label };
      return true;
    }
    if (slot === 'selection') {
      const json = files.find((f) => /\.json$/i.test(f.label));
      if (!json) return false;
      state.selection = { grantId: json.grantId, label: json.label };
      return true;
    }
    if (slot === 'sources') {
      if (dirs.length === 0) return false;
      for (const dir of dirs) {
        if (!state.sources.some((s) => s.grantId === dir.grantId)) {
          state.sources.push({ grantId: dir.grantId, label: dir.label });
        }
      }
      return true;
    }
    return false;
  }

  async function handleDrop(event, slotEl) {
    event.preventDefault();
    slotEl.classList.remove('dragover');
    if (state.busy) return;
    const files = Array.from(event.dataTransfer ? event.dataTransfer.files : []);
    if (files.length === 0) return;
    try {
      const items = await api.registerDroppedFiles(files);
      if (assignDropped(slotEl.dataset.slot, items)) {
        inputsChanged();
      } else {
        setStatus('Elemento non adatto a questa casella', 'fail');
      }
    } catch (err) {
      setStatus(messageFor(err), 'fail');
    }
  }

  /* ---------- Riconciliazione ---------- */

  function buildPayload(withDestination) {
    const payload = {
      projectGrantId: state.project.grantId,
      selectionJsonGrantId: state.selection.grantId,
      sourceGrants: state.sources.map((s) => s.grantId)
    };
    if (withDestination) {
      payload.destinationGrantId = state.destination.grantId;
      const checked = document.querySelector('input[name="sel-mode"]:checked');
      payload.mode = checked ? checked.value : 'flat';
      const folder = el.folderName.value.trim();
      if (folder) payload.folderName = folder;
    }
    return payload;
  }

  function renderReconciliation(rec) {
    clearResults();
    const found = rec.matched.filter((m) => m.fileCount > 0).length;
    const withNotes = rec.matched.filter((m) => m.note.length > 0).length;

    el.stats.append(
      makeStat(found, 'Scatti trovati'),
      makeStat(rec.totalFilesToCopy, 'File da copiare'),
      makeStat(withNotes, 'Con note'),
      makeStat(rec.missingSources.length, 'Sorgenti mancanti'),
      makeStat(rec.unknownShotIds.length, 'ID sconosciuti')
    );

    for (const source of rec.missingSources) {
      addWarning(`Sorgente non trovata: ${source.label}. I suoi scatti non verranno copiati.`);
    }
    if (rec.unknownShotIds.length > 0) {
      addWarning(`${WARNING_LABELS.unknown}: ${rec.unknownShotIds.length}`);
    }
    if (rec.ignoredUnselected > 0) {
      addWarning(`${WARNING_LABELS.ignored}: ${rec.ignoredUnselected}`);
    }
    const withMissing = rec.matched.filter((m) => m.missingCount > 0).length;
    if (withMissing > 0) {
      addWarning(`${WARNING_LABELS.missingFiles}: ${withMissing}`);
    }

    const shown = rec.matched.slice(0, MAX_ROWS);
    shown.forEach((m, index) => {
      const tr = document.createElement('tr');
      tr.append(
        makeCell(String(index + 1), 'num'),
        makeCell(m.displayName),
        makeCell(m.sourceLabel),
        makeCell(String(m.fileCount), 'num'),
        makeCell(String(m.missingCount), 'num'),
        makeCell(m.note || '—', 'note-cell')
      );
      el.body.append(tr);
    });
    el.tableWrap.hidden = shown.length === 0;
    if (rec.matched.length > shown.length) {
      el.note.textContent = `Mostrati i primi ${shown.length} scatti su ${rec.matched.length}.`;
    }
    const who = rec.clientName ? ` · Cliente: ${rec.clientName}` : '';
    el.note.textContent = `Progetto: ${rec.title}${who}. ${el.note.textContent}`.trim();
  }

  async function runReconcile() {
    if (state.busy || !state.project || !state.selection || state.sources.length === 0) return;
    setBusy(true);
    setStatus('Verifica in corso…', 'busy');
    clearResults();
    state.reconciliation = null;
    try {
      const rec = await api.reconcileSelection(buildPayload(false));
      state.reconciliation = rec;
      renderReconciliation(rec);
      const warn = rec.missingSources.length > 0 || rec.unknownShotIds.length > 0;
      setStatus(
        warn ? 'Riconciliazione completata con avvisi' : 'Riconciliazione completata',
        warn ? 'busy' : 'ok'
      );
    } catch (err) {
      setStatus(messageFor(err), 'fail');
    } finally {
      setBusy(false);
    }
  }

  /* ---------- Copia dei file ---------- */

  function renderExport(report) {
    el.exportStats.replaceChildren(
      makeStat(report.copiedFiles, 'File copiati'),
      makeStat(report.collisionsRenamed, 'Rinominati (collisioni)'),
      makeStat(report.skippedMissing, 'File mancanti'),
      makeStat(report.failedFiles, 'Copie fallite'),
      makeStat(report.notesCount, 'Note di ritocco')
    );
    let text = `Cartella creata: ${report.exportFolderName}. Durata ${report.durationMs} ms.`;
    text += report.notesWritten ? ' note_ritocco.txt scritto.' : ' Attenzione: note_ritocco.txt non scritto.';
    if (report.errors.length > 0) {
      const codes = new Map();
      for (const e of report.errors) codes.set(e.code, (codes.get(e.code) || 0) + 1);
      text += ` Errori: ${[...codes.entries()].map(([code, n]) => `${code} ×${n}`).join(', ')}.`;
    }
    el.exportText.textContent = text;
  }

  async function runExport() {
    const rec = state.reconciliation;
    if (state.busy || !rec || !state.destination || !state.project || !state.selection) return;
    setBusy(true);
    setStatus('Copia in corso…', 'busy');
    el.exportStats.replaceChildren();
    el.exportText.textContent = '';
    try {
      const report = await api.exportSelectedFiles(buildPayload(true));
      renderExport(report);
      const tone = report.failedFiles > 0 ? 'busy' : 'ok';
      setStatus(report.failedFiles > 0 ? 'Copia completata con errori' : 'Copia completata', tone);
    } catch (err) {
      setStatus(messageFor(err), 'fail');
    } finally {
      setBusy(false);
    }
  }

  /* ---------- Collegamenti ---------- */

  for (const button of panel.querySelectorAll('[data-pick]')) {
    button.addEventListener('click', () => pickSlot(button.dataset.pick));
  }

  for (const slotEl of panel.querySelectorAll('.slot')) {
    slotEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      slotEl.classList.add('dragover');
    });
    slotEl.addEventListener('dragleave', () => slotEl.classList.remove('dragover'));
    slotEl.addEventListener('drop', (e) => handleDrop(e, slotEl));
  }

  el.clearSources.addEventListener('click', () => {
    state.sources = [];
    inputsChanged();
  });
  el.btnReconcile.addEventListener('click', runReconcile);
  el.btnExport.addEventListener('click', runExport);

  renderSlots();
  updateButtons();
})();