const { app, BrowserWindow, ipcMain, session, shell, systemPreferences } = require('electron');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const path = require('path');
const { update, publisherKey, sha256, badgeStore } = require('./updater');
// How long the seal takes to do its entrance in splash.html.
const SPLASH_TIME = 3500;
const wait = ms => new Promise(done => setTimeout(done, ms));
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

// Up to three accounts. The first uses the app's normal storage, so existing data stays.
const accountsFile = () => path.join(app.getPath('userData'), 'accounts.json');
const partitionFor = slot => slot === 1 ? '' : 'persist:account' + slot;
function readAccounts() {
  try {
    const saved = JSON.parse(fs.readFileSync(accountsFile(), 'utf8'));
    const slots = saved.slots.filter(a => [1, 2, 3].includes(a.slot));
    if (slots.some(a => a.slot === saved.active)) return { active: saved.active, slots };
  } catch {}
  return { active: 1, slots: [{ slot: 1, name: '' }] };
}
const writeAccounts = accounts => fs.writeFileSync(accountsFile(), JSON.stringify(accounts));

function restart() {
  session.defaultSession.flushStorageData();
  app.relaunch();
  app.quit();
}
ipcMain.handle('accounts', () => readAccounts());
ipcMain.on('name-account', (event, name) => {
  const accounts = readAccounts();
  const mine = accounts.slots.find(a => a.slot === accounts.active);
  mine.name = String(name).slice(0, 30);
  writeAccounts(accounts);
});
ipcMain.on('add-account', event => {
  const accounts = readAccounts();
  const slot = [2, 3].find(n => !accounts.slots.some(a => a.slot === n));
  if (!slot) return;
  accounts.slots.push({ slot, name: '' });
  accounts.active = slot;
  writeAccounts(accounts);
  event.sender.session.flushStorageData();
  restart();
});
ipcMain.on('switch-account', (event, slot) => {
  const accounts = readAccounts();
  if (slot === accounts.active || !accounts.slots.some(a => a.slot === slot)) return;
  accounts.active = slot;
  writeAccounts(accounts);
  event.sender.session.flushStorageData();
  restart();
});
ipcMain.handle('remove-account', async (event, slot) => {
  const accounts = readAccounts();
  if (slot === 1 || slot === accounts.active || ![2, 3].includes(slot)) return;
  await session.fromPartition(partitionFor(slot)).clearStorageData();
  accounts.slots = accounts.slots.filter(a => a.slot !== slot);
  writeAccounts(accounts);
});

// Badges. Anyone can pass them on; only the publisher's computer can sign new ones.
const badges = badgeStore(__dirname, app.getPath('userData'));
ipcMain.handle('read-badges', () => badges.read());
ipcMain.handle('offer-badges', (event, signed) => badges.offer(signed));
ipcMain.handle('is-publisher', () => fs.existsSync(publisherKey));
ipcMain.handle('save-badges', (event, book) => {
  try { return badges.save(book); } catch { return null; }
});
// Bans. The device id lets a ban cover every account on a computer; only a hash of it is sent.
ipcMain.handle('device-id', () => {
  let id = os.hostname() + '|' + os.homedir();
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true });
      id = out.match(/MachineGuid\s+REG_SZ\s+(\S+)/)[1];
    } catch {}
  }
  return sha256('rosetta-device:' + id);
});
// Proves to the ban service that this is the publisher's computer.
ipcMain.handle('owner-sign', (event, data) => {
  if (typeof data !== 'string' || data.length > 2000 || !fs.existsSync(publisherKey)) return null;
  return crypto.sign(null, Buffer.from('admin:' + data), fs.readFileSync(publisherKey)).toString('base64');
});
// What changed in each version. publish.js keeps changelog.json up to date.
ipcMain.handle('changelog', () => {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'changelog.json'), 'utf8')); } catch { return null; }
});
ipcMain.handle('version', () => {
  try { return Number(fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8')) || 0; } catch { return 0; }
});

app.whenReady().then(async () => {
  if (process.platform === 'win32' && !app.isPackaged) nameForWindows();
  const partition = partitionFor(readAccounts().active);
  const storage = partition ? session.fromPartition(partition) : session.defaultSession;
  // Allow the microphone only; deny every other permission.
  storage.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'speaker-selection' || permission === 'fullscreen') return callback(true);  // full screen is for videos
    callback(permission === 'media' && !(details.mediaTypes || []).includes('video'));
  });
  if (process.platform === 'darwin') await systemPreferences.askForMediaAccess('microphone');

  // On Windows the app draws its own top bar so it can follow the theme.
  const ownBar = process.platform === 'win32';
  const win = new BrowserWindow({ width: 960, height: 640, autoHideMenuBar: true, icon, backgroundColor: '#121214',
    ...(ownBar && { titleBarStyle: 'hidden', titleBarOverlay: { color: '#121214', symbolColor: '#abacb2', height: 32 } }),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false, ...(partition && { partition }) } });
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
  const flush = () => storage.flushStorageData();
  setInterval(flush, 1000);
  win.on('close', flush);

  // The seal goes first. Nothing of the app loads until it has finished.
  const seal = win.loadFile('splash.html').then(() => wait(SPLASH_TIME)).catch(() => {});
  const updated = await checkForUpdate();
  if (win.isDestroyed()) return;
  // A new version restarts the app before any of it loads.
  if (updated) {
    app.relaunch();
    return app.exit();
  }
  // Updates found while you're using the app take effect the next time you open it.
  setInterval(checkForUpdate, 30 * 60 * 1000);
  await seal;
  if (win.isDestroyed()) return;
  await win.webContents.executeJavaScript("document.body.classList.add('leaving')").catch(() => {});
  await wait(250);
  if (win.isDestroyed()) return;
  await win.loadFile('index.html');
  if (win.isMinimized()) win.webContents.send('minimized', true);
});

app.on('window-all-closed', () => app.quit());
