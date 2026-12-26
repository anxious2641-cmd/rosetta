// Keeps servers reachable while their owner is away. The owner's app leaves a copy with the
// Cloudflare service; others read it and post text there until the owner is back. The owner
// stays the owner: only their app can change the server, and it merges the posts in.
let cloud = false;  // true while looking at the stored copy of a server
let cloudSeen = '', cloudTimer = null, cloudTicks = 0;

function cloudStop() {
  cloud = false;
  cloudSeen = '';
  clearInterval(cloudTimer);
}

// ---------- members ----------
async function cloudOpen(server) {
  const channel = channelId;
  disconnect();
  current = server;
  channelId = channel;
  cloud = true;
  status('The owner is away. Loading the server...');
  render();
  if (!await cloudLoad(server)) {
    if (current === server && cloud) fail('That server is offline, and no copy of it has been saved yet.');
    return;
  }
  if (current !== server || !cloud) return;
  cloudTicks = 0;
  cloudTimer = setInterval(() => {
    if (awaySince) return;  // no need to keep asking while minimized
    cloudLoad(server);
    if (++cloudTicks % 4 === 0) lookForOwner(server);
  }, 4000);
}

async function cloudLoad(server) {
  let found;
  try { found = await signedAsk('server', { code: server.code }); } catch { return false; }
  if (current !== server || !cloud) return false;
  if (found.gone) {
    forget(server);
    fail('The owner deleted this server.');
    return false;
  }
  if (!found.snapshot) return false;
  const text = found.snapshot + JSON.stringify(found.posts);
  if (text === cloudSeen) return true;
  cloudSeen = text;
  const copy = JSON.parse(found.snapshot);
  const channels = copy.channels || [];
  for (const post of found.posts) {
    const channel = channels.find(c => c.id === post.channel);
    if (!channel || channel.messages.some(m => m.id === post.id)) continue;
    const user = 'away-' + post.key.slice(0, 16);
    copy.profiles[user] ||= { name: clean(post.name, 30) || 'Guest', username: cleanUser(post.username), avatar: cleanAvatar(post.avatar), user };
    const entry = { id: post.id, name: clean(post.name, 30) || 'Guest', user, text: clean(post.text, 1000) };
    const original = post.replyTo && channel.messages.find(m => m.id === post.replyTo);
    if (original) entry.reply = { id: original.id, name: original.name, text: (original.text || 'Image').slice(0, 100), from: original.user };
    channel.messages.push(entry);
  }
  state = { channels, voice: [], online: [], profiles: copy.profiles || {}, voiceName: copy.voiceName || 'Voice', voiceIds: [], voiceUsers: [] };
  server.title = copy.title;
  server.icon = cleanAvatar(copy.icon);
  server.invite = cleanInvite(copy.invite);
  if (!servers.includes(server)) servers.push(server);
  save('servers', servers);
  status('The owner is away. You can read and send text messages.');
  render();
  checkProofs(Object.values(state.profiles));
  return true;
}

// Switches back to the live server as soon as the owner's app has it open again.
function lookForOwner(server) {
  const probe = new Peer(peerOptions);
  const stop = setTimeout(() => probe.destroy(), 8000);
  probe.on('error', () => probe.destroy());
  probe.on('open', () => probe.connect(PREFIX + server.code).on('open', () => {
    clearTimeout(stop);
    probe.destroy();
    if (current !== server || !cloud) return;
    const before = view, channel = channelId;
    disconnect();
    open(server);
    channelId = channel;
    view = before;
    render();
  }));
}

// What can be done while the owner is away: sending text.
async function cloudRequest(msg) {
  if (msg.type !== 'message') return;
  const server = current, text = clean(msg.text, 1000);
  if (msg.image) status('Pictures and videos can only be sent while the owner is online.');
  if (!text) return;
  try {
    const result = await signedAsk('post', { code: server.code, channel: msg.channel, text, replyTo: msg.replyTo, name: myName(), avatar, userId });
    if (!result.ok) throw new Error('refused');
    await cloudLoad(server);
  } catch {
    if (current !== server) return;
    status('That message did not send. Try again.');
    if (!$('text').value) $('text').value = text;
  }
}

async function findAway(code) {
  if (!NAME_SERVER) return '';
  try { return (await askNames('/find?c=' + encodeURIComponent(code))).code || ''; } catch { return ''; }
}

// ---------- the owner ----------
let backupTimer = null;
const backedUp = new Map();  // code -> what was last saved

function copyOf(server) {
  const data = server.data;
  const build = (count, avatars) => JSON.stringify({
    title: server.title, icon: data.icon || '', invite: data.invite || '', voiceName: data.voiceName || 'Voice',
    channels: data.channels.map(c => ({ id: c.id, name: c.name, messages: c.messages.slice(-count).map(({ image, ...m }) =>
      image ? { ...m, text: (m.text + ' [attachment: shows when the owner is online]').trim() } : m) })),
    profiles: Object.fromEntries(Object.entries(data.profiles || {}).map(([user, p]) => [user,
      { name: p.name, username: p.username, avatar: avatars ? p.avatar : '', user, ident: p.ident, colors: p.colors, about: p.about, since: p.since }])),
  });
  // The service only takes so much, so keep fewer old messages if a server is very full.
  for (const count of [100, 50, 20, 5]) {
    const copy = build(count, true);
    if (copy.length < 600000) return copy;
  }
  return build(5, false);
}

async function backupNow(server) {
  if (!NAME_SERVER || !server?.hosted || !servers.includes(server)) return false;
  const snapshot = copyOf(server);
  if (backedUp.get(server.code) === snapshot) return true;
  try {
    if (!(await signedAsk('backup', { code: server.code, invite: server.data.invite || '', snapshot })).ok) return false;
    backedUp.set(server.code, snapshot);
    return true;
  } catch {
    return false;
  }
}

function cloudBackup() {
  const server = current;
  clearTimeout(backupTimer);
  backupTimer = setTimeout(() => backupNow(server), 1500);
}

// Brings in what people wrote while the owner was away.
let collecting = false;
async function cloudCollect() {
  const server = current;
  if (collecting || !NAME_SERVER || !isHost || !state) return;
  collecting = true;
  try {
    const { posts = [] } = await signedAsk('collect', { code: server.code });
    if (posts.length && current === server && state) {
      let added = false;
      for (const post of posts) {
        const channel = state.channels.find(c => c.id === post.channel);
        if (!channel || channel.messages.some(m => m.id === post.id)) continue;
        const user = publicId(clean(post.userId, 40) || post.key);
        const profiles = server.data.profiles ||= {};
        profiles[user] ||= { name: clean(post.name, 30) || 'Guest', username: cleanUser(post.username), avatar: cleanAvatar(post.avatar), user, presence: 'offline' };
        const entry = { id: post.id, name: clean(post.name, 30) || 'Guest', user, text: clean(post.text, 1000) };
        const original = post.replyTo && channel.messages.find(m => m.id === post.replyTo);
        if (original) entry.reply = { id: original.id, name: original.name, text: (original.text || 'Image').slice(0, 100), from: original.user };
        channel.messages.push(entry);
        dropImages(channel.messages.splice(0, Math.max(0, channel.messages.length - 200)));
        added = true;
      }
      if (added) publish();
      // Only clear them from the service once the saved copy has them.
      if (await backupNow(server)) await signedAsk('collect', { code: server.code, done: posts.map(p => p.id) });
    }
  } catch {}  // offline, or the service isn't updated yet: try again later
  collecting = false;
}
setInterval(cloudCollect, 15000);

function cloudDrop(code) {
  if (NAME_SERVER) signedAsk('drop', { code }).catch(() => {});
}

// ---------- public servers ----------
// Nothing is listed unless its owner chooses to make it public.
let publicServers = [];

async function setPublic(server, open) {
  status(open ? 'Listing your server...' : 'Removing it from the list...');
  try {
    if (open && !await backupNow(server)) throw new Error('no copy');
    if (!(await signedAsk('list', { code: server.code, open })).ok) throw new Error('refused');
    server.public = open;
    save('servers', servers);
    status(open ? (server.title || 'Your server') + ' is now public. Anyone using Rosetta can join it.' : 'It is no longer in the public list.');
  } catch {
    status('Could not change that. Check that your Cloudflare Worker has the newest names-worker.js.');
  }
}

function renderPublic() {
  const words = $('public-search').value.trim().toLowerCase();
  const found = publicServers.filter(s => s.title.toLowerCase().includes(words));
  $('public-list').replaceChildren(...found.map(s => {
    const row = el('div', '', 'row'), info = el('div', '', 'info');
    const known = servers.find(x => x.code === s.code);
    info.append(el('b', s.title), el('div', s.members + (s.members === 1 ? ' member' : ' members'), 'dim'));
    row.append(picture({ avatar: s.icon, name: s.title }), info, el('button', known ? 'Open' : 'Join', '', () => {
      $('public').close();
      stopLookup();
      open(known || { code: s.code, hosted: false, title: s.title });
    }));
    return row;
  }));
  $('public-note').textContent = found.length ? '' : words ? 'No server has that name.' : 'No public servers yet.';
}

async function showPublic() {
  publicServers = [];
  $('public-search').value = '';
  $('public-list').replaceChildren();
  $('public-note').textContent = 'Loading...';
  $('public').showModal();
  try {
    const { servers: list } = await askNames('/public');
    publicServers = list.filter(s => /^[A-Z0-9]{8}$/.test(s.code)).map(s => ({
      code: s.code, title: clean(s.title, 40) || s.code, icon: cleanAvatar(s.icon), members: Number(s.members) || 0 }));
    renderPublic();
  } catch {
    $('public-note').textContent = 'Could not load the list. Try again in a moment.';
  }
}

$('discover').onclick = showPublic;
$('public-search').oninput = renderPublic;
$('public-close').onclick = () => $('public').close();
$('public').onclick = e => { if (e.target === $('public')) { const b = $('public').getBoundingClientRect(); if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) $('public').close(); } };
$('server-public').onclick = e => {
  e.stopPropagation();
  const server = menuServer;
  closeServerMenu();
  if (server) setPublic(server, !server.public);
};
