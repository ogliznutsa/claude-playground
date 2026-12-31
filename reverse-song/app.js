'use strict';

const MAX_SECONDS = 60;
const CHUNK_CHOICES = [2, 3];
const MIN_TAIL_SECONDS = 1;
const CHUNK_KEY = 'reverse-song.chunk-seconds';

const $ = (id) => document.getElementById(id);

let audioCtx = null;
let recording = null; // { rec } while the microphone is live
let playing = null;   // { buffer, raf, button, canvas }
let clockTimer = null;

// All takes are mono AudioBuffers.
const takes = { original: null, originalRev: null, imitation: null, final: null };

// The flipped line cut into short pieces: { rev, mine, canvas, mineCanvas }.
let chunks = [];
let chunkSeconds = 3;
let currentStep = 1;

// ---------- audio helpers ----------

function getCtx() {
  // Must be created or resumed from a user gesture.
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  return audioCtx;
}

function decode(arrayBuffer) {
  // Callback form: older Safari has no promise-returning decodeAudioData.
  return new Promise((resolve, reject) => getCtx().decodeAudioData(arrayBuffer, resolve, reject));
}

function bufferFrom(samples, sampleRate) {
  const buf = getCtx().createBuffer(1, samples.length, sampleRate);
  buf.getChannelData(0).set(samples);
  return buf;
}

// Cuts leading/trailing silence (it would become a confusing pause after the
// flip) and brings quiet voices up to a common level.
function tidy(buffer) {
  const data = buffer.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  if (peak < 0.005) return bufferFrom(new Float32Array(1), buffer.sampleRate);

  const threshold = Math.max(0.015, peak * 0.08);
  const pad = Math.floor(buffer.sampleRate * 0.12);
  let start = 0;
  let end = data.length - 1;
  while (start < end && Math.abs(data[start]) < threshold) start++;
  while (end > start && Math.abs(data[end]) < threshold) end--;
  start = Math.max(0, start - pad);
  end = Math.min(data.length - 1, end + pad);

  const out = data.slice(start, end + 1);
  const gain = Math.min(0.9 / peak, 8);
  for (let i = 0; i < out.length; i++) out[i] *= gain;
  return bufferFrom(out, buffer.sampleRate);
}

function reversed(buffer) {
  return bufferFrom(buffer.getChannelData(0).slice().reverse(), buffer.sampleRate);
}

// Pieces of chunkSeconds; a tail shorter than MIN_TAIL_SECONDS joins the piece before it.
function splitIntoChunks(buffer) {
  const data = buffer.getChannelData(0);
  const size = Math.round(chunkSeconds * buffer.sampleRate);
  const minTail = Math.round(MIN_TAIL_SECONDS * buffer.sampleRate);
  const parts = [];
  for (let from = 0; from < data.length;) {
    let to = Math.min(data.length, from + size);
    if (data.length - to < minTail) to = data.length;
    parts.push(bufferFrom(data.slice(from, to), buffer.sampleRate));
    from = to;
  }
  return parts;
}

function joined(buffers) {
  const total = buffers.reduce((sum, b) => sum + b.length, 0);
  const samples = new Float32Array(total);
  let offset = 0;
  for (const b of buffers) { samples.set(b.getChannelData(0), offset); offset += b.length; }
  return bufferFrom(samples, buffers[0].sampleRate);
}

function pickMimeType() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

// ---------- recording ----------

async function toggleRecording(button, clock, onTake) {
  if (recording) {
    if (recording.rec && recording.rec.state === 'recording') recording.rec.stop();
    return;
  }
  stopPlayback();
  hideError();
  // Claimed before the permission prompt, so a second press cannot start another take.
  recording = { rec: null };
  lockControls(button);

  let stream = null;
  let tap = null;
  const abort = (message) => {
    if (tap) tap.release();
    if (stream) stream.getTracks().forEach((t) => t.stop());
    setAudioSession('playback');
    recording = null;
    lockControls(null);
    showError(message);
  };
  const ctx = getCtx();
  try {
    setAudioSession('play-and-record');
    stream = await navigator.mediaDevices.getUserMedia({
      // Voice processing smears singing; nothing plays while we record, so no echo to cancel.
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false },
    });
  } catch (err) {
    abort('Нет доступа к микрофону. Разреши его в браузере и нажми на кнопку ещё раз.');
    return;
  }

  let rec;
  try {
    const mimeType = pickMimeType();
    rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch (err) {
    abort('Этот браузер не умеет записывать звук. Попробуй другой.');
    return;
  }
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

  // Raw samples are tapped alongside MediaRecorder: Safari can hand back a
  // compressed file that decodes to only its first seconds.
  const pcm = [];
  let pcmLength = 0;
  try {
    const mic = ctx.createMediaStreamSource(stream);
    const mute = ctx.createGain();
    mute.gain.value = 0; // the tap only runs while connected to the output
    tap = ctx.createScriptProcessor(4096, 1, 1);
    tap.onaudioprocess = (e) => {
      const block = new Float32Array(e.inputBuffer.getChannelData(0));
      pcm.push(block);
      pcmLength += block.length;
    };
    mic.connect(tap);
    tap.connect(mute);
    mute.connect(ctx.destination);
    tap.release = () => { tap.onaudioprocess = null; mic.disconnect(); tap.disconnect(); mute.disconnect(); };
  } catch (err) {
    tap = null;
  }

  rec.onstop = async () => {
    const elapsed = (Date.now() - startedAt) / 1000;
    if (tap) tap.release();
    stream.getTracks().forEach((t) => t.stop());
    setAudioSession('playback');
    clearInterval(clockTimer);
    recording = null;
    lockControls(null);
    button.classList.remove('recording');
    try {
      let raw;
      if (pcmLength / ctx.sampleRate >= elapsed * 0.9 - 0.3) {
        const samples = new Float32Array(pcmLength);
        let offset = 0;
        for (const block of pcm) { samples.set(block, offset); offset += block.length; }
        raw = bufferFrom(samples, ctx.sampleRate);
      } else {
        // The tap did not run (audio context stalled): fall back to the compressed file.
        const blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
        raw = await decode(await blob.arrayBuffer());
      }
      const take = tidy(raw);
      if (take.duration < 0.4) throw new Error('take too short');
      onTake(take);
    } catch (err) {
      showError('Запись не получилась: слишком тихо или коротко. Попробуй ещё раз.');
    }
  };

  try {
    rec.start();
  } catch (err) {
    abort('Запись не началась. Нажми на кнопку ещё раз.');
    return;
  }
  recording.rec = rec;
  button.classList.add('recording');
  const startedAt = Date.now();
  clock.textContent = '00:00';
  clockTimer = setInterval(() => {
    const sec = (Date.now() - startedAt) / 1000;
    clock.textContent = formatClock(sec);
    if (sec >= MAX_SECONDS && rec.state === 'recording') rec.stop();
  }, 200);
}

// While the microphone is live only its own button works: a take must not be
// re-cut, played over or left behind on another step.
function lockControls(except) {
  document.querySelectorAll('button').forEach((b) => { b.disabled = Boolean(except) && b !== except; });
}

function formatClock(sec) {
  const s = Math.floor(sec);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

// ---------- playback ----------

// Playback goes through a media element, not Web Audio: on iPhone Web Audio is
// muted by the silent switch and its context stalls after the microphone was used.
const player = new Audio();
const wavUrls = new WeakMap();

function wavUrl(buffer) {
  if (wavUrls.has(buffer)) return wavUrls.get(buffer);
  const samples = buffer.getChannelData(0);
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (offset, str) => { for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i)); };
  text(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);  // PCM
  view.setUint16(22, 1, true);  // mono
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true);
  }
  const url = URL.createObjectURL(new Blob([view], { type: 'audio/wav' }));
  wavUrls.set(buffer, url);
  return url;
}

// Frees the WAV copies of takes that are being thrown away.
function forget(...buffers) {
  for (const b of buffers) {
    if (!b || !wavUrls.has(b)) continue;
    URL.revokeObjectURL(wavUrls.get(b));
    wavUrls.delete(b);
  }
}

// iOS keeps the quiet earpiece route after recording unless the session is switched back.
function setAudioSession(type) {
  try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (err) { /* not supported */ }
}

function play(buffer, canvas, button) {
  const wasThisButton = playing && playing.button === button;
  stopPlayback();
  if (wasThisButton || !buffer) return; // second press on the same button = stop

  const state = { buffer, button, canvas, raf: 0 };
  const tick = () => {
    drawWave(canvas, buffer, Math.min(1, player.currentTime / buffer.duration));
    state.raf = requestAnimationFrame(tick);
  };

  playing = state;
  button.classList.add('playing');
  setAudioSession('playback');
  player.src = wavUrl(buffer);
  player.onended = () => { if (playing === state) stopPlayback(); };
  player.play().catch(() => {
    if (playing !== state) return; // interrupted by our own stop
    stopPlayback();
    showError('Не получилось проиграть запись. Нажми на кнопку ещё раз.');
  });
  tick();
}

function stopPlayback() {
  if (!playing) return;
  const { buffer, raf, button, canvas } = playing;
  playing = null;
  cancelAnimationFrame(raf);
  player.onended = null;
  player.pause();
  button.classList.remove('playing');
  drawWave(canvas, buffer, 0);
}

// ---------- waveform ----------

function drawWave(canvas, buffer, progress = 0) {
  if (!buffer || canvas.hidden) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }

  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  const data = buffer.getChannelData(0);
  const barW = 3 * dpr;
  const gap = 2 * dpr;
  const bars = Math.max(1, Math.floor((w - gap) / (barW + gap)));
  const per = Math.max(1, Math.floor(data.length / bars));

  for (let b = 0; b < bars; b++) {
    let peak = 0;
    const from = b * per;
    const to = Math.min(data.length, from + per);
    for (let i = from; i < to; i += 8) peak = Math.max(peak, Math.abs(data[i]));
    const barH = Math.max(2 * dpr, peak * h * 0.9);
    g.fillStyle = (b + 0.5) / bars <= progress ? '#ff3d6e' : '#1b1340';
    g.fillRect(gap + b * (barW + gap), (h - barH) / 2, barW, barH);
  }
}

// ---------- flow ----------

function showStep(n) {
  currentStep = n;
  stopPlayback();
  hideError();
  for (let i = 1; i <= 3; i++) {
    $('step' + i).hidden = i !== n;
    const chip = document.querySelector('.steps li[data-step="' + i + '"]');
    chip.classList.toggle('now', i === n);
    chip.classList.toggle('done', i < n);
  }
  if (n === 2) { drawWave($('waveRev'), takes.originalRev); drawChunks(); drawWave($('wave2'), takes.imitation); }
  if (n === 3) drawWave($('waveFinal'), takes.final);
  window.scrollTo({ top: 0 });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

// Rebuilds the piece list from the flipped line and forgets earlier imitations.
function resetStep2() {
  stopPlayback();
  forget(takes.imitation, takes.final, ...chunks.flatMap((c) => [c.rev, c.mine]));
  takes.imitation = null;
  takes.final = null;
  $('glued').hidden = true;
  const list = $('chunks');
  list.textContent = '';
  chunks = [];
  if (!takes.originalRev) return;

  let from = 0;
  splitIntoChunks(takes.originalRev).forEach((rev, i, all) => {
    const chunk = { rev, mine: null, canvas: el('canvas', 'wave'), mineCanvas: el('canvas', 'wave') };
    const item = el('li', 'chunk');
    const head = el('div', 'chunk-head', all.length > 1 ? 'Кусочек ' + (i + 1) + ' из ' + all.length : 'Вся запись');
    head.append(el('small', '', formatClock(from) + '–' + formatClock(from + rev.duration)));
    from += rev.duration;

    const listenRow = el('div', 'chunk-row');
    const listen = el('button', 'btn', '▶ Слушать');
    listen.type = 'button';
    listenRow.append(listen);

    const recRow = el('div', 'chunk-row');
    const rec = el('button', 'rec-btn rec-small');
    rec.type = 'button';
    rec.setAttribute('aria-label', 'Записать кусочек ' + (i + 1) + ': начать или остановить');
    rec.append(el('i'));
    const clock = el('span', 'clock', '00:00');
    const mine = el('button', 'btn', '▶ Моя запись');
    mine.type = 'button';
    mine.hidden = true;
    chunk.mineCanvas.hidden = true;
    recRow.append(rec, clock, mine);

    listen.addEventListener('click', () => play(chunk.rev, chunk.canvas, listen));
    mine.addEventListener('click', () => play(chunk.mine, chunk.mineCanvas, mine));
    rec.addEventListener('click', () => toggleRecording(rec, clock, (take) => {
      forget(chunk.mine);
      chunk.mine = take;
      mine.hidden = false;
      chunk.mineCanvas.hidden = false;
      item.classList.add('done');
      drawWave(chunk.mineCanvas, take);
      glueChunks();
    }));

    item.append(head, chunk.canvas, listenRow, recRow, chunk.mineCanvas);
    list.append(item);
    chunks.push(chunk);
  });
}

// Once every piece has an imitation, they become one long take.
function glueChunks() {
  if (!chunks.length || chunks.some((c) => !c.mine)) return;
  forget(takes.imitation, takes.final);
  takes.imitation = joined(chunks.map((c) => c.mine));
  takes.final = reversed(takes.imitation);
  $('glued').hidden = false;
  drawWave($('wave2'), takes.imitation);
}

function drawChunks() {
  for (const c of chunks) {
    drawWave(c.canvas, c.rev);
    drawWave(c.mineCanvas, c.mine);
  }
}

function showError(text) {
  $('error').textContent = text;
  $('error').hidden = false;
}
function hideError() { $('error').hidden = true; }

// Piece length: remembered between visits; changing it re-cuts the flipped line.
function setChunkSeconds(sec, save) {
  if (!CHUNK_CHOICES.includes(sec)) return;
  const changed = sec !== chunkSeconds;
  chunkSeconds = sec;
  $('chunkLen').textContent = sec;
  document.querySelectorAll('.seg').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.sec) === sec)));
  if (save) { try { localStorage.setItem(CHUNK_KEY, String(sec)); } catch (err) { /* storage unavailable */ } }
  if (changed && takes.originalRev && currentStep >= 2 && !recording) {
    resetStep2();
    showStep(2);
  }
}
document.querySelectorAll('.seg').forEach((b) => b.addEventListener('click', () => setChunkSeconds(Number(b.dataset.sec), true)));
try { setChunkSeconds(Number(localStorage.getItem(CHUNK_KEY)), false); } catch (err) { /* storage unavailable */ }

// Step 1: the singer records the line.
$('rec1').addEventListener('click', () => toggleRecording($('rec1'), $('clock1'), (take) => {
  forget(takes.original, takes.originalRev);
  takes.original = take;
  takes.originalRev = reversed(take);
  $('wave1').hidden = false;
  $('actions1').hidden = false;
  drawWave($('wave1'), take);
}));
$('play1').addEventListener('click', () => play(takes.original, $('wave1'), $('play1')));
$('next1').addEventListener('click', () => { resetStep2(); showStep(2); });

// Step 2: listen to the flipped line, then imitate it.
$('playRev').addEventListener('click', () => play(takes.originalRev, $('waveRev'), $('playRev')));
$('play2').addEventListener('click', () => play(takes.imitation, $('wave2'), $('play2')));
$('next2').addEventListener('click', () => showStep(3));

// Step 3: the imitation flipped back, and the reveal.
$('playFinal').addEventListener('click', () => play(takes.final, $('waveFinal'), $('playFinal')));
$('reveal').addEventListener('click', () => play(takes.original, $('waveFinal'), $('reveal')));
$('retry').addEventListener('click', () => { resetStep2(); showStep(2); });
$('restart').addEventListener('click', () => {
  forget(takes.original, takes.originalRev);
  takes.original = takes.originalRev = null;
  $('wave1').hidden = true;
  $('actions1').hidden = true;
  $('clock1').textContent = '00:00';
  resetStep2();
  showStep(1);
});

window.addEventListener('resize', () => {
  if (playing) return;
  drawWave($('wave1'), takes.original);
  drawWave($('wave2'), takes.imitation);
  drawWave($('waveRev'), takes.originalRev);
  drawWave($('waveFinal'), takes.final);
  drawChunks();
});

showStep(1);
