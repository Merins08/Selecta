process.env.UV_THREADPOOL_SIZE = '8';

const path = require('node:path');
const { app, BrowserWindow, Menu, ipcMain, dialog, session } = require('electron');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const { GrantRegistry } = require('./grantRegistry');
const { SafeLogger } = require('./logger');
const { registerIpcHandlers } = require('./ipcHandlers');

// Configurazione globale di sharp (regole di progetto): niente cache, concorrenza limitata.
sharp.cache(false);
sharp.concurrency(2);

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:";

let mainWindow = null;
let logger = null;
const grantRegistry = new GrantRegistry();
let shutdownStarted = false;

/**
 * Imposta la Content-Security-Policy su ogni risposta della sessione.
 * Una <meta> CSP equivalente e' presente anche in index.html come seconda barriera.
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

  // Nessun permesso (camera, notifiche, geolocalizzazione...) e' mai concesso al renderer.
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

  // Blocca qualsiasi navigazione: l'app e' una single page locale.
  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // I grant non sopravvivono alla finestra che li ha ottenuti.
    grantRegistry.clear();
  });

  return mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
}

// Istanza singola: evita due processi exiftool concorrenti e due logger sullo stesso file.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  process.on('unhandledRejection', (reason) => {
    if (logger) {
      logger.error('UNHANDLED_REJECTION', { code: SafeLogger.codeOf(reason) });
    }
  });

  app.whenReady().then(async () => {
    const elapsed = (() => {
      const t0 = Date.now();
      return () => Date.now() - t0;
    })();

    logger = new SafeLogger();
    await logger.init();

    Menu.setApplicationMenu(null);
    installCsp();
    registerIpcHandlers({
      ipcMain,
      dialog,
      grantRegistry,
      logger,
      getWindow: () => mainWindow
    });

    try {
      await createWindow();
    } catch (err) {
      logger.error('WINDOW_LOAD_FAILED', { code: SafeLogger.codeOf(err) });
      app.quit();
      return;
    }

    logger.info('APP_READY', { durationMs: elapsed(), metrics: { cpus: require('node:os').cpus().length } });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow().catch((err) => {
          logger.error('WINDOW_LOAD_FAILED', { code: SafeLogger.codeOf(err) });
        });
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });

  // Chiusura pulita: will-quit e' sincrono, quindi si blocca l'uscita, si svuotano
  // log ed exiftool in modo asincrono e si rilancia app.quit() una sola volta.
  app.on('will-quit', (event) => {
    if (shutdownStarted) return;
    event.preventDefault();
    shutdownStarted = true;
    grantRegistry.clear();

    (async () => {
      try {
        if (logger) {
          logger.info('APP_QUIT');
          await logger.flush();
        }
      } catch {
        // Il logging non deve mai impedire la chiusura.
      }
      try {
        await exiftool.end();
      } catch (err) {
        if (logger) {
          logger.warn('EXIFTOOL_END_FAILED', { code: SafeLogger.codeOf(err) });
          await logger.flush();
        }
      }
      app.quit();
    })();
  });
}