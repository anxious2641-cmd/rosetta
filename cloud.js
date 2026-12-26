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
    about: data.about || '', banner: data.banner || '',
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
// Banners come from strangers, so only a plain small JPEG gets through.
const cleanCover = v => cleanBanner(v) && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v) ? v : '';
let publicServers = [], publicLoad = 0;

async function setPublic(server, open) {
  status(open ? 'Saving your public page...' : 'Removing it from the list...');
  try {
    if (open && !await backupNow(server)) throw new Error('no copy');
    const result = await signedAsk('list', { code: server.code, open });
    if (!result.ok) throw new Error('refused');
    server.public = open;
    save('servers', servers);
    status(open ? (server.title || 'Your server') + ' is public. Anyone using Rosetta can join it.' : 'It is no longer in the public list.');
  } catch {
    status('Could not change that. Check that your Cloudflare Worker has the newest names-worker.js.');
  }
}

// ---------- the owner's public page ----------
let listed = null, cover = '';

function showCover() {
  const image = el('img', '');
  image.alt = '';
  image.src = cover;
  $('listing-cover').replaceChildren(...(cover ? [image] : []));
  $('cover-clear').hidden = !cover;
}

function openListing(server) {
  listed = server;
  cover = cleanCover(server.data.banner);
  $('listing-about').value = server.data.about || '';
  $('listing-save').textContent = server.public ? 'Save' : 'Make public';
  showCover();
  $('listing').showModal();
}

// Cuts the middle out of a picture, in the shape of a banner.
async function makeCover(file) {
  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = 200;
  const scale = Math.max(canvas.width / image.width, canvas.height / image.height);
  const w = image.width * scale, h = image.height * scale;
  const g = canvas.getContext('2d');
  g.fillStyle = '#222';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(image, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  for (const quality of [0.8, 0.65, 0.5, 0.35]) {
    const made = cleanCover(canvas.toDataURL('image/jpeg', quality));
    if (made) return made;
  }
  throw new Error('too detailed');
}

$('cover-pick').onclick = () => $('cover-file').click();
$('cover-clear').onclick = () => { cover = ''; showCover(); };
$('cover-file').onchange = async () => {
  const file = $('cover-file').files[0];
  $('cover-file').value = '';
  if (!file) return;
  try {
    cover = await makeCover(file);
    showCover();
  } catch {
    status('Could not read that picture.');
  }
};
$('listing-cancel').onclick = () => $('listing').close();
$('listing-form').onsubmit = e => {
  e.preventDefault();
  const server = listed;
  $('listing').close();
  if (!server || !servers.includes(server)) return;
  server.data.about = clean($('listing-about').value, 120);
  server.data.banner = cover;
  save('servers', servers);
  setPublic(server, true);
};

// ---------- browsing ----------
function serverCard(s) {
  const known = servers.find(x => x.code === s.code);
  const go = () => {
    $('public').close();
    stopLookup();
    open(known || { code: s.code, hosted: false, title: s.title });
  };
  const card = el('div', '', 'server-card'), top = el('div', '', 'cover');
  if (s.banner) {
    const image = el('img', '');
    image.alt = '';
    image.src = s.banner;
    top.append(image);
  } else {
    // Servers without a banner each get their own colour.
    const hue = 240 + [...s.code].reduce((n, c) => n + c.charCodeAt(0), 0) * 13 % 90;
    top.style.background = `linear-gradient(135deg, hsl(${hue} 65% 34%), hsl(${hue + 35} 80% 62%))`;
  }
  const icon = el('div', '', 'server-icon'), info = el('div', '', 'info'), foot = el('div', '', 'foot');
  icon.append(picture({ avatar: s.icon, name: s.title }));
  info.append(el('b', s.title), el('div', s.about, 'about'));
  foot.append(el('span', s.members + (s.members === 1 ? ' member' : ' members'), 'dim'), el('button', known ? 'Open' : 'Join', ''));
  card.append(top, icon, info, foot);
  card.onclick = go;
  return card;
}

function renderPublic() {
  const words = $('public-search').value.trim().toLowerCase();
  const found = publicServers.filter(s => (s.title + ' ' + s.about).toLowerCase().includes(words));
  $('public-heading').textContent = words ? 'Search results' : 'Popular servers';
  $('public-list').replaceChildren(...found.map(serverCard));
  $('public-note').textContent = found.length ? '' : words ? 'No server matches that.' : 'No public servers yet.';
}

// The banner and description are part of the saved copy of each server, which the Worker hands out.
async function fillCards(list, load) {
  for (let i = 0; i < list.length; i += 4) {
    await Promise.all(list.slice(i, i + 4).map(async s => {
      try {
        const copy = JSON.parse((await signedAsk('server', { code: s.code })).snapshot);
        s.about = clean(copy.about, 120);
        s.banner = cleanCover(copy.banner);
      } catch {}  // the card just stays plain
    }));
    if (load !== publicLoad || !$('public').open) return;
    renderPublic();
  }
}

async function showPublic() {
  const load = ++publicLoad;
  publicServers = [];
  $('public-search').value = '';
  $('public-heading').textContent = 'Popular servers';
  $('public-list').replaceChildren();
  $('public-note').textContent = 'Loading...';
  $('public').showModal();
  $('public-scroll').scrollTop = 0;
  try {
    const { servers: list } = await askNames('/public');
    publicServers = list.filter(s => /^[A-Z0-9]{8}$/.test(s.code)).map(s => ({
      code: s.code, title: clean(s.title, 40) || s.code, icon: cleanAvatar(s.icon), members: Number(s.members) || 0,
      about: clean(s.about, 120), banner: cleanCover(s.banner) }));
    if (load !== publicLoad) return;
    renderPublic();
    fillCards(publicServers.slice(0, 40), load);
  } catch {
    $('public-note').textContent = 'Could not load the list. Try again in a moment.';
  }
}

$('discover').onclick = showPublic;
$('public-search').oninput = renderPublic;
$('public-close').onclick = () => $('public').close();
$('server-public').onclick = e => {
  e.stopPropagation();
  const server = menuServer;
  closeServerMenu();
  if (!server) return;
  if (server.public) setPublic(server, false);
  else openListing(server);
};
$('server-listing').onclick = e => {
  e.stopPropagation();
  const server = menuServer;
  closeServerMenu();
  if (server) openListing(server);
};
