'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Superficie esposta al renderer: solo funzioni esplicite, mai ipcRenderer grezzo.
contextBridge.exposeInMainWorld('selectaApi', {
  healthCheck: () => ipcRenderer.invoke('system:healthCheck')
});