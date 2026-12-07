// WaveTrx web UI. The protocol itself runs in WebAssembly (./pkg), compiled
// from the original Rust crate; this file only does audio I/O and the UI.
import init, {
  WebTransmitter,
  WebReceiver,
  pulse_timing,
  tone_frequencies,
  db_threshold,
} from "./pkg/wavetrx_web.js";

const $ = (id) => document.getElementById(id);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

// iPhone/iPad (iPadOS reports itself as a Mac with touch).
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

const ui = {
  boot: $("boot"), bootlog: $("bootlog"), power: $("power"),
  term: $("term"), speed: $("speed"), status: $("status"),
  statusText: $("status-text"), statusMeta: $("status-meta"),
  viz: $("viz"), vizTabs: [...document.querySelectorAll(".viz-tab")],
  diag: $("diag"),
  lamps: [...document.querySelectorAll(".lamp")],
  log: $("log"), form: $("composer"), input: $("msg"), send: $("send"),
};

const SPEED_LABEL = {
  turbo: "TURBO", fast: "FAST", default: "NORMAL", robust: "ROBUST", slow: "SLOW", voice: "VOICE",
};
const LAMP = { LOW: 0, NEXT: 1, HIGH: 2, START: 3, END: 4 };
const MIC_CONSTRAINTS = {
  audio: {
    // Phone voice processing would smear or remove the tones.
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    channelCount: 1,
  },
};

const state = {
  ctx: null, tap: null, workletReady: false,
  stream: null, source: null, micRate: null,
  micAnalyser: null, outAnalyser: null, outGain: null,
  tx: null, rx: null, speed: "default", timing: [1000, 2000], freqs: [1000, 3000, 5000, 7000, 9000],
  micOn: false, micDenied: false, transmitting: false, resumeAt: 0,
  levels: [-120, -120, -120, -120, -120], lampGlow: [0, 0, 0, 0, 0], txLamp: -1,
  locked: false, bits: 0, ghost: null, txJob: null, threshold: 8,
  view: "spectrum",
};

/* ------------------------------------------------------------ boot */

function bootLine(text, cls = "") {
  const div = document.createElement("div");
  div.textContent = text;
  if (cls) div.className = cls;
  ui.bootlog.appendChild(div);
  return div;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, reduceMotion ? 0 : ms));

try {
  const saved = localStorage.getItem("wavetrx-speed");
  if (saved && SPEED_LABEL[saved]) state.speed = saved;
  else if (IS_IOS) state.speed = "voice";
  const view = localStorage.getItem("wavetrx-view");
  if (view === "scope" || view === "spectrum") state.view = view;
} catch (_) { /* storage can be blocked: keep the defaults */ }
ui.speed.value = state.speed;

ui.power.addEventListener("click", powerOn, { once: true });

async function powerOn() {
  ui.power.disabled = true;
  ui.power.hidden = true;
  try {
    bootLine("WAVETRX ACOUSTIC MODEM ......... v0.2");
    await sleep(180);
    await init();
    state.threshold = db_threshold();
    bootLine("LOADING RUST CORE (WASM) ....... OK", "ok");
    await sleep(160);

    if (IS_IOS) setAudioSession("play-and-record");
    state.ctx = makeContext(48000);
    await state.ctx.resume();
    bootLine(`AUDIO CLOCK .................. ${state.ctx.sampleRate} Hz`, "ok");
    await sleep(160);

    bootLine("REQUESTING MICROPHONE ........");
    try {
      await openMic(true);
      bootLine(`MICROPHONE ................... ${micRateText()}`, "ok");
    } catch (err) {
      console.warn(err);
      state.micDenied = true;
      bootLine("MICROPHONE ................... DENIED", "err");
      bootLine("SEND-ONLY MODE");
    }
    if (IS_IOS) bootLine("IPHONE: HALF-DUPLEX ............ ON", "ok");
    await sleep(160);

    state.outGain = state.ctx.createGain();
    state.outGain.gain.value = 0.9;
    state.outAnalyser = state.ctx.createAnalyser();
    state.outAnalyser.fftSize = 4096;
    state.outAnalyser.smoothingTimeConstant = 0.5;
    state.outGain.connect(state.ctx.destination);
    state.outGain.connect(state.outAnalyser);

    buildModem();
    bootLine(`TONES ${state.freqs.map(khz).join(" ")} ...... OK`, "ok");
    await sleep(380);

    ui.boot.hidden = true;
    ui.term.hidden = false;
    sys(`LINK READY · ${speedText()}`);
    sys("SAME SPEED ON BOTH PHONES");
    if (IS_IOS) sys("IPHONE: MIC PAUSES WHILE SENDING");
    setView(state.view);
    setStatus();
    resizeViz();
    requestAnimationFrame(frame);
  } catch (err) {
    console.error(err);
    bootLine(`BOOT FAILED: ${err && err.message ? err.message : err}`, "err");
  }
}

function makeContext(rate) {
  const AC = window.AudioContext || window.webkitAudioContext;
  try {
    // 48 kHz on both phones keeps their sample counts identical; the browser
    // resamples the microphone into it, whatever rate the hardware runs at.
    return new AC(rate ? { sampleRate: rate, latencyHint: "interactive" } : { latencyHint: "interactive" });
  } catch (_) {
    return new AC({ latencyHint: "interactive" });
  }
}

// Safari 16.4+: tells iOS which audio category the page needs.
function setAudioSession(type) {
  try {
    if (navigator.audioSession) navigator.audioSession.type = type;
  } catch (_) { /* not supported: iOS picks the category itself */ }
}

/* ------------------------------------------------------------ microphone */

async function openMic(first = false) {
  const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
  let source;
  try {
    source = state.ctx.createMediaStreamSource(stream);
  } catch (err) {
    if (!first) { stream.getTracks().forEach((t) => t.stop()); throw err; }
    // Some browsers refuse a microphone whose rate differs from the context.
    await state.ctx.close();
    state.ctx = makeContext(undefined);
    await state.ctx.resume();
    source = state.ctx.createMediaStreamSource(stream);
  }

  if (!state.workletReady) {
    await state.ctx.audioWorklet.addModule("tap-worklet.js");
    state.tap = new AudioWorkletNode(state.ctx, "wavetrx-tap", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    });
    const silent = state.ctx.createGain();
    silent.gain.value = 0;
    state.tap.connect(silent).connect(state.ctx.destination); // keeps the tap running
    state.tap.port.onmessage = (e) => onChunk(e.data);
    state.micAnalyser = state.ctx.createAnalyser();
    state.micAnalyser.fftSize = 4096;
    state.micAnalyser.smoothingTimeConstant = 0.5;
    state.workletReady = true;
  }

  source.connect(state.tap);
  source.connect(state.micAnalyser);
  state.stream = stream;
  state.source = source;
  const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
  state.micRate = settings.sampleRate || null;
  state.micOn = true;
  updateDiag();
}

function closeMic() {
  if (state.source) {
    try { state.source.disconnect(); } catch (_) {}
  }
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  state.source = null;
  state.stream = null;
  state.micOn = false;
}

function micRateText() {
  return state.micRate ? `${state.micRate} Hz` : "OK (RATE HIDDEN)";
}

/* ------------------------------------------------------------ modem */

function buildModem() {
  if (state.tx) state.tx.free();
  state.timing = Array.from(pulse_timing(state.speed));
  state.freqs = Array.from(tone_frequencies(state.speed));
  state.tx = new WebTransmitter(state.ctx.sampleRate, state.speed);
  resetReceiver();
  updateLampLabels();
  updateDiag();
}

function resetReceiver() {
  if (state.rx) {
    try { state.rx.free(); } catch (_) { /* already gone after a trap */ }
  }
  state.rx = new WebReceiver(state.ctx.sampleRate, state.speed);
  state.locked = false;
  state.bits = 0;
}

function khz(f) {
  return `${Math.trunc(f / 100) / 10}k`.replace(".0k", "k");
}

function updateLampLabels() {
  const extra = ["0", "", "1", "", ""];
  ui.lamps.forEach((lamp, i) => {
    lamp.querySelector("small").textContent = khz(state.freqs[i]) + (extra[i] ? ` · ${extra[i]}` : "");
  });
}

function bitRate() {
  const [tone, gap] = state.timing;
  return Math.trunc(1e6 / (2 * (tone + gap)));
}
function speedText() {
  return `${SPEED_LABEL[state.speed]} · ${bitRate()} BIT/S`;
}

ui.speed.addEventListener("change", () => {
  if (state.transmitting) { ui.speed.value = state.speed; return; }
  state.speed = ui.speed.value;
  try { localStorage.setItem("wavetrx-speed", state.speed); } catch (_) {}
  buildModem();
  dropGhost();
  sys(`SPEED SET · ${speedText()}`);
  setStatus();
});

/* ------------------------------------------------------------ receive */

function onChunk(samples) {
  if (!state.rx || state.transmitting || !state.micOn) return;
  if (state.ctx.currentTime < state.resumeAt) return; // our own echo tail
  let text = null;
  try {
    text = state.rx.push(samples);
    state.levels = Array.from(state.rx.levels());
    state.locked = state.rx.is_locked();
    state.bits = state.rx.bits_received();
  } catch (err) {
    console.error("receiver error, restarting it", err);
    resetReceiver();
    return;
  }
  if (text != null && text.length) {
    received(text);
  } else if (state.locked && state.bits >= 2) {
    showGhost();
  } else if (!state.locked) {
    dropGhost();
  }
  setStatus();
}

function showGhost() {
  if (!state.ghost) {
    const { el, text, bits } = bubble("rx ghost", `RX · INCOMING · ${SPEED_LABEL[state.speed]}`);
    text.textContent = "receiving";
    state.ghost = { el, bits };
  }
  state.ghost.bits.textContent = `${state.bits} bits · ${Math.trunc(state.bits / 8)} bytes`;
  scrollDown();
}

function dropGhost() {
  if (state.ghost) {
    state.ghost.el.remove();
    state.ghost = null;
  }
}

function received(textIn) {
  dropGhost();
  const bytes = new TextEncoder().encode(textIn).length;
  const { el, text, bits } = bubble("rx", `RX · ${clock()} · ${bytes} B`);
  bits.textContent = lastBits(toBits(textIn));
  typewrite(text, textIn);
  if (navigator.vibrate) navigator.vibrate(25);
  el.classList.add("done");
}

/* ------------------------------------------------------------ transmit */

ui.form.addEventListener("submit", (e) => {
  e.preventDefault();
  const value = ui.input.value.trim();
  if (!value || state.transmitting || !state.tx) return;
  ui.input.value = "";
  transmit(value);
});

async function transmit(message) {
  let samples;
  try {
    samples = state.tx.encode(message);
  } catch (err) {
    sys(`ENCODE ERROR: ${err.message || err}`);
    return;
  }
  const ctx = state.ctx;
  const ms = Math.trunc((samples.length / ctx.sampleRate) * 1000);
  const bytes = new TextEncoder().encode(message);
  const { el, text, bits, prog } = bubble("tx", `TX · ${clock()} · ${bytes.length} B · ${ms} ms`);
  text.textContent = message;

  state.transmitting = true;
  dropGhost();
  ui.send.disabled = true;
  ui.send.textContent = "TX…";
  setStatus();

  // iPhone: close the mic so iOS leaves voice-processing mode and plays
  // through the loudspeaker at full quality, then reopen it afterwards.
  const halfDuplex = IS_IOS && state.micOn;
  if (halfDuplex) {
    closeMic();
    setAudioSession("playback");
    await sleep(150);
    try { await ctx.resume(); } catch (_) {}
  }

  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
  buffer.copyToChannel(samples, 0);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(state.outGain);

  const startAt = ctx.currentTime + 0.06;
  state.txJob = {
    startAt, duration: samples.length / ctx.sampleRate,
    seq: frameSequence(bytes), bitsEl: bits, progEl: prog, lastIdx: -1,
  };
  src.onended = async () => {
    state.txJob = null;
    state.txLamp = -1;
    el.classList.add("done");
    bits.textContent = lastBits(toBits(message));
    if (halfDuplex) {
      setAudioSession("play-and-record");
      try {
        await openMic();
      } catch (err) {
        console.warn(err);
        sys("MIC DID NOT REOPEN · TAP SEND TO RETRY");
      }
    }
    state.transmitting = false;
    state.resumeAt = ctx.currentTime + 0.3;
    resetReceiver();
    ui.send.disabled = false;
    ui.send.textContent = "SEND";
    setStatus();
  };
  src.start(startAt);
}

// Same order as Transmitter::create: START NEXT (bit NEXT)*8n END NEXT.
function frameSequence(bytes) {
  const seq = ["START", "NEXT"];
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) {
      seq.push((b >> i) & 1 ? "HIGH" : "LOW", "NEXT");
    }
  }
  seq.push("END", "NEXT");
  return seq;
}

/* ------------------------------------------------------------ status + log */

function setStatus() {
  let st = "listen", text = "LISTENING", meta = `${bitRate()} BIT/S`;
  if (!state.micOn) { st = "off"; text = state.micDenied ? "SEND ONLY" : "MIC OFF"; }
  if (state.locked && state.bits > 0) { st = "rx"; text = "RECEIVING"; meta = `${state.bits} BITS`; }
  if (state.transmitting) { st = "tx"; text = "TRANSMITTING"; meta = IS_IOS ? "MIC OFF" : "MIC PAUSED"; }
  ui.status.dataset.state = st;
  if (ui.statusText.textContent !== text) ui.statusText.textContent = text;
  if (ui.statusMeta.textContent !== meta) ui.statusMeta.textContent = meta;
}

function updateDiag() {
  if (!state.ctx) return;
  const mic = state.micRate ? khz(state.micRate) : "?";
  ui.diag.textContent = `MIC ${mic} · CTX ${khz(state.ctx.sampleRate)}`;
}

function sys(text) {
  const div = document.createElement("div");
  div.className = "sys";
  div.textContent = `*** ${text} ***`;
  ui.log.appendChild(div);
  scrollDown();
}

function bubble(kind, metaText) {
  const el = document.createElement("div");
  el.className = `msg ${kind}`;
  const meta = document.createElement("div");
  meta.className = "meta";
  meta.textContent = metaText;
  const text = document.createElement("div");
  text.className = "text";
  const bits = document.createElement("div");
  bits.className = "bits";
  el.append(meta, text, bits);
  let prog = null;
  if (kind === "tx") {
    const bar = document.createElement("div");
    bar.className = "prog";
    prog = document.createElement("i");
    bar.appendChild(prog);
    el.appendChild(bar);
  }
  ui.log.appendChild(el);
  scrollDown();
  return { el, text, bits, prog };
}

function typewrite(el, full) {
  const chars = Array.from(full);
  if (reduceMotion) { el.textContent = full; return; }
  el.classList.add("typing");
  let i = 0;
  const step = Math.max(12, Math.min(40, 900 / chars.length));
  const tick = () => {
    i++;
    el.textContent = chars.slice(0, i).join("");
    scrollDown();
    if (i < chars.length) setTimeout(tick, step);
    else setTimeout(() => el.classList.remove("typing"), 600);
  };
  tick();
}

function toBits(text) {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(2).padStart(8, "0")).join(" ");
}

function lastBits(str) {
  return str.length > 44 ? "…" + str.slice(-44) : str;
}

function clock() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function scrollDown() {
  ui.log.scrollTop = ui.log.scrollHeight;
}

/* ------------------------------------------------------------ scope / spectrum */

const vizCtx = ui.viz.getContext("2d");
let timeData = new Float32Array(4096);
let freqData = new Float32Array(2048);
const SPEC_MAX_HZ = 12000; // shows where a 24 kHz voice-mode microphone cuts off

ui.vizTabs.forEach((tab) => tab.addEventListener("click", () => setView(tab.dataset.view)));

function setView(view) {
  state.view = view;
  ui.vizTabs.forEach((t) => t.setAttribute("aria-pressed", String(t.dataset.view === view)));
  try { localStorage.setItem("wavetrx-view", view); } catch (_) {}
}

function resizeViz() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  // offset sizes ignore the power-on transform, unlike getBoundingClientRect
  ui.viz.width = Math.max(1, Math.round(ui.viz.offsetWidth * dpr));
  ui.viz.height = Math.max(1, Math.round(ui.viz.offsetHeight * dpr));
}
addEventListener("resize", resizeViz);

function frame() {
  const analyser = state.transmitting ? state.outAnalyser : (state.micOn ? state.micAnalyser : null);
  vizCtx.clearRect(0, 0, ui.viz.width, ui.viz.height);
  if (analyser) {
    if (state.view === "spectrum") drawSpectrum(analyser);
    else drawScope(analyser);
  }
  drawLamps();
  if (state.txJob) drawTx(state.txJob);
  requestAnimationFrame(frame);
}

function traceColor() {
  return state.transmitting ? "255,190,74" : "141,255,168";
}

function drawScope(analyser) {
  const w = ui.viz.width, h = ui.viz.height;
  if (timeData.length !== analyser.fftSize) timeData = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(timeData);

  // auto-scale so a quiet microphone still shows a readable trace
  let peak = 0.02;
  for (let i = 0; i < timeData.length; i++) peak = Math.max(peak, Math.abs(timeData[i]));
  const scale = (h * 0.42) / peak;

  const color = traceColor();
  vizCtx.lineWidth = Math.max(1.5, h / 60);
  vizCtx.strokeStyle = `rgba(${color},.95)`;
  vizCtx.shadowColor = `rgba(${color},.8)`;
  vizCtx.shadowBlur = 6;
  vizCtx.beginPath();
  const n = 160; // the most recent ~3 ms: a few cycles of each tone
  const off = timeData.length - n;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const y = h / 2 - timeData[off + i] * scale;
    if (i) vizCtx.lineTo(x, y); else vizCtx.moveTo(x, y);
  }
  vizCtx.stroke();
  vizCtx.shadowBlur = 0;
}

function drawSpectrum(analyser) {
  const w = ui.viz.width, h = ui.viz.height;
  const dpr = w / Math.max(1, ui.viz.clientWidth);
  if (freqData.length !== analyser.frequencyBinCount) freqData = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(freqData);
  const nyquist = state.ctx.sampleRate / 2;
  const binHz = nyquist / freqData.length;
  const lastBin = Math.min(freqData.length - 1, Math.floor(SPEC_MAX_HZ / binHz));
  const minDb = -110, maxDb = -10;
  const labelH = 14 * dpr;
  const plotH = h - labelH;
  const yOf = (db) => plotH - Math.max(0, Math.min(1, (db - minDb) / (maxDb - minDb))) * plotH;
  const xOf = (hz) => (hz / SPEC_MAX_HZ) * w;

  // tone markers for the current speed
  vizCtx.font = `${12 * dpr}px VT323, monospace`;
  vizCtx.textAlign = "center";
  vizCtx.textBaseline = "bottom";
  const names = ["LOW", "NEXT", "HIGH", "START", "END"];
  state.freqs.forEach((f, i) => {
    const x = xOf(f);
    vizCtx.fillStyle = "rgba(141,255,168,.16)";
    vizCtx.fillRect(x - dpr, 0, 2 * dpr, plotH);
    vizCtx.fillStyle = "rgba(141,255,168,.55)";
    vizCtx.fillText(names[i], x, h);
  });
  // kHz ticks
  vizCtx.fillStyle = "rgba(141,255,168,.28)";
  for (let k = 2; k < SPEC_MAX_HZ / 1000; k += 2) {
    vizCtx.fillText(`${k}k`, xOf(k * 1000), labelH - dpr);
  }

  // filled spectrum
  const color = traceColor();
  vizCtx.beginPath();
  vizCtx.moveTo(0, plotH);
  for (let b = 0; b <= lastBin; b++) {
    vizCtx.lineTo(xOf(b * binHz), yOf(freqData[b]));
  }
  vizCtx.lineTo(xOf(lastBin * binHz), plotH);
  vizCtx.closePath();
  vizCtx.fillStyle = `rgba(${color},.18)`;
  vizCtx.fill();
  vizCtx.beginPath();
  for (let b = 0; b <= lastBin; b++) {
    const x = xOf(b * binHz), y = yOf(freqData[b]);
    if (b) vizCtx.lineTo(x, y); else vizCtx.moveTo(x, y);
  }
  vizCtx.lineWidth = Math.max(1.2, dpr * 1.2);
  vizCtx.strokeStyle = `rgba(${color},.95)`;
  vizCtx.shadowColor = `rgba(${color},.7)`;
  vizCtx.shadowBlur = 5;
  vizCtx.stroke();
  vizCtx.shadowBlur = 0;
}

function drawLamps() {
  for (let i = 0; i < 5; i++) {
    const on = state.transmitting ? state.txLamp === i : state.levels[i] >= -state.threshold;
    // short hold so a 1 ms tone is still visible to the eye
    state.lampGlow[i] = on ? 6 : Math.max(0, state.lampGlow[i] - 1);
    const lit = state.lampGlow[i] > 0;
    const lamp = ui.lamps[i];
    if (lamp.classList.contains("on") !== lit) lamp.classList.toggle("on", lit);
    if (lamp.classList.contains("tx") !== state.transmitting) lamp.classList.toggle("tx", state.transmitting);
  }
  if (!state.transmitting) state.levels = state.levels.map((v) => v - 1.5);
}

function drawTx(job) {
  const [tone, gap] = state.timing;
  const pulse = tone + gap;
  const lead = 4 * gap; // Transmitter::append_silence
  const t = (state.ctx.currentTime - job.startAt) * 1e6;
  const p = Math.min(1, Math.max(0, t / (job.duration * 1e6)));
  job.progEl.style.width = `${(p * 100).toFixed(1)}%`;

  const rel = t - lead;
  const idx = Math.floor(rel / pulse);
  state.txLamp = rel >= 0 && idx < job.seq.length ? LAMP[job.seq[idx]] : -1;

  if (idx !== job.lastIdx && idx >= 0) {
    job.lastIdx = idx;
    // bits sent so far, as they leave the speaker
    let out = "";
    for (let k = 2; k <= Math.min(idx, job.seq.length - 3); k += 2) {
      const s = job.seq[k];
      if (s === "HIGH" || s === "LOW") {
        out += s === "HIGH" ? "1" : "0";
        if (((k - 2) / 2 + 1) % 8 === 0) out += " ";
      }
    }
    job.bitsEl.textContent = lastBits(out);
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.ctx && state.ctx.state !== "running") state.ctx.resume();
});
