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

// ---------- badges ----------
// Signed with the publisher's key, so they can safely be passed from app to app.
// Only the publisher can make ones that other people will accept.
const json = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

function badgeStore(dir, dataDir) {
  const shipped = path.join(dir, 'badges.json');               // arrives with updates
  const received = path.join(dataDir, 'badges-received.json');  // arrives from other people

  // Returns { book, signed, time } if the signature is the publisher's, or null.
  function open(signed) {
    try {
      const config = json(path.join(dir, 'update-config.json'));
      if (!config || String(signed.payload).length > 300000) return null;
      const payload = Buffer.from(signed.payload, 'base64');
      if (!crypto.verify(null, Buffer.concat([Buffer.from('badges:'), payload]), config.publicKey, Buffer.from(signed.signature, 'base64'))) return null;
      const { time, badges, given } = JSON.parse(payload);
      return { time, book: { badges, given }, signed: { payload: signed.payload, signature: signed.signature } };
    } catch {
      return null;
    }
  }

  function save(book) {
    if (!fs.existsSync(publisherKey)) return null;
    const payload = Buffer.from(JSON.stringify({ time: Date.now(), badges: book.badges, given: book.given }));
    const signature = crypto.sign(null, Buffer.concat([Buffer.from('badges:'), payload]), fs.readFileSync(publisherKey));
    const signed = { payload: payload.toString('base64'), signature: signature.toString('base64') };
    fs.writeFileSync(shipped, JSON.stringify(signed));
    return open(signed);
  }

  // The newest badge list this computer has.
  function read() {
    const found = [open(json(shipped)), open(json(received))].filter(Boolean).sort((a, b) => b.time - a.time);
    if (found[0]) return found[0];
    // Badges made before they were signed: the publisher's app signs them now.
    const old = json(shipped);
    return old?.badges?.length ? save(old) : null;
  }

  // A list from someone else. Kept only if it's genuine and newer than ours.
  function offer(signed) {
    const theirs = open(signed);
    if (!theirs || theirs.time <= (read()?.time || 0)) return null;
    fs.writeFileSync(received, JSON.stringify(theirs.signed));
    return theirs;
  }

  return { read, save, offer };
}

module.exports = { update, publisherKey, allowed, sha256, badgeStore };
