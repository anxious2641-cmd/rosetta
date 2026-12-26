// Private calls between friends.
// Call audio is encrypted by WebRTC (DTLS-SRTP). Each side also sends the fingerprint of its
// encryption certificate over the identity-checked friend connection, and nothing is heard
// or said until the fingerprints match, so nobody in the middle can swap in their own keys.
let pm = null;  // the current private call

const fingerprint = description => (description?.sdp.match(/a=fingerprint:(\S+ \S+)/i)?.[1] || '').toUpperCase();
const signal = (key, action, extra) => links.get(key)?.send({ type: 'call', action, ...extra });

function renderCall() {
  $('callbar').hidden = !pm;
  if (!pm) return;
  const name = nameFor(pm.key);
  $('call-text').textContent = {
    ringing: 'Calling ' + name + '...',
    incoming: name + ' is calling you',
    connecting: 'Connecting to ' + name + '...',
    live: '\u{1F512} Encrypted call with ' + name
  }[pm.phase];
  $('call-accept').hidden = pm.phase !== 'incoming';
  $('call-mute').hidden = pm.phase !== 'live';
  $('call-mute').classList.toggle('muted', pm.muted);
  $('call-mute').title = pm.muted ? 'Unmute' : 'Mute';
}

function endCall(message = '', tell = true) {
  if (!pm) return;
  const old = pm;
  pm = null;
  clearTimeout(old.timeout);
  clearInterval(old.ring);
  old.tone?.pause();
  clearInterval(old.check);
  if (tell) signal(old.key, old.phase === 'incoming' ? 'decline' : 'end');
  old.call?.close();
  old.mic?.getTracks().forEach(t => t.stop());
  if (old.audio) old.audio.srcObject = null;
  if (old.phase === 'live') playSound('leave');
  renderCall();
  if (message) status(message);
}

function newCall(key, phase) {
  const call = { key, phase, muted: false };
  call.timeout = setTimeout(() => { if (pm === call) endCall('No answer.'); }, 30000);
  return pm = call;
}

async function openCallMic(current) {
  try {
    const stream = await getMic();
    if (pm !== current) { stream.getTracks().forEach(t => t.stop()); return false; }
    stream.getAudioTracks()[0].enabled = false;  // stays silent until verified
    current.mic = stream;
    return true;
  } catch {
    if (pm === current) endCall('Could not open your microphone.');
    return false;
  }
}

async function startCall(key) {
  if (pm) return status('You are already in a call.');
  if (!links.has(key)) return status(nameFor(key) + ' isn\'t online.');
  if (mic) await $('voice').onclick();  // leave the server's voice channel first
  const current = newCall(key, 'ringing');
  renderCall();
  // What you hear while their end is ringing.
  const tone = current.tone = new Audio('calling.mp3');
  useSpeaker(tone);
  const play = () => { tone.currentTime = 0; tone.play().catch(() => {}); };
  play();
  current.ring = setInterval(play, 3000);
  if (await openCallMic(current)) signal(key, 'ring');
}

async function acceptCall() {
  const current = pm;
  if (current?.phase !== 'incoming') return;
  clearInterval(current.ring);
  if (mic) await $('voice').onclick();
  current.phase = 'connecting';
  renderCall();
  if (await openCallMic(current)) signal(current.key, 'accept');
}

function attachCall(current, call) {
  clearInterval(current.ring);  // answered: stop the calling sound
  current.tone?.pause();
  current.call = call;
  current.phase = 'connecting';
  const audio = current.audio = new Audio();
  audio.autoplay = true;
  useSpeaker(audio);
  let stream = null, sent = false;
  const started = Date.now();
  call.on('stream', s => { stream = s; });
  call.on('close', () => { if (pm === current) endCall('Call ended.', false); });
  current.check = setInterval(() => {
    const connection = call.peerConnection;
    const mine = fingerprint(connection?.localDescription), theirs = fingerprint(connection?.remoteDescription);
    if (mine && !sent) { sent = true; signal(current.key, 'fp', { fp: mine }); }
    if (Date.now() - started > 15000) return endCall('Could not set up a secure call.');
    if (!current.theirFp || !theirs || !stream) return;
    if (current.theirFp !== theirs) return endCall('Call ended: its encryption could not be verified.');
    clearInterval(current.check);
    clearTimeout(current.timeout);
    current.phase = 'live';
    audio.srcObject = stream;
    current.mic.getAudioTracks()[0].enabled = !current.muted;
    playSound('join');
    renderCall();
  }, 100);
  renderCall();
}

function receiveCall(key, msg) {
  if (!isFriend(key)) return;
  if (msg.action === 'ring') {
    if (pm) return signal(key, 'decline');
    const current = newCall(key, 'incoming');
    const ring = () => { if (cleanPresence(myPresence()) !== 'dnd') playSound('join'); };
    ring();
    current.ring = setInterval(ring, 3000);
    return renderCall();
  }
  if (pm?.key !== key) return;
  if (msg.action === 'accept' && pm.phase === 'ringing') attachCall(pm, node.call(links.get(key).peer, pm.mic, callOptions));
  else if (msg.action === 'decline') endCall(nameFor(key) + ' declined or is busy.', false);
  else if (msg.action === 'end') endCall('Call ended.', false);
  else if (msg.action === 'fp') pm.theirFp = String(msg.fp).toUpperCase();
}

// The other side's media connection, after we accepted.
function incomingMedia(call) {
  if (pm?.phase !== 'connecting' || pm.call || !pm.mic || call.peer !== links.get(pm.key)?.peer) return call.close();
  call.answer(pm.mic, callOptions);
  attachCall(pm, call);
}

$('call-accept').onclick = acceptCall;
$('call-end').onclick = () => endCall();
$('call-mute').onclick = () => {
  pm.muted = !pm.muted;
  pm.mic.getAudioTracks()[0].enabled = !pm.muted;
  renderCall();
};
$('call-start').onclick = () => startCall(chatId);
$('join-voice').addEventListener('click', () => endCall());
$('out-volume').addEventListener('input', () => { if (pm?.audio) pm.audio.volume = outVolume / 100; });
$('speaker-select').addEventListener('change', () => { if (pm?.audio) useSpeaker(pm.audio); });
$('mic-select').addEventListener('change', async () => {
  const current = pm, before = current?.mic;
  if (!before) return;
  const stream = await getMic().catch(() => null);
  if (!stream) return status('Could not switch to that microphone.');
  if (pm !== current) return stream.getTracks().forEach(t => t.stop());
  const track = stream.getAudioTracks()[0];
  track.enabled = before.getAudioTracks()[0].enabled;
  current.mic = stream;
  current.call?.peerConnection?.getSenders().find(s => s.track?.kind === 'audio')?.replaceTrack(track);
  before.getTracks().forEach(t => t.stop());
});

startSocial();  // connect only once the call functions exist
settleName(true).then(checkMail);  // confirm the username is still ours, then collect requests
