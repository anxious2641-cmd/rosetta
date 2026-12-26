// Pictures and videos in chats, pasting and dropping them, and the back and forward arrows.

// A video keeps the same player when the chat is redrawn, so it doesn't start over.
const players = new Map();  // image id -> <video>
const toBottom = () => { $('messages').scrollTop = $('messages').scrollHeight; };
function mediaFor(id, data) {
  if (!data.startsWith('data:video/')) {
    const img = el('img', '', 'shared');
    img.alt = 'Shared image';
    img.onload = toBottom;
    img.src = data;
    return img;
  }
  let video = players.get(id);
  if (!video) {
    video = el('video', '', 'shared');
    video.controls = true;
    video.preload = 'metadata';
    video.onloadedmetadata = toBottom;
    video.src = data;
    players.set(id, video);
  }
  return video;
}

// ---------- paste and drop ----------
// A screenshot is shown first and only sent once you say so.
let pending = null;  // { file, where }

function dropPending() {
  if (pending) URL.revokeObjectURL($('pending-preview').firstChild?.src);
  pending = null;
  $('pending').hidden = true;
  $('pending-preview').replaceChildren();
}
function offerFile(file) {
  if (!file || !/^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm))$/.test(file.type)) return status('Only pictures, GIFs and MP4 or WebM videos can be sent.');
  if ($('send').hidden || document.querySelector('dialog[open]')) return;
  dropPending();
  pending = { file, where: chatKey() };
  const preview = el(file.type.startsWith('video/') ? 'video' : 'img', '');
  preview.src = URL.createObjectURL(file);
  $('pending-preview').replaceChildren(preview);
  $('pending').hidden = false;
}
$('pending-send').onclick = () => {
  const waiting = pending;
  dropPending();
  if (waiting && waiting.where === chatKey()) sendFile(waiting.file);
};
$('pending-cancel').onclick = dropPending;
document.addEventListener('paste', e => {
  const file = [...e.clipboardData?.files || []][0];
  if (!file) return;  // ordinary text pastes as usual
  e.preventDefault();
  offerFile(file);
});
// Without this, dropping a file on the window would open it in place of the app.
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => {
  e.preventDefault();
  const file = e.dataTransfer?.files[0];
  if (file) offerFile(file);
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') dropPending(); });

// ---------- back and forward ----------
const trail = [];  // places visited: { key, dm, chat } or { key, code, channel }
let spot = -1;

function place() {
  if (view === 'dm') return { key: 'dm|' + (chatId || ''), dm: true, chat: chatId };
  return current && state && channelId ? { key: current.code + '|' + channelId, code: current.code, channel: channelId } : null;
}
function showArrows() {
  $('back').disabled = spot <= 0;
  $('forward').disabled = spot >= trail.length - 1;
}
function visited() {
  const here = place();
  if (!here || here.key === trail[spot]?.key) return;
  trail.splice(spot + 1, Infinity, here);
  if (trail.length > 50) trail.shift();
  spot = trail.length - 1;
  showArrows();
}
const draw = render;
render = () => {
  draw();
  if (pending && pending.where !== chatKey()) dropPending();
  visited();
};

function travel(step) {
  const next = spot + step, to = trail[next];
  if (!to) return;
  const server = !to.dm && servers.find(s => s.code === to.code);
  // Skip places that are gone, such as a server you left.
  if (!to.dm && !server) {
    trail.splice(next, 1);
    if (step < 0) spot--;
    showArrows();
    return travel(step);
  }
  spot = next;
  showArrows();
  if (to.dm) {
    if (to.chat && (social.people[to.chat] || social.groups[to.chat])) openChat(to.chat);
    else { chatId = null; view = 'dm'; status(''); render(); }
  } else if (current === server) {
    view = 'server';
    channelId = to.channel;
    status('');
    render();
  } else {
    open(server);
    channelId = to.channel;
  }
}
$('back').onclick = () => travel(-1);
$('forward').onclick = () => travel(1);
document.addEventListener('keydown', e => {
  if (e.altKey && e.key === 'ArrowLeft') travel(-1);
  if (e.altKey && e.key === 'ArrowRight') travel(1);
});
// The side buttons on a mouse.
document.addEventListener('mouseup', e => {
  if (e.button !== 3 && e.button !== 4) return;
  e.preventDefault();
  travel(e.button === 3 ? -1 : 1);
});
showArrows();
