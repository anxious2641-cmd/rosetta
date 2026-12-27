// The person who creates a server hosts it: their app keeps the channels and messages.
const $ = id => document.getElementById(id);
const PREFIX = 'voicecall-server-';
const VOICE_LIMIT = 4;
// A phone handset with a slash through it.
const LEAVE_ICON = '<svg class="icon" viewBox="0 0 24 24"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2M3 21 21 3"/></svg>';
function showMuted(muted) {
  $('mute').classList.toggle('muted', muted);
  $('mute').title = muted ? 'Unmute' : 'Mute';
  $('mute').setAttribute('aria-label', $('mute').title);
}
// PeerJS's built-in relay servers no longer exist, so only list a working STUN server.
// To connect strict networks, add a TURN server of your own to this list.
const peerOptions = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } };
// Everyone sends audio to everyone else, so keep each stream small.
const callOptions = {
  sdpTransform: sdp => sdp.replace(/a=fmtp:(\d+) (.*useinbandfec=1.*)/g,
    'a=fmtp:$1 $2;maxaveragebitrate=24000;usedtx=1')
};

const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { status('Could not save to this computer.'); } };
const status = text => { $('status').textContent = text; };
const myName = () => $('name').value.trim().slice(0, 30) || 'Guest';
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

let servers = load('servers', []);   // [{ code, hosted, data? }]
let peer = null, current = null, isHost = false, hostLink = null, mic = null;
let state = null, channelId = null, voiceIds = [], menuServer = null;
let menuChannel = null, renaming = null;
const members = new Map();  // host only: peerId -> { conn, name }
const calls = new Map();    // peerId -> { call, audio }

const cleanUser = v => String(v ?? '').toLowerCase().replace(/[^a-z0-9_.]/g, '').slice(0, 20);
// Only small JPEGs made by this app are accepted as pictures.
const cleanAvatar = v => typeof v === 'string' && v.startsWith('data:image/jpeg;base64,') && v.length < 20000 ? v : '';
let avatar = cleanAvatar(load('avatar', ''));
const userId = load('userId', null) || crypto.randomUUID();
save('userId', userId);

const cleanBanner = v => typeof v === 'string' && v.startsWith('data:image/jpeg;base64,') && v.length < 60000 ? v : '';
const cleanDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : '';
let banner = cleanBanner(load('banner', ''));
const since = cleanDate(load('since', '')) || new Date().toLocaleDateString('en-CA');
save('since', since);
const cleanPresence = v => ['idle', 'dnd', 'offline'].includes(v) ? v : 'online';
const presenceName = { online: 'Online', idle: 'Idle', dnd: 'Do not disturb', offline: 'Offline' };
const asOffline = profile => ({ ...profile, presence: 'offline', lastActive: 0 });
let presence = cleanPresence(load('presence', 'online'));
const myPresence = () => presence;

// ---------- usernames ----------
// The name service makes usernames unique across the whole app: the first person to
// claim one owns it, even while offline. (The service's code is in names-worker.js.)
const NAME_SERVER = window.rosettaNameServer ?? 'https://rosetta-names.rosetta-68e.workers.dev';
let ownedName = cleanUser(load('ownedName', ''));
const myUsername = () => NAME_SERVER ? ownedName : cleanUser($('username').value);
const owners = new Map();  // username -> { key, at }

async function askNames(path, body) {
  const response = await fetch(NAME_SERVER + path, { signal: AbortSignal.timeout(8000), cache: 'no-store',
    ...(body && { method: 'POST', body: JSON.stringify(body) }) });
  if (!response.ok) throw new Error('name service ' + response.status);
  return response.json();
}
// The key that owns a username: '' if unclaimed or the service can't be reached.
async function ownerOf(username) {
  const known = owners.get(username);
  if (known && Date.now() - known.at < 5 * 60 * 1000) return known.key;
  try {
    const key = clean((await askNames('/owner?u=' + encodeURIComponent(username))).key || '', 130);
    owners.set(username, { key, at: Date.now() });
    return key;
  } catch {
    return known?.key || '';
  }
}
const looking = new Set();
// A username is only shown if this person is the one who owns it.
function shownUsername(profile) {
  const name = profile.username || '';
  if (!NAME_SERVER || !name) return name;
  const known = owners.get(name);
  if ((!known || Date.now() - known.at >= 5 * 60 * 1000) && !looking.has(name)) {
    looking.add(name);
    ownerOf(name).then(() => { looking.delete(name); if (owners.has(name)) render(); });
  }
  const key = keyFor(profile);
  if (!known?.key || known.key === key || (!key && name === ownedName)) return name;
  return '';
}

async function signName(action, username) {
  await identity;
  const time = Date.now();
  const sig = await crypto.subtle.sign(signing, me.privateKey, new TextEncoder().encode(['rosetta-name', action, username, time].join('|')));
  return { username, ...me.pub, time, sig: btoa(String.fromCharCode(...new Uint8Array(sig))) };
}
function nameNote(text) {
  $('username-note').textContent = text;
  if (text) status(text);
}
// Claims whatever is in the username box. One at a time, so quick edits can't cross.
let settling = Promise.resolve();
function settleName(recheck) {
  if (!NAME_SERVER) return settling;
  return settling = settling.then(async () => {
    const typed = cleanUser($('username').value);
    if (typed === ownedName && !recheck) return;
    const before = ownedName;
    try {
      if (!typed) {
        await askNames('/release', await signName('release', ''));
        ownedName = '';
        nameNote('');
      } else if ((await askNames('/claim', await signName('claim', typed))).ok) {
        ownedName = typed;
        owners.set(typed, { key: me.key, at: Date.now() });
        nameNote('');
      } else {
        if (typed === ownedName) ownedName = '';  // no longer ours
        $('username').value = ownedName;
        nameNote('The username @' + typed + ' is taken. Choose another.');
      }
    } catch {
      // Can't check: keep a name already claimed, but don't switch to a new one.
      if (typed !== ownedName) {
        if (ownedName) $('username').value = ownedName;
        nameNote('Could not check that username right now. Try again in a moment.');
        if (!ownedName) setTimeout(() => settleName(), 30000);
      }
    }
    save('ownedName', ownedName);
    save('username', $('username').value);
    if (ownedName !== before) {
      renderMe();
      request(hello());
      startSocial();
    }
  });
}

// ---------- who is who ----------
// In a server, a person proves which identity is theirs by signing their id there.
// Blocking and badges go by that identity, so nobody can borrow someone else's.
const cleanIdent = v => v && [v.x, v.y, v.sig].every(t => typeof t === 'string' && t.length < 130) ? { x: v.x, y: v.y, sig: v.sig } : '';
const idents = new Map();    // server|user -> my own proof there
const proofs = new Map();    // server|user|signature -> their verified key, or ''
const proofText = (code, user) => new TextEncoder().encode('rosetta-user|' + code + '|' + user);
async function proveIdentity() {
  if (!current || !myUser) return;
  const spot = current.code + '|' + myUser;
  if (idents.has(spot)) return;
  await identity;
  const sig = await crypto.subtle.sign(signing, me.privateKey, proofText(current.code, myUser));
  idents.set(spot, { ...me.pub, sig: btoa(String.fromCharCode(...new Uint8Array(sig))) });
  request(hello());
}
async function checkProofs(profiles) {
  const code = current?.code;
  let found = false;
  for (const p of profiles) {
    const ident = cleanIdent(p.ident), spot = code + '|' + p.user + '|' + ident.sig;
    if (!ident || proofs.has(spot)) continue;
    proofs.set(spot, '');
    try {
      const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: ident.x, y: ident.y }, algorithm, false, ['verify']);
      const sig = Uint8Array.from(atob(ident.sig), c => c.charCodeAt(0));
      if (await crypto.subtle.verify(signing, key, sig, proofText(code, p.user))) {
        proofs.set(spot, ident.x + '.' + ident.y);
        found = true;
      }
    } catch {}
  }
  if (found) { render(); dropBanned(); }
}
const keyFor = profile => profile.key || (profile.ident && proofs.get(current?.code + '|' + profile.user + '|' + profile.ident.sig)) || '';
const isOwn = profile => view === 'dm' ? !profile.key || profile.key === me?.key : !profile.user || profile.user === myUser;

// ---------- blocking ----------
const blockList = () => typeof social === 'object' ? social.blocked : [];
const isBlockedKey = key => !!key && blockList().some(b => b.key === key);
const blockEntry = profile => blockList().find(b => (b.key && b.key === keyFor(profile)) ||
  (b.user && b.user === profile.user && b.code === current?.code));
const serverProfile = user => state?.online.find(p => p.user === user) || { ...state?.profiles[user], user };
function muteBlocked() {
  for (const [id, entry] of calls) {
    const user = state?.voiceUsers?.[state.voiceIds.indexOf(id)];
    entry.audio.muted = !!user && !!blockEntry(serverProfile(user));
  }
}
function block(profile) {
  const key = keyFor(profile);
  social.blocked.push({ key, user: profile.user || '', code: profile.user ? current?.code : '', name: profile.name || 'Someone' });
  if (key) cutOff(key);
  saveSocial();
  render();
}
function unblock(entry) {
  social.blocked.splice(social.blocked.indexOf(entry), 1);
  saveSocial();
  render();
}
function renderBlocked() {
  $('blocked-list').replaceChildren(...blockList().map(entry => {
    const row = el('div', '', 'row');
    row.append(el('span', entry.name), el('button', 'Unblock', 'del', () => { unblock(entry); renderBlocked(); }));
    return row;
  }));
  if (!blockList().length) $('blocked-list').append(el('div', 'Nobody.', 'dim'));
}

// ---------- replies ----------
let replyingTo = null;  // { chat, id, name, text, from }
const chatKey = () => view === 'dm' ? 'dm|' + chatId : 'server|' + current?.code + '|' + channelId;
const cleanReply = r => r && r.id ? { id: clean(r.id, 40), name: clean(r.name, 30), text: clean(r.text, 100), from: clean(r.from, 100) } : undefined;
function showReplyBar() {
  if ($('gif-panel') && !$('gif-panel').hidden && gifChat !== chatKey()) closeGifs();
  if (replyingTo && replyingTo.chat !== chatKey()) replyingTo = null;
  $('reply-bar').hidden = !replyingTo;
  if (replyingTo) $('reply-text').textContent = 'Replying to ' + replyingTo.name + ': ' + replyingTo.text;
}
function replyButton(m, name) {
  const button = el('button', '\u21a9', 'del', () => {
    replyingTo = { chat: chatKey(), id: m.id, name, text: (m.text || 'Attachment').slice(0, 100), from: m.from || '' };
    showReplyBar();
    $('text').focus();
  });
  button.title = 'Reply';
  return button;
}
// Goes just above the message text.
function addQuote(row, reply, blocked) {
  if (!reply) return;
  const info = row.children[1];
  info.insertBefore(el('div', '\u21a9 ' + (blocked ? 'Blocked person' : reply.name + ': ' + reply.text), 'quote dim'), info.lastElementChild);
}
function takeReply() {
  const reply = replyingTo && replyingTo.chat === chatKey() ? replyingTo : null;
  replyingTo = null;
  showReplyBar();
  return reply;
}

// ---------- badges ----------
// Badges live in badges.json. Only the publisher's copy can change it, and it reaches
// everyone else inside a signed update.
let badgeBook = { badges: [], given: {} }, publisher = false;
let signedBadges = null;  // the publisher's signed copy, passed on to others
// Every badge there is. To add another: give it an id, a name and a picture here.
const BADGES = {
  og: { name: 'OG Supporter', image: 'data:image/png;base64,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' },
};
function cleanBook(book) {
  const given = {};
  for (const [key, ids] of Object.entries(book?.given || {})) {
    const kept = Object.keys(BADGES).filter(id => Array.isArray(ids) && ids.includes(id));
    if (kept.length && key.length < 130) given[key] = kept;
  }
  return { badges: [], given };
}
// Not in BADGES, so it can't be handed out: it follows admin rights, which only the ban service knows.
const STAFF_BADGE = { name: 'Admin', staff: true, image: 'data:image/png;base64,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' };
const badgesFor = key => [...(key && badgeBook.given[key] || []).map(id => BADGES[id]), ...(isStaff(key) ? [STAFF_BADGE] : [])];
// The picture sits beside a username; hovering shows its name and it galumphs.
function badgeIcon(badge) {
  const img = el('img', '', badge.staff ? 'award staff' : 'award');
  img.src = badge.image;
  img.alt = img.title = badge.name;
  return img;
}
function saveBook() {
  badgeBook = cleanBook(badgeBook);
  window.rosetta?.saveBadges(badgeBook).then(saved => {
    if (!saved) return status('Could not save that badge.');
    useBadges(saved);
  });
  renderCard();
  render();
}
// A newer list: show it, and pass it on to friends and the open server.
function useBadges(found) {
  if (!found) return;
  badgeBook = cleanBook(found.book);
  signedBadges = found.signed;
  if (typeof links === 'object') links.forEach(conn => conn.send({ type: 'badges', signed: signedBadges }));
  request({ type: 'badges', signed: signedBadges });
  renderCard();
  render();
  if (typeof identity === 'object') identity.then(renderMe);
}
async function offeredBadges(signed) {
  if (!signed || signed.payload === signedBadges?.payload) return;
  useBadges(await window.rosetta?.offerBadges?.(signed));
}

// ---------- the profile card's buttons ----------
let cardProfile = null;
function renderCard() {
  const profile = cardProfile;
  if (!profile) return;
  const key = keyFor(profile) || (isOwn(profile) ? me?.key : ''), own = isOwn(profile);
  $('card-username').replaceChildren(shownUsername(profile) ? '@' + profile.username : '', ...badgesFor(key).map(badgeIcon));
  const actions = [];
  if (!own) {
    if (key && isFriend(key)) actions.push(sureButton('Remove friend', 'Remove friend', () => { removeFriend(key); $('card').close(); }));
    const entry = blockEntry(profile);
    if (entry) actions.push(el('button', 'Unblock', 'del', () => { unblock(entry); renderCard(); }));
    else if (key || profile.user) actions.push(sureButton('Block', 'Block', () => { block(profile); $('card').close(); }));
  }
  $('card-actions').replaceChildren(...actions);
  $('badge-admin').hidden = !publisher;
  if (!publisher) return;
  $('badge-hint').textContent = key ? 'Click to give or take back.'
    : 'They need the newest version, and to be online, before you can give them a badge.';
  $('badge-toggles').replaceChildren(...(key ? Object.entries(BADGES) : []).map(([id, badge]) => {
    const has = badgeBook.given[key]?.includes(id);
    const toggle = el('button', '', has ? 'on' : '', () => {
      const ids = badgeBook.given[key] || [];
      badgeBook.given[key] = has ? ids.filter(x => x !== id) : [...ids, id];
      saveBook();
    });
    toggle.type = 'button';
    toggle.append(badgeIcon(badge), badge.name);
    return toggle;
  }));
}

// ---------- profile colors ----------
const cleanHex = v => {
  const hex = typeof v === 'string' ? v.trim().replace(/^#/, '').toLowerCase() : '';
  if (/^[0-9a-f]{3}$/.test(hex)) return '#' + [...hex].map(c => c + c).join('');
  return /^[0-9a-f]{6}$/.test(hex) ? '#' + hex : '';
};
// Always a pair (top and bottom of the card), or nothing for the normal look.
const cleanColors = v => {
  const main = cleanHex(v?.main), accent = cleanHex(v?.accent);
  return main || accent ? { main: main || accent, accent: accent || main } : '';
};
let myColors = cleanColors(load('colors', ''));

function paintCard(card, colors) {
  colors = cleanColors(colors);
  const style = card.style;
  const names = ['--popup', '--side', '--field', '--button', '--hover', '--line', '--text', '--strong', '--soft', '--dim', '--banner'];
  names.forEach(name => style.removeProperty(name));
  style.background = '';
  if (!colors) return;
  // Pick dark or light writing, whichever is easier to read on these colors.
  const brightness = hex => [1, 3, 5].reduce((sum, at, i) => {
    const c = parseInt(hex.slice(at, at + 2), 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const light = (brightness(colors.main) + brightness(colors.accent)) / 2 > 0.3;
  const shade = light ? a => `rgba(255, 255, 255, ${a})` : a => `rgba(0, 0, 0, ${a})`;
  const ink = light ? ['#141414', '#000000', '#222222', '#333333'] : ['#eeeeee', '#ffffff', '#dddddd', '#c4c4c4'];
  const values = [colors.main, shade(0.5), shade(0.4), shade(0.4), shade(0.6), shade(0.5), ...ink,
    `linear-gradient(${colors.main}, ${colors.main})`];
  names.forEach((name, i) => style.setProperty(name, values[i]));
  style.color = ink[0];
  style.background = `linear-gradient(180deg, ${colors.main}, ${colors.accent})`;
}

function showColorFields() {
  for (const part of ['main', 'accent']) {
    $('color-' + part).value = myColors ? myColors[part] : part === 'main' ? '#8b7cf6' : '#4cc2ff';
    $('hex-' + part).value = myColors ? myColors[part] : '';
  }
}

// ---------- profile songs ----------
// A profile only carries the song's name and fingerprint. The audio itself is
// sent when someone opens your profile.
const SONG_LIMIT = 8 * 1024 * 1024;
const cleanSong = v => v && /^[0-9a-f]{64}$/.test(v.id) ? { id: v.id, name: clean(v.name, 60) || 'Song' } : '';
const songData = v => typeof v === 'string' && v.startsWith('data:audio/mpeg;base64,') && v.length < SONG_LIMIT * 1.4 ? v : '';
const songId = async data => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data)))]
  .map(b => b.toString(16).padStart(2, '0')).join('');
let mySong = cleanSong(load('song', ''));
const songs = new Map();        // id -> audio already received
const songsWanted = new Set();  // ids this app asked for
const songsAsked = new Map();   // server owner: id -> who is waiting for it

function rememberSong(id, data) {
  songs.delete(id);
  songs.set(id, data);
  while (songs.size > 6) songs.delete(songs.keys().next().value);
}
async function ownSong(id) {
  if (!mySong || mySong.id !== id) return '';
  return songData(await store('readonly', s => s.get('my-song')).catch(() => ''));
}
// The song of whoever's profile is open plays by itself, and stops when it closes.
function playSong(data) {
  const player = $('card-player');
  player.src = data;
  player.volume = outVolume / 100;
  if (speakerId) player.setSinkId?.(speakerId).catch(() => {});
  player.play().catch(() => songNote('Could not play their song.'));
}
const songNote = text => { $('card-song-note').textContent = text; };
function stopSong() {
  const player = $('card-player');
  player.pause();
  player.removeAttribute('src');
  player.load();
}
// Audio that doesn't match its fingerprint is ignored.
async function gotSong(id, data) {
  if (!songsWanted.has(id) || !songData(data) || await songId(data) !== id) return;
  songsWanted.delete(id);
  rememberSong(id, data);
  if ($('card').open && $('card-player').dataset.id === id) { songNote(''); playSong(data); }
}
async function showSong(profile) {
  const song = cleanSong(profile.song);
  $('card-player').dataset.id = song ? song.id : '';
  stopSong();
  songNote('');
  if (!song) return;
  const data = songs.get(song.id) || await ownSong(song.id);
  if ($('card-player').dataset.id !== song.id) return;  // closed or changed meanwhile
  if (data) return playSong(data);
  if (profile.presence === 'offline') return songNote('Their song plays when they\'re online.');
  songNote('Loading their song\u2026');
  setTimeout(() => {
    if (songsWanted.has(song.id) && $('card-player').dataset.id === song.id) songNote('Could not get their song. They may need the newest Rosetta.');
  }, 30000);
  songsWanted.add(song.id);
  if (view === 'dm') {
    const found = [...links].find(([key]) => social.people[key]?.song?.id === song.id);
    found?.[1].send({ type: 'getSong', id: song.id });
  } else request({ type: 'getSong', id: song.id });
}

// The server owner passes songs from whoever has them to whoever asks.
async function relaySong(from, id) {
  const data = songs.get(id) || await ownSong(id);
  if (data) return send(from, { type: 'song', id, data });
  const owner = [...members].find(([, m]) => m.profile?.song?.id === id)?.[0];
  if (!owner) return;
  if (!songsAsked.has(id)) songsAsked.set(id, new Set());
  songsAsked.get(id).add(from);
  send(owner, { type: 'getSong', id });
}
async function takeSong(id, data) {
  const waiting = songsAsked.get(id);
  if (!waiting || !songData(data) || await songId(data) !== id) return;
  songsAsked.delete(id);
  rememberSong(id, data);
  for (const to of waiting) send(to, { type: 'song', id, data });
}

function renderSong() {
  $('song-name').textContent = mySong ? mySong.name : 'No song yet.';
  $('song-pick').textContent = mySong ? 'Change MP3' : 'Add MP3';
  $('song-clear').hidden = !mySong;
}
async function chooseSong(file) {
  const note = text => { $('song-note').textContent = text; };
  note('');
  if (!/\.mp3$/i.test(file.name)) return note('Choose an MP3 file.');
  if (file.size > SONG_LIMIT) return note('That MP3 is too big. The limit is 8 MB.');
  try {
    const raw = await readFile(file);
    const data = 'data:audio/mpeg;base64,' + raw.slice(raw.indexOf(',') + 1);
    await new Promise((resolve, reject) => {
      const test = new Audio();
      test.onloadedmetadata = resolve;
      test.onerror = reject;
      test.src = data;
    });
    const song = { id: await songId(data), name: clean(file.name.replace(/\.mp3$/i, ''), 60) || 'Song' };
    await store('readwrite', s => s.put(data, 'my-song'));
    mySong = song;
    save('song', mySong);
    renderSong();
    profileChanged();
  } catch {
    note('Could not read that MP3.');
  }
}
let awaySince = 0;  // when the window was minimized
const cleanTime = v => Number.isFinite(v) && v > 0 ? v : 0;
// Minimizing turns Online into Idle. A status you picked yourself stays.
const autoIdle = () => awaySince && cleanPresence(myPresence()) === 'online';
const myProfile = () => ({ presence: autoIdle() ? 'idle' : cleanPresence(myPresence()), lastActive: autoIdle() ? awaySince : 0, name: myName(), username: myUsername(), avatar,
  banner, colors: myColors, song: mySong, about: clean($('about').value, 200), since });
const hello = () => ({ type: 'hello', id: userId, ...myProfile(), ident: idents.get(current?.code + '|' + myUser) || '' });

function picture(profile) {
  if (cleanAvatar(profile.avatar)) {
    const img = el('img', '', 'avatar');
    img.src = profile.avatar;
    img.alt = '';
    return img;
  }
  return el('span', (profile.name || '?')[0].toUpperCase(), 'avatar');
}

function ago(time) {
  const hours = Math.floor((Date.now() - time) / 3600000);
  if (hours < 1) return 'Last active a few minutes ago';
  if (hours < 24) return 'Last active ' + hours + (hours === 1 ? ' hour ago' : ' hours ago');
  return 'Last active over a day ago';
}
function lastActive(profile) {
  if (profile.presence !== 'idle' || !cleanTime(profile.lastActive)) return '';
  const line = el('span', ago(profile.lastActive), 'dim last-active');
  line.dataset.since = profile.lastActive;
  return line;
}
setInterval(() => {
  for (const line of document.querySelectorAll('.last-active')) line.textContent = ago(Number(line.dataset.since));
}, 60000);

function person(profile, text) {
  const row = el('div', '', 'row');
  const info = el('div', '');
  info.append(el('b', profile.name), ' ', el('span', shownUsername(profile) ? '@' + profile.username : '', 'dim'));
  info.querySelector('span.dim').after(...badgesFor(keyFor(profile)).map(badgeIcon));
  if (text !== undefined) info.append(el('div', text));
  else if (profile.presence) {
    const dot = el('span', '', 'dot ' + cleanPresence(profile.presence));
    dot.title = presenceName[cleanPresence(profile.presence)];
    info.prepend(dot);
    info.append(lastActive(profile));
  }
  row.append(picture(profile), info);
  return row;
}

const showDate = d => cleanDate(d)
  ? new Date(d + 'T12:00').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : 'Unknown';

// The read-only card shown when you click someone.
function showCard(profile) {
  setBanner('card-banner', profile.banner);
  $('card-picture').replaceChildren(picture(profile));
  $('card-name').textContent = profile.name;
  $('card-username').textContent = profile.username ? '@' + profile.username : '';
  $('card-about').textContent = clean(profile.about, 200) || 'Nothing here yet.';
  $('card-since').textContent = showDate(profile.since);
  $('card-activity').textContent = presenceName[cleanPresence(profile.presence)];
  $('card-activity').append(lastActive(profile));
  paintCard($('card'), profile.colors);
  cardProfile = profile;
  renderCard();
  $('card').showModal();
  showSong(profile);
}

// The pictures inside the edit window.
function renderEditor() {
  setBanner('banner', banner);
  $('pick').replaceChildren(picture(myProfile()));
  $('since').textContent = showDate(since);
  renderSong();
  showColorFields();
  paintCard($('profile'), myColors);
}

let serverUsername = null;  // what the open server accepted
const ownKey = () => typeof me === 'object' && me ? me.key : '';
function renderMe() {
  const me = person({ ...myProfile(), key: ownKey(), ...(serverUsername !== null && { username: serverUsername }) });
  me.querySelector('.dim').textContent ||= 'Edit profile';
  $('me-button').replaceChildren(me);
  renderEditor();
}

let micId = load('micId', ''), speakerId = load('speakerId', '');

const percent = (v, max) => Number.isFinite(v) ? Math.min(max, Math.max(0, v)) : 100;
let micVolume = percent(load('micVolume', 100), 200), outVolume = percent(load('outVolume', 100), 100);
let audioContext = null, micGain = null;

const rawMic = () => navigator.mediaDevices.getUserMedia({
  audio: { echoCancellation: true, noiseSuppression: true, ...(micId && { deviceId: { ideal: micId } }) }
});

// The microphone goes through a volume control before it is sent.
async function getMic() {
  const raw = await rawMic();
  audioContext ||= new AudioContext();
  audioContext.resume();
  const source = audioContext.createMediaStreamSource(raw);
  const gain = micGain = audioContext.createGain();
  gain.gain.value = micVolume / 100;
  const out = audioContext.createMediaStreamDestination();
  source.connect(gain).connect(out);
  const track = out.stream.getAudioTracks()[0];
  const stop = track.stop.bind(track);
  track.stop = () => {  // also release the real microphone
    stop();
    raw.getTracks().forEach(t => t.stop());
    source.disconnect();
    gain.disconnect();
  };
  return out.stream;
}

function useSpeaker(audio) {
  audio.volume = outVolume / 100;
  audio.setSinkId?.(speakerId).catch(() => audio.setSinkId(''));
}

async function listDevices() {
  let devices = await navigator.mediaDevices.enumerateDevices();
  // Device names are hidden until the microphone has been opened once.
  if (devices.some(d => d.kind === 'audioinput' && !d.label)) {
    try {
      (await rawMic()).getTracks().forEach(t => t.stop());
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch { status('Could not open your microphone.'); }
  }
  const fill = (select, kind, chosen) => {
    const found = devices.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default');
    select.replaceChildren(new Option('System default', ''),
      ...found.map((d, i) => new Option(d.label || 'Device ' + (i + 1), d.deviceId)));
    select.value = found.some(d => d.deviceId === chosen) ? chosen : '';
  };
  fill($('mic-select'), 'audioinput', micId);
  fill($('speaker-select'), 'audiooutput', speakerId);
}

// Swaps the microphone without leaving the call.
async function switchMic() {
  if (!mic) return;
  const before = mic;
  try {
    const stream = await getMic();
    if (mic !== before) return stream.getTracks().forEach(t => t.stop());
    const track = stream.getAudioTracks()[0];
    track.enabled = before.getAudioTracks()[0].enabled;
    mic = stream;
    for (const { call } of calls.values()) {
      call.peerConnection?.getSenders().find(s => s.track?.kind === 'audio')?.replaceTrack(track);
    }
    before.getTracks().forEach(t => t.stop());
  } catch {
    status('Could not switch to that microphone.');
  }
}

const database = new Promise((resolve, reject) => {
  const open = indexedDB.open('voice-call', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('images');
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
async function store(mode, action) {
  const tx = (await database).transaction('images', mode);
  const req = action(tx.objectStore('images'));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}
let view = 'server';  // or 'dm' for private messages
const images = new Map();  // id -> data, for the open server
const asked = new Set();
let myUser = null, confirmingMessage = null;
const BANNER_GIF = 11200000;  // about 8 MB
const cleanGif = (v, max) => typeof v === 'string' && v.startsWith('data:image/gif;base64,') && v.length < max ? v : '';
// What can be attached to a message: a picture, a GIF or a short video.
const cleanVideo = v => typeof v === 'string' && /^data:video\/(mp4|webm);base64,/.test(v) && v.length < 14000000 ? v : '';
const cleanImage = v => typeof v === 'string' && v.startsWith('data:image/jpeg;base64,') && v.length < 1500000 ? v : cleanGif(v, 4200000) || cleanVideo(v);
const cleanRef = v => /^ref:banner-[a-z0-9-]+$/.test(v) ? v : '';

// GIFs are too big to pass around inside every update, so they are stored once and referred to.
function keepBanner(v) {
  const gif = cleanGif(v, BANNER_GIF);
  if (!gif) return cleanBanner(v) || cleanRef(v);
  let hash = 2166136261;
  for (let i = 0; i < gif.length; i++) hash = Math.imul(hash ^ gif.charCodeAt(i), 16777619) >>> 0;
  const id = 'banner-' + hash.toString(36) + '-' + gif.length;
  if (!images.has(id)) {
    images.set(id, gif);
    store('readwrite', s => s.put(gif, id)).catch(() => {});
  }
  return 'ref:' + id;
}

const shownBanners = new Map();  // element id -> banner value
async function setBanner(element, value) {
  shownBanners.set(element, value);
  const paint = data => { $(element).style.backgroundImage = data ? `url("${data}")` : ''; };
  if (!cleanRef(value)) return paint(cleanBanner(value) || cleanGif(value, BANNER_GIF));
  const id = value.slice(4);
  const data = images.get(id) || await store('readonly', s => s.get(id)).catch(() => '');
  if (shownBanners.get(element) !== value) return;
  paint(data);
  if (!data && view === 'server') request({ type: 'getImage', id });
}

// Turns a chosen file into something small enough to send. GIFs stay animated.
const readFile = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = reject;
  reader.readAsDataURL(file);
});
async function prepareImage(file) {
  if (file.type === 'image/gif') {
    const data = cleanImage(await readFile(file));
    if (!data) status('GIFs must be under 3 MB.');
    return data;
  }
  if (file.type.startsWith('video/')) {
    const data = cleanVideo(await readFile(file));
    if (!data) status('Videos must be MP4 or WebM, and under 10 MB.');
    return data;
  }
  // Big enough that the writing in a screenshot stays readable.
  for (const size of [1920, 1400, 1000, 700]) {
    const data = cleanImage(await shrink(file, size, false));
    if (data) return data;
  }
  status('That image is too large to send.');
  return '';
}

function dropImages(messages) {
  for (const m of messages) {
    if (!m.image) continue;
    images.delete(m.image);
    store('readwrite', s => s.delete(m.image)).catch(() => {});
  }
}

async function sendImage(to, id) {
  const mine = peer;
  const data = images.get(id) || await store('readonly', s => s.get(id)).catch(() => null);
  if (data && peer === mine) send(to, { type: 'image', id, data });
}

// Crops to a square when size is fixed, otherwise keeps the shape.
async function shrink(file, max, square) {
  const image = await createImageBitmap(file);
  const side = Math.min(image.width, image.height);
  const sw = square ? side : image.width, sh = square ? side : image.height;
  const scale = square ? max / side : Math.min(1, max / Math.max(sw, sh));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * scale));
  canvas.height = Math.max(1, Math.round(sh * scale));
  const g = canvas.getContext('2d');
  g.fillStyle = '#555';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(image, (image.width - sw) / 2, (image.height - sh) / 2, sw, sh, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.8);
}

function messageRow(m) {
  const saved = state.profiles[m.user] || { name: m.name };
  const author = state.online.find(p => m.user && p.user === m.user) || asOffline(saved);
  const row = person(author, m.text);
  row.children[0].onclick = () => showCard(author);
  row.classList.add('message');
  if (m.reply) addQuote(row, m.reply, !!blockEntry(serverProfile(m.reply.from)));
  if (m.image) {
    const data = images.get(m.image);
    if (data) {
      row.children[1].append(mediaFor(m.image, data));
    } else {
      row.children[1].append(el('div', 'Loading image...', 'dim'));
      if (!asked.has(m.image)) {
        asked.add(m.image);
        queueMicrotask(() => request({ type: 'getImage', id: m.image }));
      }
    }
  }
  if (m.id) row.append(replyButton(m, author.name));
  if (m.id && (isHost || (m.user && m.user === myUser))) {
    const sure = confirmingMessage === m.id;
    const del = el('button', sure ? 'Delete?' : '\u2715', 'del' + (sure ? ' red' : ''), () => {
      if (sure) {
        const channel = channelId;
        row.classList.add('leaving');  // let it slide out before removing it
        return setTimeout(() => request({ type: 'deleteMessage', channel, id: m.id }), 200);
      }
      confirmingMessage = m.id;  // a second click is needed
      render();
      setTimeout(() => { if (confirmingMessage === m.id) { confirmingMessage = null; render(); } }, 3000);
    });
    del.title = 'Delete message';
    row.append(del);
  }
  return row;
}

// Call sounds: your own joining and leaving, and others' while you are in the call.
let inVoice = false, lastVoice = [];
function playSound(name) {
  const audio = new Audio(name + '.mp3');
  useSpeaker(audio);
  audio.play().catch(() => {});
}
function voiceSounds(ids) {
  if (mic && ids.includes(peer.id)) {
    if (!inVoice || ids.some(id => !lastVoice.includes(id))) playSound('join');
    else if (lastVoice.some(id => !ids.includes(id))) playSound('leave');
    inVoice = true;
  }
  lastVoice = ids;
}

// A custom invite code is a second address that only tells a newcomer where the server is.
const cleanInvite = v => String(v ?? '').replace(/[^a-z0-9_-]/gi, '').slice(0, 20).replace(/^[_-]+|[_-]+$/g, '');
const INVITE = PREFIX + 'invite-';
let invitePeer = null, inviteWanted = '', lookup = null;

function closeInvite() {
  invitePeer?.destroy();
  invitePeer = null;
  inviteWanted = '';
}

// The code is only saved once it has been claimed successfully.
function setInvite(code) {
  const server = current;
  inviteWanted = code;
  const commit = () => {
    server.data.invite = code;
    publish();
  };
  if (!code) {
    closeInvite();
    return commit();
  }
  const address = INVITE + code.toUpperCase();
  if (invitePeer?.id === address) return commit();  // only the capitals changed
  const next = new Peer(address, peerOptions);
  next.on('connection', conn => conn.on('open', () => conn.send({ code: server.code })));
  next.on('open', () => {
    if (current !== server || inviteWanted !== code) return next.destroy();
    invitePeer?.destroy();
    invitePeer = next;
    commit();
  });
  next.on('error', err => {
    if (err.type !== 'unavailable-id' || current !== server) return;
    next.destroy();
    status('The invite code ' + code + ' is in use right now. Choose another.');
    // Right after a restart our own old session can still hold it, so try again.
    if (server.data.invite === code) setTimeout(() => { if (current === server && inviteWanted === code) setInvite(code); }, 20000);
  });
}

function stopLookup() {
  lookup?.destroy();
  lookup = null;
}

// Finds the server behind a custom code.
function join(code) {
  const key = code.toUpperCase();
  const known = servers.find(s => s.code === key || s.invite?.toUpperCase() === key);
  if (known) return open(known);
  stopLookup();
  status('Looking for that server...');
  const finder = lookup = new Peer(peerOptions);
  const found = real => {
    if (lookup !== finder) return;
    stopLookup();
    // Added to the list only after it actually connects.
    open(servers.find(s => s.code === real) || { code: real, hosted: false });
  };
  const missing = async () => {
    if (lookup !== finder) return;
    const away = await findAway(key);  // the owner may just be away
    if (lookup !== finder) return;
    if (away) return found(away);
    // Servers without a custom code are reached by their original 8-character code.
    if (/^[A-Z0-9]{8}$/.test(key)) return found(key);
    stopLookup();
    status('No server found with that code.');
  };
  finder.on('error', missing);
  finder.on('open', () => {
    const conn = finder.connect(INVITE + key);
    conn.on('data', msg => { if (/^[A-Z0-9]{8}$/.test(msg?.code)) found(msg.code); });
  });
  setTimeout(missing, 8000);
}

function newCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(8))].map(b => chars[b % chars.length]).join('');
}

function el(tag, text, cls, onclick) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (cls) node.className = cls;
  if (onclick) node.onclick = onclick;
  return node;
}

// Lists are rebuilt on every update, so only newly added items are animated.
const shown = new Map();  // container -> Map(key -> time first shown)
function animate(id, keys) {
  const before = shown.get(id), now = performance.now(), after = new Map();
  let fresh = 0;
  [...$(id).children].forEach((node, i) => {
    const since = before?.get(keys[i]) ?? now;
    after.set(keys[i], since);
    if (now - since < 250) {
      node.classList.add('enter');
      // New items arrive one after another.
      node.style.animationDelay = since - now + Math.min(fresh++, 8) * 40 + 'ms';
    }
  });
  shown.set(id, after);
}

function render() {
  $('servers').replaceChildren(...servers.map(s => {
    const title = s.title || s.code;
    const button = el('button', '', current === s && view === 'server' ? 'on' : '', () => open(s));
    button.append(picture({ avatar: s.icon, name: title }));
    button.title = title + (s.hosted ? ' (yours)' : '');
    button.setAttribute('aria-label', button.title);
    button.oncontextmenu = e => { e.preventDefault(); openServerMenu(s, button); };
    return button;
  }));
  animate('servers', servers.map(s => s.code));
  if (view === 'dm') return renderSocial();
  if ($('social')) $('social').hidden = $('chat-head').hidden = $('dm-profile').hidden = true;
  if (typeof renderBadge === 'function' && typeof social === 'object') renderBadge();
  $('inside').hidden = $('send').hidden = $('online').hidden = !state;
  $('voice-controls').hidden = !state || !mic;
  $('title-bar').hidden = !state;
  if (!state) { if (renaming !== 'new') $('title-dialog').close(); closeMenu(); }
  if (!state) { replyingTo = null; showReplyBar(); return $('messages').replaceChildren(); }
  $('server-title').textContent = current.title || current.code;
  $('title-bar').querySelector('.avatar')?.remove();
  $('title-bar').prepend(picture({ avatar: current.icon, name: current.title || current.code }));
  $('title-edit').hidden = !isHost;
  $('add-channel').title = 'New channel';
  $('voice-title').title = isHost ? 'Right-click to rename' : '';
  $('online-count').textContent = 'Online: ' + state.online.length;
  $('online-names').replaceChildren(...state.online.map(p => {
    const row = blockEntry(p) ? person(p, 'Blocked') : person(p);
    row.onclick = () => showCard(p);
    return row;
  }));
  $('channels').replaceChildren(...state.channels.map(c => {
    const button = el('button', '# ' + c.name,
      'item' + (c.id === channelId ? ' on' : ''), () => { channelId = c.id; render(); });
    button.oncontextmenu = e => { e.preventDefault(); if (isHost) openMenu(c.id, button); };
    return button;
  }));
  if (menuChannel && !state.channels.some(c => c.id === menuChannel)) closeMenu();
  const channel = state.channels.find(c => c.id === channelId) || state.channels[0];
  channelId = channel.id;
  $('messages').replaceChildren(...channel.messages.filter(m => !blockEntry(serverProfile(m.user))).map(messageRow));
  showReplyBar();
  muteBlocked();
  $('messages').scrollTop = $('messages').scrollHeight;
  $('join-voice').hidden = !!mic || cloud;  // voice needs the owner's app
  $('add-channel').hidden = cloud;
  $('voice').innerHTML = LEAVE_ICON;
  $('mute').hidden = !mic;
  $('voice-title').textContent = state.voiceName + ' ' + state.voice.length + '/' + VOICE_LIMIT;
  $('people').replaceChildren(...state.voice.map(n => el('li', n)));
  animate('people', state.voice);
  animate('online-names', state.online.map(p => p.username || p.name));
  animate('channels', state.channels.map(c => c.id));
  animate('messages', channel.messages.map(m => m.id));
}

function forget(server) {
  servers = servers.filter(s => s !== server);
  save('servers', servers);
}

function remove(server) {
  forget(server);
  if (server.hosted) {
    server.data.channels.forEach(c => dropImages(c.messages));
    cloudDrop(server.code);
  }
  if (current !== server) return render();
  if (!isHost) return fail('You left the server.');
  members.forEach(m => m.conn.send({ type: 'deleted' }));
  stopVoice();
  state = null;
  render();
  status('Server deleted.');
  // Give the notice time to reach everyone before closing.
  setTimeout(() => { if (current === server) disconnect(); }, 500);
}

// ---------- host side ----------
function send(id, msg) {
  if (id === peer.id) receive(msg);
  else members.get(id)?.conn.send(msg);
}
const everyone = () => [peer.id, ...members.keys()];
function removeMember(id) {
  if (!members.delete(id)) return;
  voiceIds = voiceIds.filter(v => v !== id);
  drop(id);
  publish();
}
// An app that was killed or lost its internet never says goodbye, so watch the connection itself.
function gone(conn) {
  const ice = conn.peerConnection?.iceConnectionState;
  if (!['disconnected', 'failed', 'closed'].includes(ice)) conn.lostAt = 0;
  else conn.lostAt ||= Date.now();
  return !!conn.lostAt && Date.now() - conn.lostAt >= 10000;
}
setInterval(() => {
  if (!peer) return;
  if (!isHost) {
    if (hostLink && gone(hostLink)) cloudOpen(current);
    return;
  }
  for (const [id, m] of [...members]) {
    if (!gone(m.conn)) continue;
    m.conn.close();
    removeMember(id);
  }
}, 2000);
// Closing the app hangs up right away.
addEventListener('beforeunload', () => {
  peer?.destroy();
  if (typeof node !== 'undefined') node?.destroy();
});
let hostProfile = null;
const profileOf = id => id === peer.id ? hostProfile || { name: myName() } : members.get(id)?.profile || { name: 'Guest' };
const nameOf = id => profileOf(id).name;

// Maps a person's private id to a public one, so others can't post as them.
function publicId(secret) {
  const ids = current.data.ids ||= {};
  return ids[secret] ||= newCode();
}

function publish() {
  if (!state) return;
  current.data.channels = state.channels;
  save('servers', servers);
  current.icon = current.data.icon || '';
  current.invite = current.data.invite || '';
  save('servers', servers);
  const snapshot = { type: 'state', invite: current.invite, voiceIds, badges: signedBadges, voiceUsers: voiceIds.map(id => id === peer.id ? publicId(userId) : members.get(id)?.user), icon: current.icon, channels: state.channels, voice: voiceIds.map(nameOf), online: everyone().filter(id => id === peer.id || members.get(id)?.profile).map(profileOf), profiles: current.data.profiles || {}, voiceName: current.data.voiceName || 'Voice', title: current.title };
  everyone().forEach(id => send(id, snapshot));
  cloudBackup();
}

function handle(from, msg) {
  if (!state || !msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    const profile = { name: clean(msg.name, 30) || 'Guest', username: cleanUser(msg.username), avatar: cleanAvatar(msg.avatar),
      presence: cleanPresence(msg.presence), lastActive: cleanTime(msg.lastActive), 
      banner: keepBanner(msg.banner), ident: cleanIdent(msg.ident), colors: cleanColors(msg.colors), song: cleanSong(msg.song), about: clean(msg.about, 200), since: cleanDate(msg.since) };
    const user = publicId(clean(msg.id, 40) || from);
    // A username belongs to whoever claimed it first, until they change it.
    const claims = current.data.claims ||= {};
    const held = Object.keys(claims).find(u => claims[u] === user) || '';
    const wanted = profile.username;
    const taken = wanted !== '' && Object.hasOwn(claims, wanted) && claims[wanted] !== user;
    if (taken) profile.username = held;
    else {
      if (held) delete claims[held];
      if (wanted) claims[wanted] = user;
    }
    profile.user = user;
    const m = members.get(from);
    if (m) {
      Object.assign(m, { profile, user });
      // Coming back online replaces the old connection, which may not have closed yet.
      for (const [id, other] of [...members]) {
        if (id === from || other.user !== user) continue;
        members.delete(id);
        voiceIds = voiceIds.filter(v => v !== id);
        drop(id);
        other.conn.close();
      }
    }
    if (from === peer.id) hostProfile = profile;
    (current.data.profiles ||= {})[user] = profile;
    publish();
    send(from, { type: 'username', taken: taken ? wanted : '', held: profile.username, you: user });
    return;
  } else if (msg.type === 'message') {
    const channel = state.channels.find(c => c.id === msg.channel);
    const text = clean(msg.text, 1000);
    const data = cleanImage(msg.image);
    if (!channel || (!text && !data)) return;
    const user = from === peer.id ? publicId(userId) : members.get(from)?.user;
    const entry = { id: newCode(), name: nameOf(from), user, text };
    const original = msg.replyTo && channel.messages.find(x => x.id === msg.replyTo);
    if (original) entry.reply = { id: original.id, name: original.name, text: (original.text || 'Image').slice(0, 100), from: original.user };
    if (data) {
      entry.image = newCode();
      images.set(entry.image, data);
      store('readwrite', s => s.put(data, entry.image)).catch(() => status('Could not save that image.'));
    }
    channel.messages.push(entry);
    dropImages(channel.messages.splice(0, Math.max(0, channel.messages.length - 200)));
  } else if (msg.type === 'deleteMessage') {
    const channel = state.channels.find(c => c.id === msg.channel);
    const i = channel ? channel.messages.findIndex(m => m.id === msg.id) : -1;
    if (i < 0) return;
    const author = channel.messages[i].user;
    // The owner can delete anything; others only their own.
    if (from !== peer.id && !(author && author === members.get(from)?.user)) return;
    dropImages(channel.messages.splice(i, 1));
  } else if (msg.type === 'badges') {
    if (from !== peer.id) offeredBadges(msg.signed);
    return;
  } else if (msg.type === 'getSong') {
    return relaySong(from, msg.id);
  } else if (msg.type === 'song') {
    return takeSong(msg.id, msg.data);
  } else if (msg.type === 'getImage') {
    const used = state.channels.some(c => c.messages.some(m => m.image === msg.id))
      || Object.values(current.data.profiles || {}).some(p => p.banner === 'ref:' + msg.id);
    if (used) sendImage(from, msg.id);
    return;
  } else if (msg.type === 'icon') {
    if (from !== peer.id) return;
    current.data.icon = cleanAvatar(msg.icon);
  } else if (msg.type === 'newChannel') {
    if (state.channels.length >= 50) return;
    const name = clean(msg.name, 30) || 'channel-' + (state.channels.length + 1);
    state.channels.push({ id: newCode(), name, messages: [] });
  } else if (msg.type === 'rename') {
    if (from !== peer.id) return;  // only the server's owner
    current.title = clean(msg.title, 40) || current.title;
    current.data.voiceName = clean(msg.voiceName, 30) || current.data.voiceName;
    for (const c of state.channels) c.name = clean(msg.channels?.[c.id], 30) || c.name;
  } else if (msg.type === 'deleteChannel') {
    if (from !== peer.id || state.channels.length < 2) return;  // always keep one
    dropImages(state.channels.find(c => c.id === msg.channel)?.messages || []);
    state.channels = state.channels.filter(c => c.id !== msg.channel);
  } else if (msg.type === 'duplicateChannel') {
    const i = state.channels.findIndex(c => c.id === msg.channel);
    if (from !== peer.id || i < 0 || state.channels.length >= 50) return;
    const name = clean(state.channels[i].name, 25) + '-copy';
    state.channels.splice(i + 1, 0, { id: newCode(), name, messages: [] });
  } else if (msg.type === 'voiceJoin') {
    const others = voiceIds.filter(id => id !== from);
    if (others.length >= VOICE_LIMIT) return send(from, { type: 'voiceFull' });
    voiceIds = [...others, from];
    send(from, { type: 'dial', ids: others });
  } else if (msg.type === 'voiceLeave') {
    voiceIds = voiceIds.filter(id => id !== from);
  } else return;
  publish();
}

// ---------- everyone ----------
function request(msg) {
  if (cloud) cloudRequest(msg);
  else if (isHost) handle(peer.id, msg);
  else if (hostLink?.open) hostLink.send(msg);
}

function receive(msg) {
  if (msg.type === 'state') {
    state = { channels: msg.channels, voice: msg.voice, online: msg.online || [], profiles: msg.profiles || {}, voiceName: msg.voiceName || 'Voice', voiceIds: msg.voiceIds || [], voiceUsers: msg.voiceUsers || [] };
    current.title = msg.title;
    current.icon = cleanAvatar(msg.icon);
    current.invite = cleanInvite(msg.invite);
    if (!servers.includes(current)) servers.push(current);
    if (!isHost) save('servers', servers);
    status('');
    voiceSounds(msg.voiceIds || []);
    offeredBadges(msg.badges);
    render();
    checkProofs([...state.online, ...Object.values(state.profiles)]);
  } else if (msg.type === 'username') {
    const note = msg.taken ? '@' + msg.taken + ' is taken on this server. Choose another.' : '';
    $('username-note').textContent = note;
    serverUsername = msg.held;
    myUser = msg.you;
    proveIdentity();
    if (signedBadges && !isHost) request({ type: 'badges', signed: signedBadges });
    renderMe();
    render();
    if (note) status(note);
  } else if (msg.type === 'getSong') {
    ownSong(msg.id).then(data => data && request({ type: 'song', id: msg.id, data }));
  } else if (msg.type === 'song') {
    gotSong(msg.id, msg.data);
  } else if (msg.type === 'image') {
    if (cleanImage(msg.data)) images.set(msg.id, msg.data);
    for (const [element, value] of shownBanners) if (value === 'ref:' + msg.id) setBanner(element, value);
    render();
  } else if (msg.type === 'deleted' && !isHost) {
    forget(current);
    fail('The owner deleted this server.');
  } else if (msg.type === 'voiceFull') {
    stopVoice();
    render();
    status('Voice is full (' + VOICE_LIMIT + ' people).');
  } else if (msg.type === 'dial' && mic) {
    msg.ids.forEach(id => track(peer.call(id, mic, callOptions)));
  }
}

function drop(id) {
  const entry = calls.get(id);
  if (!entry) return;
  calls.delete(id);
  entry.audio.srcObject = null;
  entry.call.close();
}

function track(call) {
  drop(call.peer);
  const audio = new Audio();
  audio.autoplay = true;
  useSpeaker(audio);
  calls.set(call.peer, { call, audio });
  call.on('stream', stream => { audio.srcObject = stream; muteBlocked(); });
  const gone = () => { if (calls.get(call.peer)?.call === call) drop(call.peer); };
  call.on('close', gone);
  call.on('error', gone);
}

function stopVoice() {
  if (inVoice) playSound('leave');
  inVoice = false;
  [...calls.keys()].forEach(drop);
  mic?.getTracks().forEach(t => t.stop());
  mic = null;
  showMuted(false);
}

function disconnect() {
  stopVoice();
  stopLookup();
  closeInvite();
  const old = peer;
  peer = hostLink = current = state = channelId = null;
  isHost = false;
  members.clear();
  cloudStop();
  images.clear();
  asked.clear();
  myUser = confirmingMessage = null;
  hostProfile = null;
  $('username-note').textContent = '';
  serverUsername = null;
  renderMe();
  voiceIds = [];
  old?.destroy();
}

function fail(message) {
  disconnect();
  render();
  status(message);
}

function open(server) {
  const switching = view !== 'server';
  view = 'server';
  if (current === server) {
    if (switching) { status(''); render(); }
    return;
  }
  disconnect();
  current = server;
  isHost = server.hosted;
  closeMenu();
  status('Connecting...');
  render();
  const mine = peer = isHost ? new Peer(PREFIX + server.code, peerOptions) : new Peer(peerOptions);

  mine.on('error', err => {
    if (peer !== mine) return;
    if (err.type === 'peer-unavailable' && !state) isHost ? fail('Could not open the server.') : cloudOpen(server);
    else if (err.type === 'unavailable-id') fail('Server is still closing from last time. Wait a minute and click it again.');
    else if (['network', 'server-error', 'browser-incompatible'].includes(err.type)) fail('Connection failed: ' + err.type);
  });

  mine.on('call', call => {
    if (peer !== mine || !mic) return call.close();
    call.answer(mic, callOptions);
    track(call);
  });

  mine.on('connection', conn => {
    if (!isHost) return conn.close();
    conn.on('open', () => members.set(conn.peer, { conn }));
    conn.on('data', msg => { if (peer === mine && members.has(conn.peer)) handle(conn.peer, msg); });
    conn.on('close', () => { if (peer === mine) removeMember(conn.peer); });
  });

  mine.on('open', () => {
    if (peer !== mine) return;
    if (isHost) {
      // Older messages have no id yet, and need one to be deletable.
      server.data.channels.forEach(c => c.messages.forEach(m => { m.id ||= newCode(); }));
      state = { channels: server.data.channels, voice: [], online: [], profiles: {}, voiceName: 'Voice' };
      request(hello());
      if (server.data.invite) setInvite(server.data.invite);
      cloudCollect();
      return;
    }
    hostLink = mine.connect(PREFIX + server.code, { reliable: true });
    hostLink.on('open', () => request(hello()));
    hostLink.on('data', msg => { if (peer === mine) receive(msg); });
    hostLink.on('close', () => { if (peer === mine) cloudOpen(server); });
    // An owner who lost power can look present for a while.
    setTimeout(() => { if (peer === mine && !state) cloudOpen(server); }, 10000);
  });
}

$('name').value = load('name', '');
$('username').value = cleanUser(load('username', ''));
$('about').value = clean(load('about', ''), 200);

function profileChanged() {
  // Friends find you by username, so reconnect if it changed.
  queueMicrotask(() => typeof startSocial === 'function' && startSocial());
  $('username').value = cleanUser($('username').value);
  save('name', $('name').value);
  save('username', $('username').value);
  save('avatar', avatar);
  if (cleanGif(banner, BANNER_GIF)) {
    save('banner', 'gif');
    store('readwrite', s => s.put(banner, 'my-banner')).catch(() => bannerNote('Could not save that banner.'));
  } else save('banner', banner);
  save('about', $('about').value);
  save('presence', myPresence());
  renderMe();
  settleName();
  window.rosetta?.nameAccount?.(myName());
  request(hello());
}
$('name').onchange = $('username').onchange = $('about').onchange = profileChanged;
$('about').oninput = () => save('about', $('about').value);
function showPresence() {
  for (const button of $('presence').children) button.classList.toggle('on', button.dataset.status === presence);
}
for (const button of $('presence').children) {
  button.onclick = () => { presence = button.dataset.status; showPresence(); profileChanged(); };
}
showPresence();
// Also save while typing, so closing the app mid-edit keeps it.
$('name').oninput = () => save('name', $('name').value);
$('username').oninput = () => save('username', cleanUser($('username').value));
$('me-button').onclick = () => {
  renderEditor();
  $('profile').showModal();
  request(hello());  // retries a username that has since been freed
};
$('profile').addEventListener('close', profileChanged);
$('card').addEventListener('close', () => { $('card-player').dataset.id = ''; stopSong(); });
function setColor(part, value) {
  const hex = cleanHex(value);
  if (!hex) return showColorFields();  // not a hex code: put the old one back
  myColors = cleanColors({ ...myColors, [part]: hex });
  save('colors', myColors);
  profileChanged();
}
for (const part of ['main', 'accent']) {
  // Preview while dragging in the picker; share once it's chosen.
  $('color-' + part).oninput = () => {
    const colors = cleanColors({ ...myColors, [part]: $('color-' + part).value });
    $('hex-' + part).value = colors[part];
    paintCard($('profile'), colors);
  };
  $('color-' + part).onchange = () => setColor(part, $('color-' + part).value);
  $('hex-' + part).onchange = () => setColor(part, $('hex-' + part).value);
}
$('color-reset').onclick = () => {
  myColors = '';
  save('colors', '');
  profileChanged();
};
$('song-pick').onclick = () => $('song-file').click();
$('song-file').onchange = () => {
  const file = $('song-file').files[0];
  $('song-file').value = '';
  if (file) chooseSong(file);
};
$('song-clear').onclick = () => {
  mySong = '';
  save('song', '');
  $('song-note').textContent = '';
  store('readwrite', s => s.delete('my-song')).catch(() => {});
  renderSong();
  profileChanged();
};
// Clicking the dimmed area outside a card closes it.
for (const id of ['profile', 'card']) {
  $(id).addEventListener('mousedown', e => {
    const box = $(id).getBoundingClientRect();
    if (e.target === $(id) && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) $(id).close();
  });
}
const bannerNote = text => { $('banner-note').textContent = text; };
$('banner').onclick = () => { bannerNote(''); $('banner-file').click(); };
$('clear-banner').onclick = () => { banner = ''; profileChanged(); };
$('banner-file').onchange = async () => {
  const file = $('banner-file').files[0];
  $('banner-file').value = '';
  if (!file) return;
  try {
    if (file.type === 'image/gif') {
      const gif = cleanGif(await readFile(file), BANNER_GIF);
      if (!gif) return bannerNote('That GIF is too big. Banners can be up to 8 MB.');
      banner = gif;
      return profileChanged();
    }
    for (const width of [480, 360, 240]) {
      const data = cleanBanner(await shrink(file, width, false));
      if (data) { banner = data; return profileChanged(); }
    }
    bannerNote('That picture is too large for a banner.');
  } catch {
    status('Could not read that picture.');
  }
};
$('settings-button').onclick = () => {
  $('settings').showModal();
  window.rosetta?.version?.().then(v => {
    $('app-version').textContent = v ? versionName(v) : '';
  });
  renderBlocked();
  renderAccounts();
  listDevices();
};
$('settings-close').onclick = () => $('settings').close();

// The update log. It opens by itself once after each update.
const versionName = v => 'v.' + String(v).padStart(3, '0');
async function showChangelog() {
  const [book, mine] = await Promise.all([window.rosetta?.changelog?.(), window.rosetta?.isPublisher?.()]);
  const entries = [...(book?.log || [])];
  // Only the publisher sees what is still waiting to be published.
  if (mine && book?.next?.length) entries.unshift({ title: 'Not published yet', notes: book.next });
  const rows = [];
  for (const entry of entries) {
    const heading = entry.title || versionName(entry.version) + (entry.date ? ' \u00b7 ' + entry.date : '');
    const list = el('ul');
    list.append(...(entry.notes || []).map(note => el('li', String(note))));
    rows.push(el('h4', String(heading)), list);
  }
  $('changelog-list').replaceChildren(...(rows.length ? rows : [el('p', 'Nothing here yet.', 'dim')]));
  if (!$('changelog').open) $('changelog').showModal();
  $('changelog').scrollTop = 0;
}
async function showChangelogAfterUpdate() {
  const returning = !!load('name', '');
  const [version, book] = await Promise.all([window.rosetta?.version?.(), window.rosetta?.changelog?.()]);
  if (!version || version <= load('seenVersion', 0)) return;
  save('seenVersion', version);
  // Someone opening Rosetta for the first time has no update to hear about.
  if (returning && book?.log?.some(e => e.version === version) && !document.querySelector('dialog[open]')) showChangelog();
}
$('changelog-open').onclick = () => { $('settings').close(); showChangelog(); };
$('changelog-close').onclick = () => $('changelog').close();
$('changelog').onclick = e => {
  const box = $('changelog').getBoundingClientRect();
  if (e.target === $('changelog') && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) $('changelog').close();
};
// A click on the dimmed area around the window closes it too.
$('settings').onclick = e => {
  const box = $('settings').getBoundingClientRect();
  if (e.target === $('settings') && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom)) $('settings').close();
};
function showVolumes() {
  $('mic-volume').value = micVolume;
  $('out-volume').value = outVolume;
  $('mic-volume-value').textContent = micVolume + '%';
  $('out-volume-value').textContent = outVolume + '%';
}
$('mic-volume').oninput = () => {
  micVolume = Number($('mic-volume').value);
  save('micVolume', micVolume);
  if (micGain) micGain.gain.value = micVolume / 100;
  showVolumes();
};
$('out-volume').oninput = () => {
  outVolume = Number($('out-volume').value);
  save('outVolume', outVolume);
  calls.forEach(c => { c.audio.volume = outVolume / 100; });
  showVolumes();
};
showVolumes();
$('mic-select').onchange = () => { micId = $('mic-select').value; save('micId', micId); switchMic(); };
$('speaker-select').onchange = () => {
  speakerId = $('speaker-select').value;
  save('speakerId', speakerId);
  calls.forEach(c => useSpeaker(c.audio));
};
navigator.mediaDevices.addEventListener('devicechange', () => { if ($('settings').open) listDevices(); });
$('pick').onclick = () => $('picture').click();
$('clear-picture').onclick = () => { avatar = ''; profileChanged(); };
$('picture').onchange = async () => {
  const file = $('picture').files[0];
  $('picture').value = '';
  if (!file) return;
  try {
    avatar = cleanAvatar(await shrink(file, 96, true));
    profileChanged();
  } catch {
    status('Could not read that picture.');
  }
};

// ---------- GIFs ----------
const GIF_KEY = window.rosettaGifKey ?? '';  // a free key from developers.giphy.com turns on search
let gifChat = '', gifTimer = 0, gifSearch = 0;
function closeGifs() {
  $('gif-panel').hidden = true;
}
async function findGifs() {
  const words = $('gif-search').value.trim(), mine = ++gifSearch;
  const note = text => { $('gif-note').textContent = text; };
  note('Loading\u2026');
  try {
    const query = new URLSearchParams({ api_key: GIF_KEY, limit: '20', rating: 'pg-13', ...(words && { q: words }) });
    const response = await fetch('https://api.giphy.com/v1/gifs/' + (words ? 'search' : 'trending') + '?' + query);
    if (mine !== gifSearch) return;
    if (!response.ok) return note(response.status === 429 ? 'Too many searches. Try again later.' : 'GIF search is not working right now.');
    const { data } = await response.json();
    if (mine !== gifSearch) return;
    note(data.length ? '' : 'No GIFs found.');
    $('gif-results').replaceChildren(...data.map(gif => {
      const img = el('img', '');
      img.src = gif.images.fixed_width_small.url;
      img.alt = img.title = clean(gif.title, 80) || 'GIF';
      img.onclick = () => sendGif(gif);
      return img;
    }));
  } catch {
    if (mine === gifSearch) note('Could not reach GIF search.');
  }
}
// The GIF itself is sent, so the people you send it to don't contact GIPHY.
async function sendGif(gif) {
  const mine = peer, channel = channelId, chat = view === 'dm' ? chatId : null;
  closeGifs();
  status('Sending GIF\u2026');
  try {
    for (const version of ['fixed_width', 'fixed_width_downsampled', 'fixed_width_small']) {
      const url = new URL(gif.images[version].url);
      if (url.protocol !== 'https:' || !url.hostname.endsWith('.giphy.com')) continue;
      const file = await (await fetch(url)).blob();
      const data = cleanImage(await readFile(new Blob([file], { type: 'image/gif' })));
      if (!data) continue;
      status('');
      return sendPicture(data, mine, channel, chat);
    }
    status('That GIF is too big to send.');
  } catch {
    status('Could not send that GIF.');
  }
}
$('gif').onclick = () => {
  if (!$('gif-panel').hidden) return closeGifs();
  gifChat = chatKey();
  $('gif-panel').hidden = false;
  $('gif-search').hidden = $('gif-credit').hidden = !GIF_KEY;
  $('gif-search').value = '';
  $('gif-results').replaceChildren();
  $('gif-note').textContent = GIF_KEY ? '' : 'GIF search needs a GIPHY key. You can still send your own GIF files.';
  if (!GIF_KEY) return;
  $('gif-search').focus();
  findGifs();
};
$('gif-search').oninput = () => {
  clearTimeout(gifTimer);
  gifTimer = setTimeout(findGifs, 600);
};
$('gif-search').onkeydown = e => { if (e.key === 'Enter') e.preventDefault(); };
$('gif-file').onclick = () => { closeGifs(); $('image').accept = 'image/gif'; $('image').click(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeGifs(); });
document.addEventListener('mousedown', e => { if (!e.target.closest('#gif-panel, #gif')) closeGifs(); });

function sendPicture(data, mine, channel, chat) {
  if (chat) {
    if (chat !== chatId) return;
    sendToChat($('text').value, data, takeReply());
  } else {
    if (peer !== mine) return;
    request({ type: 'message', channel, text: $('text').value, image: data, replyTo: takeReply()?.id });
  }
  $('text').value = '';
}

$('attach').onclick = () => { $('image').accept = 'image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm'; $('image').click(); };
$('image').onchange = () => {
  const file = $('image').files[0];
  $('image').value = '';
  if (file) sendFile(file);
};
async function sendFile(file) {
  const mine = peer, channel = channelId, chat = view === 'dm' ? chatId : null;
  try {
    const data = await prepareImage(file);
    if (data) sendPicture(data, mine, channel, chat);
  } catch {
    status('Could not read that file.');
  }
}

$('icon-pick').onclick = () => $('icon-file').click();
$('icon-clear').onclick = () => { request({ type: 'icon', icon: '' }); $('title-dialog').close(); };
$('icon-file').onchange = async () => {
  const file = $('icon-file').files[0];
  $('icon-file').value = '';
  if (!file) return;
  try {
    request({ type: 'icon', icon: await shrink(file, 96, true) });
    $('title-dialog').close();
  } catch {
    status('Could not read that picture.');
  }
};

// Right-clicking a server icon offers to delete or leave it.
function openServerMenu(server, button) {
  closeMenu();
  menuServer = server;
  const action = $('server-delete');
  action.textContent = server.hosted ? 'Delete server' : 'Leave server';
  action.className = '';
  $('server-public').hidden = !server.hosted || !NAME_SERVER;
  $('server-public').textContent = server.public ? 'Make private' : 'Make public';
  $('server-listing').hidden = $('server-public').hidden || !server.public;
  const box = button.getBoundingClientRect();
  $('server-menu').style.left = Math.min(box.left, window.innerWidth - 160) + 'px';
  $('server-menu').style.top = box.bottom + 6 + 'px';
  $('server-menu').hidden = false;
}
const closeServerMenu = () => { $('server-menu').hidden = true; menuServer = null; };
$('server-delete').onclick = e => {
  e.stopPropagation();
  const action = $('server-delete');
  if (action.className !== 'red') {  // a second click is needed
    action.textContent = 'Click again';
    action.className = 'red';
    return;
  }
  const server = menuServer;
  closeServerMenu();
  if (server) remove(server);
};
document.addEventListener('click', e => { if (!$('server-menu').contains(e.target)) closeServerMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeServerMenu(); });

$('create').onclick = () => openDialog('', 'new');

function createServer(title) {
  const server = {
    code: newCode(), hosted: true, title,
    data: { channels: [{ id: 'general', name: 'general', messages: [] }] }
  };
  servers.push(server);
  save('servers', servers);
  open(server);
}

function closeMenu() {
  $('menu').hidden = true;
  menuChannel = null;
}

function openMenu(id, button) {
  menuChannel = id;
  $('menu-delete').textContent = 'Delete';
  $('menu-delete').className = '';
  $('menu-delete').disabled = state.channels.length < 2;
  $('menu').hidden = false;
  const box = button.getBoundingClientRect();
  $('menu').style.left = box.left + 'px';
  // Below the channel, or above it when there is no room.
  const below = box.bottom + 2;
  const height = $('menu').offsetHeight;
  $('menu').style.top = (below + height > window.innerHeight ? box.top - height - 2 : below) + 'px';
}

document.addEventListener('click', e => { if (!$('menu').contains(e.target)) closeMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
document.addEventListener('scroll', closeMenu, true);

// The same pop-up names a new server ('new'), or renames a server (null) or channel.
function openDialog(value, channel) {
  renaming = channel;
  $('icon-buttons').hidden = !!channel;
  $('invite-field').hidden = !!channel;
  $('new-join').hidden = channel !== 'new';
  $('new-code').value = '';
  if (!channel) $('invite-input').value = current.invite || current.code;
  $('title-input').value = value;
  $('title-input').maxLength = channel && channel !== 'new' ? 30 : 40;
  $('title-input').placeholder = channel === 'new' ? 'Server name' : 'Name';
  $('title-save').textContent = channel === 'new' ? 'Create server' : 'Save';
  $('title-dialog').showModal();
  $('title-input').select();
}
$('menu-rename').onclick = () => {
  const channel = state.channels.find(c => c.id === menuChannel);
  closeMenu();
  if (channel) openDialog(channel.name, channel.id);
};
$('menu-duplicate').onclick = () => {
  request({ type: 'duplicateChannel', channel: menuChannel });
  closeMenu();
};
$('menu-delete').onclick = e => {
  e.stopPropagation();
  const button = $('menu-delete');
  if (button.className !== 'red') {  // a second click is needed
    button.textContent = 'Click again to delete';
    button.className = 'red';
    return;
  }
  request({ type: 'deleteChannel', channel: menuChannel });
  closeMenu();
};

$('title-edit').onclick = () => openDialog(current.title || '', null);
$('voice-title').oncontextmenu = e => {
  e.preventDefault();
  if (isHost) openDialog(state.voiceName, 'voice');
};
function joinFromDialog() {
  const code = cleanInvite($('new-code').value);
  if (!code) return $('new-code').focus();
  $('title-dialog').close();
  join(code);
}
$('new-code-join').onclick = joinFromDialog;
$('new-code').onkeydown = e => {
  if (e.key !== 'Enter') return;
  e.preventDefault();  // Enter here joins instead of creating a server
  joinFromDialog();
};
$('title-cancel').onclick = () => $('title-dialog').close();
$('title-form').onsubmit = e => {
  e.preventDefault();
  const value = $('title-input').value.trim();
  if (!value) return;
  if (renaming === 'new') {
    $('title-dialog').close();
    return createServer(value);
  }
  if (renaming === null) {
    const typed = $('invite-input').value.trim();
    const code = cleanInvite(typed);
    if (typed && code.length < 3) return $('invite-input').focus();
    if (code !== (current.invite || current.code)) setInvite(code);
  }
  request({ type: 'rename', ...(renaming === 'voice' ? { voiceName: value }
    : renaming ? { channels: { [renaming]: value } } : { title: value }) });
  $('title-dialog').close();
};

$('add-channel').onclick = () => request({ type: 'newChannel' });

$('send').onsubmit = e => {
  e.preventDefault();
  if (!$('text').value.trim()) return;
  const reply = takeReply();
  if (view === 'dm') sendToChat($('text').value, undefined, reply);
  else request({ type: 'message', channel: channelId, text: $('text').value, replyTo: reply?.id });
  $('text').value = '';
};

$('voice').onclick = $('join-voice').onclick = async () => {
  if (mic) {
    stopVoice();
    request({ type: 'voiceLeave' });
    return render();
  }
  const mine = peer;
  $('join-voice').disabled = true;
  try {
    const stream = await getMic();
    if (peer !== mine) return stream.getTracks().forEach(t => t.stop());
    mic = stream;
    request({ type: 'voiceJoin' });
    render();
  } catch {
    status('Could not open your microphone.');
  } finally {
    $('join-voice').disabled = false;
  }
};

$('mute').onclick = () => {
  const t = mic.getAudioTracks()[0];
  t.enabled = !t.enabled;
  showMuted(!t.enabled);
};

function applyTheme(name) {
  const theme = ['black', 'white'].includes(name) ? name : 'grey';
  document.documentElement.dataset.theme = theme;
  $('theme-select').value = theme;
  const style = getComputedStyle(document.documentElement);
  const color = name => {  // the window frame needs six-digit colours
    const v = style.getPropertyValue(name).trim();
    return v.length === 4 ? '#' + [...v.slice(1)].map(c => c + c).join('') : v;
  };
  window.rosetta?.titleBar(color('--bar'), color('--bar-icon'));
}
$('theme-select').onchange = () => { save('theme', $('theme-select').value); applyTheme($('theme-select').value); };
applyTheme(load('theme', 'grey'));

if (window.rosetta?.ownBar) {
  $('window-bar').hidden = false;
  document.body.classList.add('own-bar');
}
window.rosetta?.onMinimized(minimized => {
  awaySince = minimized ? Date.now() : 0;
  renderMe();
  request(hello());  // tell the open server
  if (typeof startSocial === 'function') startSocial();  // and friends
});

function applySize(value) {
  const size = ['12', '13', '15', '17'].includes(value) ? value : '13';
  document.documentElement.style.setProperty('--font-size', size + 'px');
  $('size-select').value = size;
}
$('size-select').onchange = () => { save('textSize', $('size-select').value); applySize($('size-select').value); };
applySize(load('textSize', '13'));

// ---------- accounts ----------
// Each account keeps its own data. The app restarts to change between them.
async function renderAccounts() {
  const list = await window.rosetta?.accounts?.();
  $('accounts').hidden = !list;
  if (!list) return;
  $('account-list').replaceChildren(...list.slots.map(a => {
    const row = el('div', '', 'row');
    row.append(el('span', a.name || 'Account ' + a.slot));
    if (a.slot === list.active) row.append(el('span', 'Using now', 'dim'));
    else {
      row.append(el('button', 'Switch', 'del', () => window.rosetta.switchAccount(a.slot)));
      if (a.slot !== 1) row.append(sureButton('\u2715', 'Delete this account from this computer', () => window.rosetta.removeAccount(a.slot).then(renderAccounts)));
    }
    return row;
  }));
  $('account-add').hidden = list.slots.length >= 3;
}
$('account-add').onclick = () => window.rosetta.addAccount();
$('reply-cancel').onclick = () => { replyingTo = null; showReplyBar(); };
$('card').addEventListener('close', () => { cardProfile = null; });
window.rosetta?.nameAccount?.(myName());
Promise.all([window.rosetta?.readBadges?.(), window.rosetta?.isPublisher?.()]).then(([book, mine]) => {
  publisher = !!mine;
  useBadges(book);
  render();
});

window.resizeTo(960, 640);
renderMe();
render();

showChangelogAfterUpdate();

// A GIF banner is loaded after startup.
if (load('banner', '') === 'gif') {
  store('readonly', s => s.get('my-banner')).then(data => {
    banner = cleanGif(data, BANNER_GIF);
    renderEditor();
    request(hello());
  }).catch(() => {});
}
