// Bans and the admin panel. Loaded before the rest of the app, so a banned copy never connects.
const stored = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const keep = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} };

const lockedOut = stored('rosetta-banned', null);
let bannedKeys = new Set(stored('rosetta-bans', []));
const isBanned = key => !!key && bannedKeys.has(key);
let staffKeys = new Set(stored('rosetta-staff', []));
const isStaff = key => !!key && staffKeys.has(key);
let myRole = '';  // '', 'admin' or 'owner'

if (lockedOut) {
  // Nothing can connect: no servers, friends or calls.
  window.Peer = class { on() {} destroy() {} reconnect() {} call() {} connect() { return { on() {}, send() {}, close() {} }; } };
}

async function signedAsk(path, message) {
  await identity;
  const data = JSON.stringify({ action: path, time: Date.now(), ...message });
  const sig = await crypto.subtle.sign(signing, me.privateKey, new TextEncoder().encode(data));
  const ownerSig = await window.rosetta?.ownerSign?.(data);  // only the publisher's computer has this
  return askNames('/' + path, { data, ...me.pub, sig: btoa(String.fromCharCode(...new Uint8Array(sig))), ...(ownerSig && { ownerSig }) });
}

// Disconnects anyone who has been banned. Friendships are kept, so an unban restores them.
function dropBanned() {
  for (const [key, conn] of links) if (isBanned(key)) { if (pm?.key === key) endCall(); conn.close(); }
  for (const [id, member] of members) if (member.profile && isBanned(keyFor(member.profile))) member.conn.close();
}

let checking = false;
async function checkBans() {
  if (!NAME_SERVER || checking) return;
  checking = true;
  try {
    const { keys, staff } = await askNames('/bans');
    if (Array.isArray(staff) && staff.join() !== [...staffKeys].join()) {
      staffKeys = new Set(staff);
      keep('rosetta-staff', staff);
      identity.then(renderMe);
      render();
    }
    if (Array.isArray(keys)) {
      bannedKeys = new Set(keys);
      keep('rosetta-bans', keys);
    }
    const mine = await signedAsk('check', { device: await window.rosetta?.deviceId?.() });
    if (mine.banned !== !!lockedOut) {
      keep('rosetta-banned', mine.banned ? { reason: String(mine.reason || '') } : null);
      return location.reload();
    }
    myRole = mine.role || '';
    showAdminButton();
    dropBanned();
  } catch {}  // offline, or the service isn't updated yet: keep what we knew
  checking = false;
}

async function showAdminButton() {
  $('admin-button').hidden = !(myRole || await window.rosetta?.isPublisher?.());
}

async function manageBans(task, extra) {
  const note = $('admin-note');
  note.textContent = 'Working...';
  try {
    const result = await signedAsk('admin', { task, ...extra });
    note.textContent = result.error || '';
    myRole = result.role;
    renderAdmin(result);
    if (task !== 'list') checkBans();
    return !result.error;
  } catch (error) {
    note.textContent = String(error.message).endsWith('404') ? 'Update your Cloudflare Worker with the new names-worker.js first.'
      : String(error.message).endsWith('403') ? 'You are not an admin.' : 'Could not reach the ban service. Try again.';
    return false;
  }
}

function renderAdmin({ bans = [], admins = [], role }) {
  const row = (text, label, task, target) => {
    const line = el('div', '', 'row');
    line.append(el('span', text), el('button', label, 'del', () => manageBans(task, { target })));
    return line;
  };
  $('ban-list').replaceChildren(...bans.map(b =>
    row((b.username ? '@' + b.username : 'Another account') + (b.reason ? ' (' + b.reason + ')' : ''), 'Unban', 'unban', b.key)));
  if (!bans.length) $('ban-list').append(el('div', 'Nobody is banned.', 'dim'));
  $('admin-owner').hidden = role !== 'owner';
  $('admin-list').replaceChildren(...admins.map(a => row('@' + a.username, 'Remove', 'revoke', a.key)));
  if (!admins.length) $('admin-list').append(el('div', 'Only you.', 'dim'));
}

window.addEventListener('load', () => {
  if (lockedOut) {
    $('banned-reason').textContent = lockedOut.reason ? 'Reason: ' + lockedOut.reason : '';
    $('banned').showModal();
    $('banned').addEventListener('cancel', e => e.preventDefault());
    $('banned').addEventListener('close', () => $('banned').showModal());
  }
  $('admin-button').onclick = () => {
    $('admin').showModal();
    renderAdmin({ role: myRole });
    manageBans('list');
  };
  $('admin-close').onclick = () => $('admin').close();
  $('ban-form').onsubmit = async e => {
    e.preventDefault();
    const username = cleanUser($('ban-name').value);
    if (username && await manageBans('ban', { username, reason: $('ban-reason').value.trim() })) $('ban-name').value = $('ban-reason').value = '';
  };
  $('grant-form').onsubmit = async e => {
    e.preventDefault();
    const username = cleanUser($('grant-name').value);
    if (username && await manageBans('grant', { username })) $('grant-name').value = '';
  };
  showAdminButton();
  checkBans();
  setInterval(checkBans, 60000);
});
