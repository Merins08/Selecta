process.env.UV_THREADPOOL_SIZE = '8';

'use strict';

const path = require('node:path');
const { app, BrowserWindow, Menu, ipcMain, session } = require('electron');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');

// Configurazione globale di sharp (regole di progetto): niente cache, concorrenza limitata.
sharp.cache(false);
sharp.concurrency(2);

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:";

let mainWindow = null;
let exiftoolClosed = false;

/**
 * Imposta la Content-Security-Policy su ogni risposta della sessione.
 * Una <meta> CSP equivalente è presente anche in index.html come seconda barriera.
 */
function installCsp() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [CSP]
      }
    });
  });

  // Nessun permesso (camera, notifiche, geolocalizzazione...) è mai concesso al renderer.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#121417',
    title: 'Selecta',
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  // Blocca qualsiasi apertura di nuove finestre.
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Blocca qualsiasi navigazione: l'app è una single page locale.
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  return mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
}

/**
 * Health check dei moduli nativi. Non restituisce mai percorsi del filesystem
 * al renderer: in caso di errore invia solo un codice strutturato e un messaggio generico.
 */
function registerIpc() {
  ipcMain.handle('system:healthCheck', async () => {
    try {
      const sharpVersions = sharp.versions;
      if (!sharpVersions || typeof sharpVersions !== 'object') {
        return { ok: false, code: 'SHARP_UNAVAILABLE', message: 'Il modulo sharp non ha restituito le versioni.' };
      }

      let exiftoolVersion;
      try {
        exiftoolVersion = await exiftool.version();
      } catch (err) {
        return {
          ok: false,
          code: 'EXIFTOOL_UNAVAILABLE',
          message: 'exiftool-vendored non risponde.',
          detail: typeof err.code === 'string' ? err.code : null
        };
      }

      return {
        ok: true,
        electron: process.versions.electron,
        node: process.versions.node,
        sharp: sharpVersions,
        exiftool: exiftoolVersion,
        platform: process.platform
      };
    } catch (err) {
      return {
        ok: false,
        code: 'HEALTHCHECK_FAILED',
        message: 'Errore imprevisto durante la verifica dei moduli nativi.',
        detail: typeof err.code === 'string' ? err.code : null
      };
    }
  });
}

// Istanza singola: evita due processi exiftool concorrenti sugli stessi dati.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    installCsp();
    registerIpc();
    await createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  // Chiusura pulita di exiftool: will-quit è sincrono, quindi si blocca l'uscita,
  // si attende exiftool.end() e si rilancia app.quit() una sola volta.
  app.on('will-quit', (event) => {
    if (exiftoolClosed) return;
    event.preventDefault();
    exiftoolClosed = true;
    exiftool
      .end()
      .catch(() => {
        // Se la chiusura fallisce non si deve bloccare l'uscita dell'app.
      })
      .finally(() => {
        app.quit();
      });
  });
}