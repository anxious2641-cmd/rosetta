const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('rosetta', {
  ownBar: process.platform === 'win32',
  titleBar: (color, symbolColor) => ipcRenderer.send('title-bar', color, symbolColor),
  accounts: () => ipcRenderer.invoke('accounts'),
  nameAccount: name => ipcRenderer.send('name-account', name),
  addAccount: () => ipcRenderer.send('add-account'),
  switchAccount: slot => ipcRenderer.send('switch-account', slot),
  removeAccount: slot => ipcRenderer.invoke('remove-account', slot),
  readBadges: () => ipcRenderer.invoke('read-badges'),
  offerBadges: signed => ipcRenderer.invoke('offer-badges', signed),
  deviceId: () => ipcRenderer.invoke('device-id'),
  ownerSign: data => ipcRenderer.invoke('owner-sign', data),
  version: () => ipcRenderer.invoke('version'),
  changelog: () => ipcRenderer.invoke('changelog'),
  isPublisher: () => ipcRenderer.invoke('is-publisher'),
  saveBadges: book => ipcRenderer.invoke('save-badges', book),
  onMinimized: callback => ipcRenderer.on('minimized', (event, minimized) => callback(minimized)),
});
