const { app, BrowserWindow, ipcMain, session, shell, systemPreferences } = require('electron');
const fs = require('fs');
const path = require('path');
const { update, publisherKey } = require('./updater');
const icon = path.join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png');
app.setAppUserModelId('rosetta.app');  // lets Windows show this app's own taskbar icon

// Two copies running at once fight over the same cache files, so allow only one.
if (!app.requestSingleInstanceLock()) app.exit();
app.on('second-instance', () => {
  const [win] = BrowserWindow.getAllWindows();
  if (win) { win.restore(); win.focus(); }
});
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');

// Windows takes the name and icon for the taskbar from a Start menu shortcut with the
// same app id. Without one it shows "Electron".
function nameForWindows() {
  const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Rosetta.lnk');
  try {
    shell.writeShortcutLink(link, fs.existsSync(link) ? 'replace' : 'create', {
      target: process.execPath, args: `"${__dirname}"`, cwd: __dirname,
      icon, iconIndex: 0, appUserModelId: 'rosetta.app', description: 'Rosetta',
    });
  } catch (error) {
    console.error('Could not create the Start menu shortcut:', error.message);
  }
}

// The publisher's own copy is never overwritten. Without internet this just gives up.
async function checkForUpdate() {
  if (fs.existsSync(publisherKey)) return false;
  try {
    return await update(__dirname);
  } catch (error) {
    console.error('Update check failed:', error.message);
    return false;
  }
}

app.whenReady().then(async () => {
  // A new version restarts the app before the window opens.
  if (await checkForUpdate()) {
    app.relaunch();
    return app.exit();
  }
  // Updates found while you're using the app take effect the next time you open it.
  setInterval(checkForUpdate, 30 * 60 * 1000);
  if (process.platform === 'win32' && !app.isPackaged) nameForWindows();
  // Allow the microphone only; deny every other permission.
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'speaker-selection') return callback(true);
    callback(permission === 'media' && !(details.mediaTypes || []).includes('video'));
  });
  if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');

  // On Windows the app draws its own top bar so it can follow the theme.
  const ownBar = process.platform === 'win32';
  const win = new BrowserWindow({ width: 420, height: 560, autoHideMenuBar: true, icon,
    ...(ownBar && { titleBarStyle: 'hidden', titleBarOverlay: { color: '#1a1a1d', symbolColor: '#dddddd', height: 32 } }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false } });
  ipcMain.on('title-bar', (event, color, symbolColor) => {
    const hex = /^#[0-9a-f]{6}$/i;
    if (ownBar && hex.test(color) && hex.test(symbolColor)) win.setTitleBarOverlay({ color, symbolColor, height: 32 });
  });
  win.on('minimize', () => win.webContents.send('minimized', true));
  win.on('restore', () => win.webContents.send('minimized', false));
  if (process.platform === 'win32') {
    // Also used when you pin it to the taskbar, so the pin reopens Rosetta.
    win.setAppDetails({ appId: 'rosetta.app', appIconPath: icon, appIconIndex: 0,
      relaunchCommand: app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${__dirname}"`, relaunchDisplayName: 'Rosetta' });
  }
  win.loadFile('index.html');
  const flush = () => session.defaultSession.flushStorageData();
  setInterval(flush, 1000);
  win.on('close', flush);
});

app.on('window-all-closed', () => app.quit());
