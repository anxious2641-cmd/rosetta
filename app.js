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
  if (found) render();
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
  if (replyingTo && replyingTo.chat !== chatKey()) replyingTo = null;
  $('reply-bar').hidden = !replyingTo;
  if (replyingTo) $('reply-text').textContent = 'Replying to ' + replyingTo.name + ': ' + replyingTo.text;
}
function replyButton(m, name) {
  const button = el('button', '\u21a9', 'del', () => {
    replyingTo = { chat: chatKey(), id: m.id, name, text: (m.text || 'Image').slice(0, 100), from: m.from || '' };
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
function cleanBook(book) {
  const badges = (Array.isArray(book?.badges) ? book.badges : []).slice(0, 50)
    .map(b => ({ id: clean(b.id, 20), name: clean(b.name, 20), emoji: clean(b.emoji, 8), color: cleanHex(b.color) || '#8b7cf6' }))
    .filter(b => b.id && b.name);
  const given = {};
  for (const [key, ids] of Object.entries(book?.given || {})) {
    const kept = (Array.isArray(ids) ? ids : []).filter(id => badges.some(b => b.id === id));
    if (kept.length && key.length < 130) given[key] = kept;
  }
  return { badges, given };
}
const badgesFor = key => (key && badgeBook.given[key] || []).map(id => badgeBook.badges.find(b => b.id === id)).filter(Boolean);
function badgeChip(badge, short) {
  const chip = el('span', short ? badge.emoji || badge.name[0] : (badge.emoji + ' ' + badge.name).trim(), short ? 'chip short' : 'chip');
  chip.title = badge.name;
  if (!short) chip.style.borderColor = badge.color;
  if (!short) chip.style.background = badge.color + '40';
  return chip;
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
  $('card-badges').replaceChildren(...badgesFor(key).map(b => badgeChip(b)));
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
  $('badge-hint').textContent = key ? 'Click a badge to give it or take it back. Publish an update to send changes.'
    : 'They need the newest version, and to be online, before you can give them a badge.';
  $('badge-form').hidden = !key;
  $('badge-toggles').replaceChildren(...(key ? badgeBook.badges : []).map(badge => {
    const has = badgeBook.given[key]?.includes(badge.id);
    const row = el('span', '', 'row');
    const toggle = el('button', (badge.emoji + ' ' + badge.name).trim(), has ? 'on' : '', () => {
      const ids = badgeBook.given[key] || [];
      badgeBook.given[key] = has ? ids.filter(id => id !== badge.id) : [...ids, badge.id];
      saveBook();
    });
    row.append(toggle, sureButton('\u2715', 'Delete this badge for everyone', () => {
      badgeBook.badges = badgeBook.badges.filter(b => b.id !== badge.id);
      saveBook();
    }));
    return row;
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
const myProfile = () => ({ presence: autoIdle() ? 'idle' : cleanPresence(myPresence()), lastActive: autoIdle() ? awaySince : 0, name: myName(), username: cleanUser($('username').value), avatar,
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
  info.append(el('b', profile.name), ' ', el('span', profile.username ? '@' + profile.username : '', 'dim'));
  info.append(...badgesFor(keyFor(profile)).map(b => badgeChip(b, true)));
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
function renderMe() {
  const me = person({ ...myProfile(), ...(serverUsername !== null && { username: serverUsername }) });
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
const cleanImage = v => typeof v === 'string' && v.startsWith('data:image/jpeg;base64,') && v.length < 400000 ? v : cleanGif(v, 4200000);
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
  for (const size of [1000, 700, 500]) {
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
      const img = el('img', '', 'shared');
      img.alt = 'Shared image';
      img.onload = () => { $('messages').scrollTop = $('messages').scrollHeight; };
      img.src = data;
      row.children[1].append(img);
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
  const missing = () => {
    if (lookup !== finder) return;
    // Servers without a custom code are reached by their original 8-character code.
    if (/^[A-Z0-9]{8}$/.test(key)) return found(key);
    stopLookup();
    status('No server found with that code, or its owner is offline.');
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
  $('join-voice').hidden = !!mic;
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
  if (server.hosted) server.data.channels.forEach(c => dropImages(c.messages));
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
    if (hostLink && gone(hostLink)) fail('The server went offline.');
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
  if (isHost) handle(peer.id, msg);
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
    if (err.type === 'peer-unavailable' && !state) fail('That server is offline. Its owner needs to have it open.');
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
      return;
    }
    hostLink = mine.connect(PREFIX + server.code, { reliable: true });
    hostLink.on('open', () => request(hello()));
    hostLink.on('data', msg => { if (peer === mine) receive(msg); });
    hostLink.on('close', () => { if (peer === mine) fail('The server went offline.'); });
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
    $('app-version').textContent = v ? 'Version: ' + new Date(v).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  });
  renderBlocked();
  renderAccounts();
  listDevices();
};
$('settings-close').onclick = () => $('settings').close();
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

$('attach').onclick = () => $('image').click();
$('image').onchange = async () => {
  const file = $('image').files[0];
  $('image').value = '';
  if (!file) return;
  const mine = peer, channel = channelId, chat = view === 'dm' ? chatId : null;
  try {
    const data = await prepareImage(file);
    if (!data) return;
    if (chat) {
      if (chat !== chatId) return;
      sendToChat($('text').value, data, takeReply());
    } else {
      if (peer !== mine) return;
      request({ type: 'message', channel, text: $('text').value, image: data, replyTo: takeReply()?.id });
    }
    $('text').value = '';
  } catch {
    status('Could not read that image.');
  }
};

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
  window.rosetta?.titleBar(color('--void'), color('--text'));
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
$('badge-form').onsubmit = e => {
  e.preventDefault();
  const key = keyFor(cardProfile) || (isOwn(cardProfile) ? me?.key : ''), name = $('badge-name').value.trim();
  if (!key || !name) return;
  const id = newCode();
  badgeBook.badges.push({ id, name, emoji: $('badge-emoji').value.trim(), color: $('badge-color').value });
  badgeBook.given[key] = [...(badgeBook.given[key] || []), id];
  $('badge-name').value = $('badge-emoji').value = '';
  saveBook();
};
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

// A GIF banner is loaded after startup.
if (load('banner', '') === 'gif') {
  store('readonly', s => s.get('my-banner')).then(data => {
    banner = cleanGif(data, BANNER_GIF);
    renderEditor();
    request(hello());
  }).catch(() => {});
}
