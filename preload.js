const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('rosetta', {
  ownBar: process.platform === 'win32',
  titleBar: (color, symbolColor) => ipcRenderer.send('title-bar', color, symbolColor),
  onMinimized: callback => ipcRenderer.on('minimized', (event, minimized) => callback(minimized)),
});
