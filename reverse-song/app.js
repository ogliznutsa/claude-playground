'use strict';

const MAX_SECONDS = 20;
const SLOW_RATE = 0.7;

const $ = (id) => document.getElementById(id);

let audioCtx = null;
let recording = null; // { rec } while the microphone is live
let playing = null;   // { source, raf, button, canvas }
let clockTimer = null;

// All takes are mono AudioBuffers.
const takes = { original: null, originalRev: null, imitation: null, final: null };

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

function pickMimeType() {
  if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
  return ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
}

// ---------- recording ----------

async function toggleRecording(button, clock, onTake) {
  if (recording) {
    recording.rec.stop();
    return;
  }
  stopPlayback();
  hideError();

  let stream;
  try {
    getCtx();
    stream = await navigator.mediaDevices.getUserMedia({
      // Voice processing smears singing; nothing plays while we record, so no echo to cancel.
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false },
    });
  } catch (err) {
    showError('Нет доступа к микрофону. Разреши его в браузере и нажми на кнопку ещё раз.');
    return;
  }

  const mimeType = pickMimeType();
  const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(clockTimer);
    recording = null;
    button.classList.remove('recording');
    try {
      const blob = new Blob(chunks, { type: chunks[0] ? chunks[0].type : 'audio/webm' });
      const take = tidy(await decode(await blob.arrayBuffer()));
      if (take.duration < 0.4) throw new Error('take too short');
      onTake(take);
    } catch (err) {
      showError('Запись не получилась: слишком тихо или коротко. Попробуй ещё раз.');
    }
  };

  recording = { rec };
  rec.start();
  button.classList.add('recording');
  const startedAt = Date.now();
  clock.textContent = '00:00';
  clockTimer = setInterval(() => {
    const sec = (Date.now() - startedAt) / 1000;
    clock.textContent = formatClock(sec);
    if (sec >= MAX_SECONDS && rec.state === 'recording') rec.stop();
  }, 200);
}

function formatClock(sec) {
  const s = Math.floor(sec);
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}

// ---------- playback ----------

function play(buffer, canvas, button, rate = 1) {
  const wasThisButton = playing && playing.button === button;
  stopPlayback();
  if (wasThisButton || !buffer) return; // second press on the same button = stop

  const ctx = getCtx();
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.playbackRate.value = rate;
  source.connect(ctx.destination);

  const startedAt = ctx.currentTime;
  const duration = buffer.duration / rate;
  const state = { source, button, canvas, raf: 0 };
  const tick = () => {
    drawWave(canvas, buffer, Math.min(1, (ctx.currentTime - startedAt) / duration));
    state.raf = requestAnimationFrame(tick);
  };
  source.onended = () => { if (playing === state) stopPlayback(); };

  playing = state;
  button.classList.add('playing');
  source.start();
  tick();
}

function stopPlayback() {
  if (!playing) return;
  const { source, raf, button, canvas } = playing;
  playing = null;
  cancelAnimationFrame(raf);
  source.onended = null;
  try { source.stop(); } catch (err) { /* already stopped */ }
  button.classList.remove('playing');
  drawWave(canvas, source.buffer, 0);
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
  stopPlayback();
  hideError();
  for (let i = 1; i <= 3; i++) {
    $('step' + i).hidden = i !== n;
    const chip = document.querySelector('.steps li[data-step="' + i + '"]');
    chip.classList.toggle('now', i === n);
    chip.classList.toggle('done', i < n);
  }
  if (n === 2) drawWave($('waveRev'), takes.originalRev);
  if (n === 3) drawWave($('waveFinal'), takes.final);
  window.scrollTo({ top: 0 });
}

function resetStep2() {
  takes.imitation = null;
  takes.final = null;
  $('wave2').hidden = true;
  $('actions2').hidden = true;
  $('clock2').textContent = '00:00';
}

function showError(text) {
  $('error').textContent = text;
  $('error').hidden = false;
}
function hideError() { $('error').hidden = true; }

// Step 1: the singer records the line.
$('rec1').addEventListener('click', () => toggleRecording($('rec1'), $('clock1'), (take) => {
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
$('playRevSlow').addEventListener('click', () => play(takes.originalRev, $('waveRev'), $('playRevSlow'), SLOW_RATE));
$('rec2').addEventListener('click', () => toggleRecording($('rec2'), $('clock2'), (take) => {
  takes.imitation = take;
  takes.final = reversed(take);
  $('wave2').hidden = false;
  $('actions2').hidden = false;
  drawWave($('wave2'), take);
}));
$('play2').addEventListener('click', () => play(takes.imitation, $('wave2'), $('play2')));
$('next2').addEventListener('click', () => showStep(3));

// Step 3: the imitation flipped back, and the reveal.
$('playFinal').addEventListener('click', () => play(takes.final, $('waveFinal'), $('playFinal')));
$('reveal').addEventListener('click', () => play(takes.original, $('waveFinal'), $('reveal')));
$('retry').addEventListener('click', () => { resetStep2(); showStep(2); });
$('restart').addEventListener('click', () => {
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
});

showStep(1);
