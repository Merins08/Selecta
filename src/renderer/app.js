'use strict';

const btn = document.getElementById('btn-test');
const output = document.getElementById('output');

function setOutput(text, state) {
  output.textContent = text;
  output.className = state || '';
}

async function runHealthCheck() {
  btn.disabled = true;
  setOutput('Verifica in corso…', 'loading');

  try {
    if (!window.selectaApi || typeof window.selectaApi.healthCheck !== 'function') {
      throw new Error('Bridge selectaApi non disponibile: controllare il preload.');
    }

    const result = await window.selectaApi.healthCheck();
    setOutput(JSON.stringify(result, null, 2), result && result.ok ? 'ok' : 'error');
  } catch (err) {
    setOutput(`Errore di comunicazione IPC:\n${err && err.message ? err.message : String(err)}`, 'error');
  } finally {
    btn.disabled = false;
  }
}

btn.addEventListener('click', runHealthCheck);