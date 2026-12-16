process.env.UV_THREADPOOL_SIZE = '8';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { app, BrowserWindow, Menu, ipcMain, dialog, session } = require('electron');
const sharp = require('sharp');
const { exiftool } = require('exiftool-vendored');
const { GrantRegistry } = require('./grantRegistry');
const { SafeLogger } = require('./logger');
const { registerIpcHandlers } = require('./ipcHandlers');
const { cleanupOrphanTempFiles } = require('./preflightGuard');
const { parseSelfTestArgs, runSelfTest } = require('./selfTest');

// Configurazione globale di sharp (regole di progetto): niente cache, concorrenza limitata.
sharp.cache(false);
sharp.concurrency(2);

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:";
const APP_USER_MODEL_ID = 'it.selecta.desktop';

let mainWindow = null;
let logger = null;
const grantRegistry = new GrantRegistry();
let shutdownStarted = false;

// Contatore delle operazioni pesanti in corso (generazione galleria, copia degli originali).
let activeJobs = 0;
const jobActivity = {
  begin() {
    activeJobs += 1;
  },
  end() {
    activeJobs = Math.max(0, activeJobs - 1);
  }
};

function hasActiveJob() {
  return activeJobs > 0;
}

/**
 * Icona della finestra. In sviluppo sta in <progetto>/build; nella build pacchettizzata viene
 * copiata in resources/ (extraResources) perche' la cartella build non entra in app.asar.
 * Se nessun file esiste si usa l'icona predefinita di Electron.
 */
async function resolveWindowIcon() {
  const fileName = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, fileName), path.join(app.getAppPath(), 'build', fileName)]
    : [path.join(app.getAppPath(), 'build', fileName)];
  for (const candidate of candidates) {
    try {
      await fsp.access(candidate);
      return candidate;
    } catch {
      // Si prova il percorso successivo.
    }
  }
  return undefined;
}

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

async function createWindow() {
  const icon = await resolveWindowIcon();

  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#111215',
    title: 'Selecta',
    ...(icon ? { icon } : {}),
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

  // Chiusura accidentale durante una generazione o una copia: si chiede conferma.
  mainWindow.on('close', (event) => {
    if (!hasActiveJob() || shutdownStarted) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Continua operazione', 'Chiudi comunque'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: 'Operazione in corso',
      message: 'È in corso un\'operazione sui tuoi file.',
      detail:
        'Se chiudi ora l\'operazione verrà interrotta. I file originali non vengono mai modificati o eliminati, ma la galleria o la copia in corso resterà incompleta.'
    });
    if (choice === 0) {
      event.preventDefault();
    } else if (logger) {
      logger.warn('APP_CLOSE_DURING_JOB', { metrics: { activeJobs } });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // I grant non sopravvivono alla finestra che li ha ottenuti.
    grantRegistry.clear();
  });

  return mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
}

/**
 * Modalita' di autoverifica (nessuna finestra, nessun IPC):
 *   Selecta.exe --self-test --source <cartella>... --out <cartella> [--logo <file.png>]
 * Scrive selftest-report.json e termina con codice 0 (ok), 1 (verifica fallita) o 2 (argomenti non validi).
 */
function runSelfTestMode(args) {
  app.whenReady().then(async () => {
    let exitCode = 2;
    if (args.valid) {
      try {
        const report = await runSelfTest({
          sourceDirs: args.sources,
          outputDir: args.outputDir,
          logoPath: args.logoPath,
          isPackaged: app.isPackaged
        });
        exitCode = report.ok ? 0 : 1;
      } catch {
        exitCode = 1;
      }
    }
    try {
      await exiftool.end();
    } catch {
      // Il processo viene comunque terminato qui sotto.
    }
    app.exit(exitCode);
  });
}

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

const selfTestArgs = parseSelfTestArgs(process.argv);

if (selfTestArgs) {
  runSelfTestMode(selfTestArgs);
} else if (!app.requestSingleInstanceLock()) {
  // Istanza singola: evita due processi exiftool concorrenti e due logger sullo stesso file.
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
    const startedAt = Date.now();

    logger = new SafeLogger();
    await logger.init();

    // Residui di arresti anomali precedenti: .tmp di Selecta e cartelle temporanee di test.
    const cleanup = await cleanupOrphanTempFiles(app.getPath('userData'));
    if (cleanup.removed > 0) {
      logger.info('STARTUP_CLEANUP', { metrics: { removed: cleanup.removed } });
    }

    Menu.setApplicationMenu(null);
    installCsp();
    registerIpcHandlers({
      ipcMain,
      dialog,
      grantRegistry,
      logger,
      getWindow: () => mainWindow,
      jobActivity
    });

    try {
      await createWindow();
    } catch (err) {
      logger.error('WINDOW_LOAD_FAILED', { code: SafeLogger.codeOf(err) });
      app.quit();
      return;
    }

    logger.info('APP_READY', {
      durationMs: Date.now() - startedAt,
      metrics: {
        cpus: require('node:os').cpus().length,
        isPackaged: app.isPackaged,
        appVersion: app.getVersion()
      }
    });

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