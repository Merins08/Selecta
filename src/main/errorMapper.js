'use strict';

const DEFAULT_CODE = 'INTERNAL_ERROR';
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

const GRANT_MESSAGE = 'L\'accesso alla cartella o al file non è più valido. Selezionalo di nuovo.';

/**
 * Catalogo: codice -> [messaggio per l'utente, recuperabile].
 * I messaggi non contengono mai percorsi, nomi di file o dati personali.
 */
const CATALOG = {
  // Controlli preventivi e spazio
  SOURCE_OUTPUT_OVERLAP: [
    'La cartella di destinazione coincide con una cartella sorgente, oppure la contiene o ne è contenuta. Scegli una cartella separata, così non si scrive mai sulle schede del cliente.',
    true
  ],
  INSUFFICIENT_DISK_SPACE: [
    (err) => {
      const need = err && Number.isFinite(err.requiredMB) ? err.requiredMB : null;
      const free = err && Number.isFinite(err.availableMB) ? err.availableMB : null;
      return need !== null && free !== null
        ? `Spazio su disco insufficiente: servono circa ${need} MB, ne sono disponibili ${free} MB. Libera spazio o scegli un altro disco.`
        : 'Spazio su disco insufficiente. Libera spazio o scegli un altro disco.';
    },
    true
  ],
  OUTPUT_NOT_WRITABLE: ['La cartella di destinazione non è scrivibile. Scegline un\'altra o controlla i permessi.', true],

  // Immagini e anteprime
  PREVIEW_UNAVAILABLE: ['Questo file RAW non contiene una preview utilizzabile: lo scatto è stato saltato.', true],
  SOURCE_FILE_UNREADABLE: ['Un file sorgente non è leggibile: lo scatto è stato saltato.', true],
  IMAGE_PROCESS_FAILED: ['Un\'immagine è danneggiata o in un formato non elaborabile: lo scatto è stato saltato.', true],
  PROCESS_FAILED: ['L\'elaborazione di uno scatto non è riuscita: è stato saltato.', true],
  PROCESS_RESULT_INVALID: ['L\'elaborazione di uno scatto ha dato un risultato non valido: è stato saltato.', true],
  INVALID_ORIENTATION: ['Un\'immagine ha un orientamento non riconosciuto: lo scatto è stato saltato.', true],
  WATERMARK_INVALID: ['Il logo del watermark non è valido. Scegli un\'altra immagine oppure disattiva il watermark.', true],
  INVALID_OPTIONS: ['Le opzioni di elaborazione non sono valide.', false],
  NO_PROCESSABLE_SHOT: ['Nessuno scatto delle cartelle scelte ha una preview utilizzabile.', true],
  NO_SHOTS_FOUND: ['Non sono stati trovati scatti nelle cartelle selezionate.', true],

  // Logo e impostazioni
  INVALID_LOGO: ['Il logo del progetto deve essere un file PNG valido.', true],
  LOGO_INVALID: ['Il file scelto non è un\'immagine valida. Usa un PNG, un JPG o un WebP.', true],
  LOGO_TOO_LARGE: ['Il logo supera i 10 MB. Scegli un\'immagine più leggera.', true],
  LOGO_WRITE_FAILED: ['Non è stato possibile salvare il logo su questo computer.', true],
  SETTINGS_WRITE_FAILED: ['Non è stato possibile salvare le impostazioni su questo computer.', true],
  SETTINGS_CORRUPT: ['Il file delle impostazioni era danneggiato: sono stati ripristinati i valori predefiniti.', true],
  SETTINGS_UNAVAILABLE: ['Le impostazioni dello studio non sono disponibili. Riavvia Selecta.', false],
  INVALID_SETTINGS: ['Alcuni valori delle impostazioni non sono validi.', true],

  // Autorizzazioni
  GRANT_NOT_FOUND: [GRANT_MESSAGE, true],
  GRANT_EXPIRED: [GRANT_MESSAGE, true],
  INVALID_GRANT: [GRANT_MESSAGE, true],
  INVALID_PATH: [GRANT_MESSAGE, true],
  INVALID_GRANT_KIND: ['L\'elemento scelto non è del tipo richiesto (cartella o file). Selezionalo di nuovo.', true],
  LICENSE_REQUIRED: ['Per creare nuove gallerie è necessaria una licenza Selecta attiva. Inserisci un codice di attivazione.', true],
  LICENSE_EXPIRED: ['La licenza è scaduta da oltre 7 giorni. Inserisci un codice di rinnovo per creare nuove gallerie.', true],
  INVALID_LICENSE_CODE: ['Il codice di licenza non è valido o la firma non è corretta.', true],
  CODE_ALREADY_REDEEMED: ['Questo codice è già stato utilizzato su questo computer.', true],
  CLOCK_ROLLBACK_DETECTED: ['La data del computer risulta precedente all’ultimo controllo della licenza. Correggi la data e riavvia Selecta.', true],
  LICENSE_KEY_NOT_CONFIGURED: ['La chiave pubblica di licenza non è configurata in questa versione di Selecta.', false],

  // Selezione cliente e smistamento
  PROJECT_MISMATCH: ['Il file di selezione appartiene a un altro progetto. Controlla di aver scelto il file giusto.', true],
  INVALID_SELECTION_FILE: ['Il file di selezione deve avere estensione .json.', true],
  SELECTION_TOO_LARGE: ['Il file di selezione supera i 5 MB: non sembra una selezione valida.', true],
  SELECTION_INVALID_JSON: ['Il file di selezione non è un JSON valido.', true],
  SELECTION_INVALID: ['Il file di selezione non ha il formato atteso.', true],
  SELECTION_VERSION_UNSUPPORTED: ['La versione del file di selezione non è supportata da questa versione di Selecta.', false],
  SELECTION_UNREADABLE: ['Impossibile leggere il file di selezione.', true],
  NOTHING_TO_COPY: ['Non ci sono file da copiare: collega le cartelle sorgente corrette e riprova.', true],
  DESTINATION_INSIDE_SOURCE: ['La destinazione non può trovarsi dentro una cartella sorgente.', true],
  DESTINATION_UNREADABLE: ['La cartella di destinazione non è leggibile.', true],
  DESTINATION_NOT_DIRECTORY: ['La destinazione scelta non è una cartella.', true],
  DESTINATION_NOT_WRITABLE: ['La cartella di destinazione non è scrivibile.', true],
  INVALID_MODE: ['Modalità di organizzazione non valida.', false],
  INVALID_RECONCILIATION: ['I dati della verifica non sono validi: ripeti la verifica.', true],
  EXPORT_DIR_FAILED: ['Non è stato possibile creare la cartella di esportazione.', true],
  COPY_SIZE_MISMATCH: ['Una copia è risultata incompleta ed è stata scartata. Riprova.', true],
  COPY_FAILED: ['La copia di un file non è riuscita.', true],
  COLLISION_UNRESOLVABLE: ['Non è stato possibile assegnare un nome univoco a un file.', false],
  EXPORT_ALREADY_RUNNING: ['Una copia è già in corso. Attendi che termini.', true],

  // Progetto e manifest
  MANIFEST_NOT_FOUND: ['In questa cartella non c\'è un progetto Selecta: manca il manifest nella cartella .provini.', true],
  MANIFEST_CORRUPT: ['Il manifest del progetto è danneggiato.', false],
  MANIFEST_INVALID: ['Il manifest del progetto non è valido.', false],
  MANIFEST_VERSION_UNSUPPORTED: ['Il progetto è stato creato con una versione di Selecta non supportata.', false],
  MANIFEST_READ_FAILED: ['Impossibile leggere il manifest del progetto.', true],
  MANIFEST_WRITE_FAILED: ['Impossibile salvare il manifest del progetto. Controlla lo spazio e i permessi.', true],
  MANIFEST_ABSOLUTE_PATH: ['Il manifest contiene percorsi non portabili.', false],
  MANIFEST_PATH_TRAVERSAL: ['Il manifest contiene percorsi non validi.', false],

  // Galleria
  GALLERY_BUILD_FAILED: ['Le foto sono pronte ma non è stato possibile creare la pagina index.html.', true],
  GALLERY_NO_SHOTS: ['Nessuno scatto utilizzabile per creare la galleria.', true],
  GALLERY_WRITE_FAILED: ['Impossibile scrivere la pagina index.html. Controlla lo spazio e i permessi.', true],
  GALLERY_TEMPLATE_UNREADABLE: ['Il modello della galleria non è leggibile: reinstalla Selecta.', false],
  GALLERY_TEMPLATE_INVALID: ['Il modello della galleria non è valido: reinstalla Selecta.', false],
  GALLERY_INVALID_MANIFEST: ['I dati del progetto non sono validi per creare la galleria.', false],
  GALLERY_INVALID_INPUT: ['Richiesta di creazione galleria non valida.', false],

  // Job e scansione
  JOB_ALREADY_RUNNING: ['Una generazione è già in corso. Attendi che termini.', true],
  JOB_INVALID_INPUT: ['Richiesta di generazione non valida.', false],
  OUTPUT_DIR_FAILED: ['Non è stato possibile preparare la cartella di output.', true],
  OUTPUT_PROMOTE_FAILED: ['Non è stato possibile completare la cartella di output. I file precedenti sono rimasti intatti.', true],
  SOURCE_UNREADABLE: ['Una cartella sorgente non è leggibile: la scheda potrebbe essere stata scollegata.', true],
  SOURCE_NOT_DIRECTORY: ['Una sorgente scelta non è una cartella.', true],
  INVALID_SOURCES: ['Le cartelle sorgente non sono valide.', true],
  DUPLICATE_SOURCE_ID: ['Due sorgenti hanno lo stesso identificativo: rinomina una delle cartelle.', true],
  SCAN_ABORTED: ['La scansione è stata interrotta.', true],
  SHOT_ID_COLLISION: ['Due scatti hanno lo stesso identificativo: rinomina una delle cartelle sorgente.', false],
  FOLDER_UNREADABLE: ['La cartella non è più disponibile o non è leggibile.', true],
  FOLDER_NOT_DIRECTORY: ['L\'elemento scelto non è una cartella.', true],

  // Generici e di sistema
  INVALID_PAYLOAD: ['Richiesta non valida.', false],
  INVALID_INPUT: ['Richiesta non valida.', false],
  UNTRUSTED_SENDER: ['Richiesta non autorizzata.', false],
  OPEN_FAILED: ['Non è stato possibile aprire la cartella.', true],
  ENOENT: ['File o cartella non trovati: potrebbero essere stati spostati o la scheda è stata scollegata.', true],
  EACCES: ['Permessi insufficienti per leggere o scrivere in questa posizione.', true],
  EPERM: ['Operazione non consentita dal sistema in questa posizione.', true],
  ENOSPC: ['Lo spazio sul disco è esaurito. Libera spazio e riprova.', true],
  EBUSY: ['Il file è in uso da un altro programma. Chiudilo e riprova.', true],
  [DEFAULT_CODE]: ['Si è verificato un errore imprevisto. Riprova; se il problema continua riavvia Selecta.', false]
};

const KNOWN_CODES = Object.keys(CATALOG);

function extractCode(input) {
  const candidate = typeof input === 'string' ? input : input && typeof input.code === 'string' ? input.code : '';
  return CODE_PATTERN.test(candidate) && Object.hasOwn(CATALOG, candidate) ? candidate : DEFAULT_CODE;
}

/**
 * Traduce un errore (o un codice) in un messaggio chiaro per l'interfaccia.
 * Usa SOLO il codice (e, per lo spazio su disco, i MB): il testo originale dell'errore,
 * che potrebbe contenere percorsi, viene sempre ignorato.
 * @param {Error | { code?: string } | string} input
 * @returns {{ code: string, userMessage: string, recoverable: boolean }}
 */
function mapErrorToUser(input) {
  const code = extractCode(input);
  const [message, recoverable] = CATALOG[code];
  const userMessage = typeof message === 'function' ? message(input) : message;
  return { code, userMessage, recoverable };
}

module.exports = { mapErrorToUser, KNOWN_CODES };