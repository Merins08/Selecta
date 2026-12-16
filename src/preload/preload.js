'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const MAX_DROPPED_FILES = 64;

/**
 * Converte i File del DOM in percorsi usando webUtils.getPathForFile,
 * direttamente nel preload: il Renderer non vede mai il risultato.
 */
function extractPaths(fileList) {
  const files = Array.from(fileList || []).slice(0, MAX_DROPPED_FILES);
  const paths = [];
  for (const file of files) {
    try {
      const p = webUtils.getPathForFile(file);
      if (typeof p === 'string' && p.length > 0) {
        paths.push(p);
      }
    } catch {
      // Oggetto non valido o File non basato su disco: viene ignorato.
    }
  }
  return paths;
}

/** Normalizza il payload dei canali selection:*: solo grantId (stringhe), modalita' e nome cartella. */
function toSelectionPayload(payload) {
  const input = payload && typeof payload === 'object' ? payload : {};
  const out = {
    projectGrantId: typeof input.projectGrantId === 'string' ? input.projectGrantId : '',
    selectionJsonGrantId: typeof input.selectionJsonGrantId === 'string' ? input.selectionJsonGrantId : '',
    sourceGrants: Array.isArray(input.sourceGrants) ? input.sourceGrants.map(String) : []
  };
  if (typeof input.destinationGrantId === 'string') out.destinationGrantId = input.destinationGrantId;
  if (typeof input.mode === 'string') out.mode = input.mode;
  if (typeof input.folderName === 'string') out.folderName = input.folderName;
  return out;
}

/** Solo i campi delle impostazioni modificabili dal renderer. */
function toSettingsPatch(patch) {
  const input = patch && typeof patch === 'object' ? patch : {};
  const out = {};
  if (typeof input.studioName === 'string') out.studioName = input.studioName;
  if (typeof input.defaultSoftLimit === 'number' && Number.isFinite(input.defaultSoftLimit)) {
    out.defaultSoftLimit = input.defaultSoftLimit;
  }
  if (typeof input.watermarkEnabled === 'boolean') out.watermarkEnabled = input.watermarkEnabled;
  if (typeof input.watermarkOpacity === 'number' && Number.isFinite(input.watermarkOpacity)) {
    out.watermarkOpacity = input.watermarkOpacity;
  }
  if (typeof input.defaultSortMode === 'string') out.defaultSortMode = input.defaultSortMode;
  return out;
}

// Superficie esposta al renderer: solo funzioni esplicite, mai ipcRenderer grezzo.
// Nessuna funzione restituisce o accetta percorsi del filesystem scritti dal Renderer.
contextBridge.exposeInMainWorld('selectaApi', {
  healthCheck: () => ipcRenderer.invoke('system:healthCheck'),

  getLicenseStatus: () => ipcRenderer.invoke('license:getStatus'),

  activateLicenseCode: (code) => ipcRenderer.invoke('license:activateCode', { code: String(code) }),

  pickFolders: (multi = true) => ipcRenderer.invoke('dialog:pickFolder', { multi: Boolean(multi) }),

  pickFile: (kind) => ipcRenderer.invoke('dialog:pickFile', { kind: String(kind) }),

  registerDroppedFiles: async (fileList) => {
    const paths = extractPaths(fileList);
    if (paths.length === 0) {
      return [];
    }
    return ipcRenderer.invoke('grants:registerDropped', { paths });
  },

  scanProject: (sourceGrants, recursive = true) =>
    ipcRenderer.invoke('project:scan', {
      sourceGrants: Array.isArray(sourceGrants) ? sourceGrants.map(String) : [],
      recursive: Boolean(recursive)
    }),

  testProcessFirstShot: (payload) => {
    const input = payload && typeof payload === 'object' ? payload : {};
    const out = {
      sourceGrants: Array.isArray(input.sourceGrants) ? input.sourceGrants.map(String) : []
    };
    if (typeof input.logoGrantId === 'string' && input.logoGrantId.length > 0) {
      out.logoGrantId = input.logoGrantId;
    }
    if (typeof input.opacity === 'number' && Number.isFinite(input.opacity)) {
      out.opacity = input.opacity;
    }
    return ipcRenderer.invoke('image:testProcess', out);
  },

  generateGallery: (payload) => {
    const input = payload && typeof payload === 'object' ? payload : {};
    const out = {
      sourceGrants: Array.isArray(input.sourceGrants) ? input.sourceGrants.map(String) : [],
      outputGrantId: typeof input.outputGrantId === 'string' ? input.outputGrantId : ''
    };
    if (typeof input.title === 'string') out.title = input.title;
    if (typeof input.softLimit === 'number' && Number.isFinite(input.softLimit)) out.softLimit = input.softLimit;
    if (typeof input.logoGrantId === 'string' && input.logoGrantId.length > 0) out.logoGrantId = input.logoGrantId;
    if (typeof input.opacity === 'number' && Number.isFinite(input.opacity)) out.opacity = input.opacity;
    if (typeof input.watermarkEnabled === 'boolean') out.watermarkEnabled = input.watermarkEnabled;
    return ipcRenderer.invoke('job:generateGallery', out);
  },

  cancelJob: (jobId) => ipcRenderer.invoke('job:cancel', { jobId: String(jobId) }),

  // Restituisce la funzione di cleanup che rimuove il listener. Il callback riceve solo il payload.
  onJobProgress: (callback) => {
    if (typeof callback !== 'function') {
      throw new TypeError('callback richiesta');
    }
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('job:progress', listener);
    return () => ipcRenderer.removeListener('job:progress', listener);
  },

  reconcileSelection: (payload) => ipcRenderer.invoke('selection:reconcile', toSelectionPayload(payload)),

  exportSelectedFiles: (payload) => ipcRenderer.invoke('selection:exportFiles', toSelectionPayload(payload)),

  getSettings: () => ipcRenderer.invoke('settings:get'),

  saveSettings: (patch) => ipcRenderer.invoke('settings:save', toSettingsPatch(patch)),

  setStudioLogo: (logoGrantId) => ipcRenderer.invoke('settings:setLogo', { logoGrantId: String(logoGrantId) }),

  removeStudioLogo: () => ipcRenderer.invoke('settings:removeLogo'),

  getStudioLogoPreview: () => ipcRenderer.invoke('settings:getLogoPreview'),

  inspectProject: (projectGrantId) =>
    ipcRenderer.invoke('project:inspectExisting', { projectGrantId: String(projectGrantId) }),

  revealFolder: (grantId, options) => {
    const out = { grantId: String(grantId) };
    if (options && options.child === 'provini') out.child = 'provini';
    return ipcRenderer.invoke('shell:revealFolder', out);
  }
});