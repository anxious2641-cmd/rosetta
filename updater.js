// Installs new versions of Rosetta. Only updates signed with the publisher's
// private key are accepted, because an update can run code on this computer.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const publisherKey = path.join(os.homedir(), '.rosetta-publisher', 'private.pem');
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
// Plain file names only, so an update can't write outside the app folder or swap the key.
const allowed = name => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name) && name.toLowerCase() !== 'update-config.json';

async function download(url, wait = 20000) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(wait) });
  if (!response.ok) throw new Error(url + ' answered ' + response.status);
  return Buffer.from(await response.arrayBuffer());
}

const read = (file, fallback) => { try { return fs.readFileSync(file, 'utf8'); } catch { return fallback; } };

// Returns true if a new version was installed.
async function update(dir) {
  const config = JSON.parse(read(path.join(dir, 'update-config.json'), 'null'));
  if (!config) return false;

  const manifest = JSON.parse(await download(config.url + 'update.json', 5000));
  const payload = Buffer.from(manifest.payload, 'base64');
  if (!crypto.verify(null, payload, config.publicKey, Buffer.from(manifest.signature, 'base64'))) {
    throw new Error('The update is not signed by the publisher.');
  }
  const { version, files } = JSON.parse(payload);
  const versionFile = path.join(dir, 'installed-version.txt');
  // Never go back to an older version.
  if (!(version > Number(read(versionFile, '0')))) return false;

  // Download and check everything before touching the app.
  const changed = [];
  for (const [name, hash] of Object.entries(files)) {
    if (!allowed(name)) throw new Error('Unexpected file in update: ' + name);
    const target = path.join(dir, name);
    let old = null;
    try { old = fs.readFileSync(target); } catch {}
    if (old && sha256(old) === hash) continue;
    const data = await download(config.url + name);
    if (sha256(data) !== hash) throw new Error(name + ' did not arrive intact. It will be tried again.');
    changed.push({ target, data, old });
  }

  try {
    for (const file of changed) fs.writeFileSync(file.target, file.data);
  } catch (error) {
    for (const file of changed) if (file.old) fs.writeFileSync(file.target, file.old);
    throw error;
  }
  fs.writeFileSync(versionFile, String(version));
  return changed.length > 0;
}

module.exports = { update, publisherKey, allowed, sha256 };
