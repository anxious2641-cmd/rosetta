// Friends, private messages and group chats.
// These go directly between two apps, so both need to be open for delivery.
const USER = 'voicecall-user-';
const GROUP_LIMIT = 10;
const social = load('social', {}) || {};
social.people ||= {};   // key -> { username, name, avatar, about, since, banner, status }
social.groups ||= {};   // id -> { id, name, owner, members: [key] }
social.chats ||= {};    // chat id (key or group id) -> [message]
social.outbox ||= {};   // key -> [{ id, data }] waiting to be delivered
social.unread ||= {};
social.blocked ||= [];  // [{ key, user, code, name }]
social.removed ||= {};  // key -> true, so they find out you unfriended them

let me = null;          // { key, pub, privateKey }
let node = null, nodeName = '', chatId = null;
const links = new Map();    // key -> verified connection
const wanted = new Map();   // username -> true while adding a friend
const dialing = new Set();

const saveSocial = () => save('social', social);
const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
const signing = { name: 'ECDSA', hash: 'SHA-256' };
const keyOf = pub => pub.x + '.' + pub.y;
const bytes = text => new TextEncoder().encode(text);

// Your identity is a secret key kept on this computer. Friends remember the matching
// public key, so someone who takes your username later cannot pose as you.
const identity = (async () => {
  let saved = load('identity', null);
  if (!saved) {
    const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
    saved = { pub: await crypto.subtle.exportKey('jwk', pair.publicKey), priv: await crypto.subtle.exportKey('jwk', pair.privateKey) };
    save('identity', saved);
  }
  me = { pub: { x: saved.pub.x, y: saved.pub.y }, key: keyOf(saved.pub),
    privateKey: await crypto.subtle.importKey('jwk', saved.priv, algorithm, false, ['sign']) };
})();

const sharesGroup = key => Object.values(social.groups).some(g => g.members.includes(key));
const isFriend = key => social.people[key]?.status === 'friend';
const nameFor = key => key === me?.key ? myName() : social.people[key]?.name || 'Someone';

// ---------- connecting ----------
async function startSocial() {
  await identity;
  const username = myUsername();
  if (username === nodeName && node) {
    links.forEach(conn => conn.send({ type: 'profile', ...myProfile() }));  // share changes with friends
    return;
  }
  endCall();
  node?.destroy();
  links.clear();
  dialing.clear();
  node = null;
  nodeName = username;
  if (!username) return;
  const mine = node = new Peer(USER + username, peerOptions);
  mine.on('open', () => { if (node === mine) reconnect(); });
  mine.on('connection', conn => handshake(conn, null));
  mine.on('call', incomingMedia);
  mine.on('error', err => {
    if (node !== mine) return;
    if (err.type === 'unavailable-id') {
      status('@' + username + ' is being used by someone online, so friends can\'t reach you. Choose another username.');
      node = null;
      mine.destroy();
      setTimeout(startSocial, 30000);
    } else if (err.type === 'peer-unavailable') {
      const name = String(err.message || '').split(USER)[1];
      dialing.forEach(k => { if (!name || k === name) dialing.delete(k); });
      for (const typed of wanted.keys()) {
        if (name && typed !== name) continue;
        wanted.delete(typed);
        status('@' + typed + ' isn\'t online. You both need the app open to add each other.');
      }
    }
  });
}

function dial(username, expected) {
  if (!node || !username || dialing.has(username)) return;
  dialing.add(username);
  handshake(node.connect(USER + username, { reliable: true }), expected, username);
  setTimeout(() => dialing.delete(username), 10000);
}

// Both sides prove they hold the private key for the public key they show.
function handshake(conn, expected, dialed) {
  const nonce = crypto.randomUUID();
  let theirs = null, key = null, verified = false, queue = Promise.resolve();
  const hello = () => conn.send({ type: 'hi', pub: me.pub, nonce });
  conn.on('open', hello);
  conn.on('data', msg => {
    queue = queue.then(async () => {
      if (!msg || typeof msg !== 'object') return;
      if (verified) return isBlockedKey(key) || isBanned(key) ? undefined : receiveSocial(key, conn, msg);
      if (msg.type === 'hi' && msg.pub) {
        theirs = { x: String(msg.pub.x), y: String(msg.pub.y) };
        key = keyOf(theirs);
        // Signing our certificate fingerprint ties this identity to this encrypted connection.
        const data = bytes(String(msg.nonce) + '|' + node.id + '|' + conn.peer + '|' + fingerprint(conn.peerConnection?.localDescription));
        const sig = await crypto.subtle.sign(signing, me.privateKey, data);
        conn.send({ type: 'proof', sig: btoa(String.fromCharCode(...new Uint8Array(sig))) });
      } else if (msg.type === 'proof' && theirs) {
        const publicKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', ...theirs }, algorithm, false, ['verify']);
        const sig = Uint8Array.from(atob(msg.sig), c => c.charCodeAt(0));
        const ok = await crypto.subtle.verify(signing, publicKey, sig, bytes(nonce + '|' + conn.peer + '|' + node.id + '|' + fingerprint(conn.peerConnection?.remoteDescription)));
        if (!ok || (expected && key !== expected) || key === me.key) return conn.close();
        // Adding by username: make sure this really is the person who owns it.
        if (dialed && NAME_SERVER && wanted.has(dialed)) {
          const owner = await ownerOf(dialed);
          if (owner && owner !== key) {
            wanted.delete(dialed);
            dialing.delete(dialed);
            status('Someone else is using @' + dialed + ' right now. Request not sent.');
            return conn.close();
          }
        }
        verified = true;
        if (isBanned(key)) return conn.close();
        if (isBlockedKey(key)) return turnAway(conn);
        linked(key, conn, dialed);
      }
    }).catch(() => conn.close());
  });
  conn.on('close', () => unlink(key, conn));
}

// Lets them know they're no longer a friend, then hangs up.
function turnAway(conn) {
  conn.send({ type: 'unfriend' });
  setTimeout(() => conn.close(), 500);
}
function cutOff(key) {
  if (social.people[key]) removeFriend(key);
  social.removed[key] = true;
  const conn = links.get(key);
  if (!conn) return;
  links.delete(key);
  turnAway(conn);
}

function linked(key, conn, dialed) {
  links.set(key, conn);
  if (dialed) dialing.delete(dialed);
  conn.send({ type: 'profile', ...myProfile() });
  if (signedBadges) conn.send({ type: 'badges', signed: signedBadges });
  if (dialed && wanted.has(dialed)) delete social.removed[key];
  if (social.removed[key]) conn.send({ type: 'unfriend' });
  // Adding someone by username: now that we know who they are, send the request.
  if (dialed && wanted.delete(dialed)) {
    const person = social.people[key] ||= { username: dialed, name: dialed };
    person.username = dialed;
    if (person.status === 'friend') status('You are already friends.');
    else if (person.status === 'in') accept(key);
    else {
      person.status = 'out';
      queueFor(key, { type: 'request' });
      status('Friend request sent to @' + dialed + '.');
    }
    saveSocial();
  }
  flush(key);
  render();
}

function reconnect() {
  if (!node) return;
  for (const [key, person] of Object.entries(social.people)) {
    if (links.has(key)) flush(key);
    else if (isBlockedKey(key)) continue;
    else if (person.status === 'friend' || sharesGroup(key) || social.outbox[key]?.length) dial(person.username, key);
  }
}
setInterval(reconnect, 20000);

function unlink(key, conn) {
  if (links.get(key) !== conn) return;
  links.delete(key);
  if (pm?.key === key) endCall('Call ended.', false);
  render();
}
setInterval(() => {
  for (const [key, conn] of [...links]) {
    if (!gone(conn)) continue;
    unlink(key, conn);
    conn.close();
  }
}, 2000);

// A friend's saved profile only shows a status while you're connected to them.
const liveProfile = key => ({ ...(links.has(key) ? social.people[key] : asOffline(social.people[key] || { name: 'Someone' })), key });

// ---------- delivery ----------
function queueFor(key, data) {
  if (isBlockedKey(key)) return;
  (social.outbox[key] ||= []).push({ id: newCode() + newCode(), data });
  saveSocial();
  if (links.has(key)) flush(key);
  else dial(social.people[key]?.username, key);
}

async function flush(key) {
  const conn = links.get(key);
  for (const item of social.outbox[key] || []) {
    const data = { ...item.data };
    if (data.message?.image) {
      data.picture = images.get(data.message.image) || await store('readonly', s => s.get(data.message.image)).catch(() => '');
    }
    conn?.send({ type: 'item', id: item.id, data });
  }
}

function keepPicture(data) {
  const id = newCode() + newCode();
  images.set(id, data);
  store('readwrite', s => s.put(data, id)).catch(() => status('Could not save that image.'));
  return id;
}

function addMessage(chat, message) {
  const list = social.chats[chat] ||= [];
  if (list.some(m => m.id === message.id)) return false;
  list.push(message);
  dropImages(list.splice(0, Math.max(0, list.length - 200)));
  if (view !== 'dm' || chatId !== chat) social.unread[chat] = (social.unread[chat] || 0) + 1;
  return true;
}

// For private messages, group chats and friend requests. Quiet on Do not disturb.
let notifiedAt = 0;
function notifySound() {
  if (cleanPresence(myPresence()) === 'dnd' || Date.now() - notifiedAt < 1000) return;  // a batch dings once
  notifiedAt = Date.now();
  playSound('notify');
}

function incomingMessage(chat, from, data) {
  const m = data.message;
  const text = clean(m?.text, 1000), picture = cleanImage(data.picture);
  if (!m || (!text && !picture)) return;
  const message = { id: clean(m.id, 40), from, text };
  if (m.reply) message.reply = cleanReply(m.reply);
  if (social.chats[chat]?.some(x => x.id === message.id)) return;
  if (picture) message.image = keepPicture(picture);
  if (addMessage(chat, message) && from !== me.key) notifySound();
}

function learnGroup(from, group) {
  const id = clean(group?.id, 20);
  if (!/^[A-Z0-9]{8}$/.test(id) || !Array.isArray(group.members) || group.members.length > GROUP_LIMIT) return null;
  if (social.groups[id]) return social.groups[id].members.includes(from) ? social.groups[id] : null;
  // Only a friend can put you in a new group.
  if (!isFriend(from) || group.owner !== from || !group.members.some(m => m.key === me.key)) return null;
  const members = [];
  for (const m of group.members) {
    const key = clean(m.key, 100);
    members.push(key);
    if (key !== me.key) social.people[key] ||= { username: cleanUser(m.username), name: clean(m.name, 30), status: 'group' };
  }
  return social.groups[id] = { id, name: clean(group.name, 30) || 'Group', owner: from, members };
}

function receiveSocial(key, conn, msg) {
  if (msg.type === 'ack') {
    social.outbox[key] = (social.outbox[key] || []).filter(i => i.id !== msg.id);
    saveSocial();
    return view === 'dm' && render();
  }
  if (msg.type === 'call') return receiveCall(key, msg);
  if (msg.type === 'badges') return offeredBadges(msg.signed);
  if (msg.type === 'unfriend') {
    if (['friend', 'in'].includes(social.people[key]?.status)) removeFriend(key, false);
    return;
  }
  if (msg.type === 'getSong') return ownSong(msg.id).then(data => data && conn.send({ type: 'song', id: msg.id, data }));
  if (msg.type === 'song') return gotSong(msg.id, msg.data);
  if (msg.type === 'profile') {
    const person = social.people[key];
    const profile = { name: clean(msg.name, 30) || 'Guest', username: cleanUser(msg.username), avatar: cleanAvatar(msg.avatar),
      presence: cleanPresence(msg.presence), lastActive: cleanTime(msg.lastActive), about: clean(msg.about, 200), since: cleanDate(msg.since), banner: keepBanner(msg.banner), colors: cleanColors(msg.colors), song: cleanSong(msg.song) };
    if (person) Object.assign(person, profile);
    else conn.profile = profile;  // a stranger: only kept if they send a request
    saveSocial();
    return render();
  }
  if (msg.type !== 'item' || !msg.data) return;
  const data = msg.data;
  let person = social.people[key];
  if (data.type === 'request') {
    delete social.removed[key];
    const pending = Object.values(social.people).filter(p => p.status === 'in').length;
    if (!person && pending >= 50) return;
    person ||= social.people[key] = { ...conn.profile };
    if (person.status === 'out') { person.status = 'friend'; queueFor(key, { type: 'accept' }); }
    else if (person.status !== 'friend') {
      if (person.status !== 'in') notifySound();
      person.status = 'in';
    }
    social.unread.requests = 1;
  } else if (data.type === 'accept') {
    if (person?.status !== 'out' && person?.status !== 'friend') return;
    person.status = 'friend';
    status(person.name + ' accepted your friend request.');
  } else if (data.type === 'dm') {
    if (!isFriend(key)) return;
    incomingMessage(key, key, data);
  } else if (data.type === 'group') {
    const group = learnGroup(key, data.group);
    if (!group) return;
    if (data.message) incomingMessage(group.id, key, data);
  } else if (data.type === 'leave') {
    const group = social.groups[data.group];
    if (group) group.members = group.members.filter(k => k !== key);
  }
  conn.send({ type: 'ack', id: msg.id });
  saveSocial();
  reconnect();
  render();
}

// ---------- actions ----------
// ---------- mail: friend requests for people who are offline ----------
async function sendMail(path, message) {
  await identity;
  const data = JSON.stringify({ action: path, time: Date.now(), ...message });
  const sig = await crypto.subtle.sign(signing, me.privateKey, new TextEncoder().encode(data));
  return askNames('/' + path, { data, ...me.pub, sig: btoa(String.fromCharCode(...new Uint8Array(sig))) });
}
async function mailTo(key, kind) {
  const username = social.people[key]?.username;
  if (!NAME_SERVER || !username || (await ownerOf(username)) !== key) return false;
  try {
    return !!(await sendMail('send', { to: username, kind, name: myName(), avatar })).ok;
  } catch {
    return false;
  }
}

function takeMail(item) {
  const key = clean(item.key, 130), username = cleanUser(item.username);
  if (!key || !username || key === me.key || isBlockedKey(key) || isBanned(key)) return;
  let person = social.people[key];
  if (item.kind === 'accept') {
    if (person?.status !== 'out') return;
    person.status = 'friend';
    status(person.name + ' accepted your friend request.');
    return dial(person.username, key);
  }
  if (item.kind !== 'request') return;
  delete social.removed[key];
  if (!person) {
    if (Object.values(social.people).filter(p => p.status === 'in').length >= 50) return;
    person = social.people[key] = { username, name: clean(item.name, 30) || username, avatar: cleanAvatar(item.avatar), ...links.get(key)?.profile };
    person.status = 'in';
    social.unread.requests = 1;
    notifySound();
  } else if (person.status === 'out') {
    person.status = 'friend';  // you asked each other
    queueFor(key, { type: 'accept' });
    mailTo(key, 'accept');
  } else if (person.status === 'friend') {
    mailTo(key, 'accept');  // they lost track of the friendship
  } else {
    if (person.status !== 'in') notifySound();
    person.status = 'in';
    social.unread.requests = 1;
  }
}

let checkingMail = false;
async function checkMail() {
  if (!NAME_SERVER || !ownedName || checkingMail) return;
  checkingMail = true;
  try {
    const items = (await sendMail('inbox', {})).mail;
    if (Array.isArray(items) && items.length) {
      items.forEach(takeMail);
      saveSocial();
      render();
      await sendMail('inbox', { done: items.map(i => ({ key: i.key, time: i.time })) });
    }
  } catch {}  // offline, or the service isn't updated yet: try again later
  checkingMail = false;
}
setInterval(checkMail, 45000);

// Leaves a request with the name service. False if that person has to be online instead.
async function requestByMail(username) {
  if (!NAME_SERVER || !ownedName) return false;
  owners.delete(username);
  const key = await ownerOf(username);
  if (!key || key === me.key) return false;
  const person = social.people[key];
  if (isBlockedKey(key)) status('Unblock them first.');
  else if (person?.status === 'friend') status('You are already friends.');
  else if (person?.status === 'in') accept(key);
  else {
    let sent = false;
    try { sent = (await sendMail('send', { to: username, kind: 'request', name: myName(), avatar })).ok; } catch {}
    if (!sent) return false;
    delete social.removed[key];
    social.people[key] = { username, name: username, ...person, status: 'out' };
    saveSocial();
    dial(username, key);  // fills in their profile if they're online now
    status('Friend request sent to @' + username + '. They will get it when they open Rosetta.');
    render();
  }
  return true;
}

async function addFriend() {
  const username = cleanUser($('friend-name').value);
  if (!username) return;
  if (!nodeName) return status('Set your own username first: click your name at the bottom left.');
  if (username === nodeName) return status('That is your own username.');
  if (!node) return status('Still connecting. Try again in a moment.');
  $('friend-name').value = '';
  status('Looking for @' + username + '...');
  if (await requestByMail(username)) return;
  wanted.set(username, true);
  const known = [...links].find(([key]) => social.people[key]?.username === username);
  if (known) return linked(known[0], known[1], username);
  dialing.delete(username);
  dial(username, null);
}

function accept(key) {
  mailTo(key, 'accept');
  delete social.removed[key];
  social.people[key].status = 'friend';
  queueFor(key, { type: 'accept' });
  saveSocial();
  render();
}

function removeFriend(key, tell = true) {
  if (social.people[key]?.status === 'out') mailTo(key, 'cancel');
  if (pm?.key === key) endCall();
  if (tell && ['friend', 'in'].includes(social.people[key]?.status)) {
    social.removed[key] = true;
    links.get(key)?.send({ type: 'unfriend' });
  }
  dropImages(social.chats[key] || []);
  delete social.chats[key];
  delete social.outbox[key];
  delete social.unread[key];
  if (sharesGroup(key)) social.people[key].status = 'group';
  else {
    delete social.people[key];
    const conn = links.get(key);
    links.delete(key);
    if (conn) setTimeout(() => conn.close(), 500);  // time for the message above to leave
  }
  if (chatId === key) chatId = null;
  saveSocial();
  render();
}

const groupData = group => ({ id: group.id, name: group.name, owner: group.owner, members: group.members.map(key => ({
  key, username: key === me.key ? nodeName : social.people[key]?.username, name: nameFor(key) })) });

function sendToChat(text, picture, reply) {
  text = clean(text, 1000);
  if (!chatId || (!text && !picture)) return;
  const message = { id: newCode() + newCode(), from: me.key, text };
  if (reply) message.reply = cleanReply(reply);
  if (picture) message.image = keepPicture(picture);
  const group = social.groups[chatId];
  addMessage(chatId, message);
  if (group) group.members.filter(k => k !== me.key).forEach(k => queueFor(k, { type: 'group', group: groupData(group), message }));
  else if (isFriend(chatId)) queueFor(chatId, { type: 'dm', message });
  saveSocial();
  render();
}

function createGroup(name, keys) {
  const group = { id: newCode(), name: clean(name, 30) || 'Group', owner: me.key, members: [me.key, ...keys] };
  social.groups[group.id] = group;
  keys.forEach(k => queueFor(k, { type: 'group', group: groupData(group) }));
  saveSocial();
  openChat(group.id);
}

function leaveGroup(id) {
  const group = social.groups[id];
  group.members.filter(k => k !== me.key).forEach(k => queueFor(k, { type: 'leave', group: id }));
  dropImages(social.chats[id] || []);
  delete social.groups[id];
  delete social.chats[id];
  delete social.unread[id];
  if (chatId === id) chatId = null;
  saveSocial();
  render();
}

function openChat(id) {
  view = 'dm';
  chatId = id;
  delete social.unread[id];
  saveSocial();
  status('');
  render();
}

// ---------- screen ----------
// A button that asks for a second click before doing something permanent.
function sureButton(label, title, action) {
  const button = el('button', label, 'del', () => {
    if (button.classList.contains('red')) return action();
    button.textContent = 'Sure?';
    button.classList.add('red');
    setTimeout(() => { button.textContent = label; button.classList.remove('red'); }, 3000);
  });
  button.title = title;
  return button;
}

function chatRow(id, profile, online, remove) {
  const row = el('div', '', 'row');
  const button = el('button', '', 'item' + (chatId === id ? ' on' : ''), () => openChat(id));
  button.append(picture(profile), el('span', profile.name));
  if (online !== null) {
    const state = online ? cleanPresence(profile.presence) : 'offline';
    button.append(el('span', '', 'presence ' + state));
    if (online) button.children[1].append(lastActive(profile));
  }
  if (social.unread[id]) button.append(el('span', String(social.unread[id]), 'badge'));
  row.append(button, remove);
  return row;
}

function unreadTotal() {
  const requests = Object.values(social.people).filter(p => p.status === 'in').length;
  return requests + Object.entries(social.unread).reduce((n, [k, v]) => k === 'requests' ? n : n + v, 0);
}

function renderBadge() {
  const total = unreadTotal();
  $('dm-badge').textContent = total || '';
  $('dm-badge').hidden = !total;
  $('dm-button').classList.toggle('on', view === 'dm');
}

// The friend you're chatting with, down the right-hand side.
function renderSidePanel() {
  const show = isFriend(chatId);
  $('dm-profile').hidden = !show;
  if (!show) return;
  const profile = liveProfile(chatId), state = cleanPresence(profile.presence);
  setBanner('side-banner', profile.banner);
  $('side-picture').replaceChildren(picture(profile), el('span', '', 'presence ' + state));
  $('side-name').textContent = profile.name;
  $('side-username').replaceChildren(shownUsername(profile) ? '@' + profile.username : '', ...badgesFor(chatId).map(badgeIcon));
  $('side-status').replaceChildren(presenceName[state], lastActive(profile));
  $('side-about').textContent = clean(profile.about, 200);
  $('side-about-title').hidden = !$('side-about').textContent;
  $('side-since').textContent = showDate(profile.since);
  paintCard($('dm-profile'), profile.colors);
}

function renderSocial() {
  $('social').hidden = false;
  $('inside').hidden = $('title-bar').hidden = true;
  $('voice-controls').hidden = !mic;
  const people = Object.entries(social.people);
  $('friend-hint').textContent = nodeName ? 'Your username: @' + nodeName : 'Set a username in your profile to add friends.';
  $('requests').replaceChildren(...people.filter(([, p]) => p.status === 'in' || p.status === 'out').map(([key, p]) => {
    const row = person(liveProfile(key));
    row.children[0].onclick = () => showCard(liveProfile(key));
    if (p.status === 'in') row.append(el('button', '\u2713', 'del', () => accept(key)));
    else row.append(el('span', 'sent', 'dim'));
    row.append(sureButton('\u2715', p.status === 'in' ? 'Decline' : 'Cancel', () => removeFriend(key)));
    return row;
  }));
  $('friends').replaceChildren(...people.filter(([, p]) => p.status === 'friend').map(([key, p]) =>
    chatRow(key, p, links.has(key), sureButton('\u2715', 'Remove friend', () => removeFriend(key)))));
  $('groups').replaceChildren(...Object.values(social.groups).map(g =>
    chatRow(g.id, { name: g.name }, null, sureButton('\u2715', 'Leave group', () => leaveGroup(g.id)))));

  const group = social.groups[chatId];
  const open = group || isFriend(chatId);
  $('send').hidden = !open;
  $('chat-head').hidden = !isFriend(chatId);
  if (isFriend(chatId)) {
    $('chat-name').textContent = nameFor(chatId);
    if (links.has(chatId)) $('chat-name').append(lastActive(social.people[chatId]));
    $('call-start').disabled = !links.has(chatId);
  }
  $('online').hidden = !group;
  renderSidePanel();
  if (group) {
    $('online-count').textContent = 'Members: ' + group.members.length;
    $('online-names').replaceChildren(...group.members.map(key => {
      const profile = key === me.key ? { ...myProfile(), key } : liveProfile(key);
      const row = person(profile);
      row.onclick = () => showCard(profile);
      return row;
    }));
  }
  if (!open) {
    showReplyBar();
    $('messages').replaceChildren(el('div', 'Pick a friend or group to start chatting.', 'dim'));
    return renderBadge();
  }
  const messages = (social.chats[chatId] || []).filter(m => !isBlockedKey(m.from));
  showReplyBar();
  $('messages').replaceChildren(...messages.map(m => {
    const profile = m.from === me.key ? { ...myProfile(), key: me.key } : liveProfile(m.from);
    const row = person(profile, m.text);
    row.classList.add('message');
    row.children[0].onclick = () => showCard(profile);
    addQuote(row, m.reply, isBlockedKey(m.reply?.from));
    if (m.image) attachPicture(row, m.image);
    if (social.outbox && Object.values(social.outbox).some(q => q.some(i => i.data.message?.id === m.id))) {
      row.children[1].append(el('div', 'Waiting to be delivered', 'dim'));
    }
    row.append(replyButton(m, profile.name), sureButton('\u2715', 'Delete for me', () => {
      dropImages(social.chats[chatId].splice(social.chats[chatId].indexOf(m), 1));
      for (const key of Object.keys(social.outbox)) social.outbox[key] = social.outbox[key].filter(i => i.data.message?.id !== m.id);
      saveSocial();
      render();
    }));
    return row;
  }));
  animate('messages', messages.map(m => m.id));
  $('messages').scrollTop = $('messages').scrollHeight;
  renderBadge();
}

async function attachPicture(row, id) {
  if (images.has(id)) return row.children[1].append(mediaFor(id, images.get(id)));
  const spot = el('div', '');
  row.children[1].append(spot);
  const data = images.has(id) ? images.get(id) : await store('readonly', s => s.get(id)).catch(() => '');
  if (data) { images.set(id, data); }
  if (data) spot.replaceWith(mediaFor(id, data));
}

$('dm-button').onclick = () => {
  checkMail();
  view = 'dm';
  delete social.unread.requests;
  if (chatId) delete social.unread[chatId];
  status('');
  render();
};
$('add-friend').onsubmit = e => { e.preventDefault(); addFriend(); };
$('new-group').onclick = () => {
  const friends = Object.entries(social.people).filter(([, p]) => p.status === 'friend');
  if (!friends.length) return status('Add a friend first.');
  $('group-name').value = '';
  $('group-friends').replaceChildren(...friends.map(([key, p]) => {
    const label = el('label', '', 'row');
    const box = el('input', '');
    box.type = 'checkbox';
    box.value = key;
    label.append(box, picture(p), el('span', p.name));
    return label;
  }));
  $('group-dialog').showModal();
};
$('chat-name').onclick = () => showCard(liveProfile(chatId));
$('side-full').onclick = () => showCard(liveProfile(chatId));
$('group-cancel').onclick = () => $('group-dialog').close();
$('group-form').onsubmit = e => {
  e.preventDefault();
  const keys = [...$('group-friends').querySelectorAll('input:checked')].map(b => b.value);
  if (!keys.length || keys.length >= GROUP_LIMIT) return status('Pick 1 to ' + (GROUP_LIMIT - 1) + ' friends.');
  $('group-dialog').close();
  createGroup($('group-name').value, keys);
};

renderBadge();
