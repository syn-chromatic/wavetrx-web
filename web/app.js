// WaveTrx web UI. The protocol itself runs in WebAssembly (./pkg), compiled
// from the original Rust crate; this file only does audio I/O and the UI.
import init, {
  WebTransmitter,
  WebReceiver,
  pulse_timing,
  db_threshold,
} from "./pkg/wavetrx_web.js";

const $ = (id) => document.getElementById(id);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const ui = {
  boot: $("boot"), bootlog: $("bootlog"), power: $("power"),
  term: $("term"), speed: $("speed"), status: $("status"),
  statusText: $("status-text"), statusMeta: $("status-meta"),
  scope: $("scope"), lamps: [...document.querySelectorAll(".lamp")],
  log: $("log"), form: $("composer"), input: $("msg"), send: $("send"),
};

const SPEED_LABEL = {
  turbo: "TURBO", fast: "FAST", default: "NORMAL", robust: "ROBUST", slow: "SLOW",
};
const LAMP = { LOW: 0, NEXT: 1, HIGH: 2, START: 3, END: 4 };

const state = {
  ctx: null, micAnalyser: null, outAnalyser: null, outGain: null,
  tx: null, rx: null, speed: "default", timing: [1000, 2000],
  micOn: false, transmitting: false, resumeAt: 0,
  levels: [-120, -120, -120, -120, -120], lampGlow: [0, 0, 0, 0, 0],
  locked: false, bits: 0, ghost: null, txJob: null, threshold: 8,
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
} catch (_) { /* storage can be blocked: keep the default */ }
ui.speed.value = state.speed;

ui.power.addEventListener("click", powerOn, { once: true });

async function powerOn() {
  ui.power.disabled = true;
  ui.power.hidden = true;
  try {
    bootLine("WAVETRX ACOUSTIC MODEM ......... v0.1");
    await sleep(180);
    await init();
    state.threshold = db_threshold();
    bootLine("LOADING RUST CORE (WASM) ....... OK", "ok");
    await sleep(160);

    state.ctx = makeContext(48000);
    await state.ctx.resume();
    bootLine(`AUDIO CLOCK .................. ${state.ctx.sampleRate} Hz`, "ok");
    await sleep(160);

    bootLine("REQUESTING MICROPHONE ........");
    try {
      await startMic();
      bootLine("MICROPHONE ................... OK", "ok");
    } catch (err) {
      console.warn(err);
      bootLine("MICROPHONE ................... DENIED", "err");
      bootLine("SEND-ONLY MODE");
    }
    await sleep(160);

    state.outGain = state.ctx.createGain();
    state.outGain.gain.value = 0.9;
    state.outAnalyser = state.ctx.createAnalyser();
    state.outAnalyser.fftSize = 2048;
    state.outGain.connect(state.ctx.destination);
    state.outGain.connect(state.outAnalyser);

    buildModem();
    bootLine("TONES 1k 3k 5k 7k 9k ........... OK", "ok");
    await sleep(380);

    ui.boot.hidden = true;
    ui.term.hidden = false;
    sys(`LINK READY · ${speedText()}`);
    sys("SAME SPEED ON BOTH PHONES");
    setStatus();
    resizeScope();
    requestAnimationFrame(frame);
  } catch (err) {
    console.error(err);
    bootLine(`BOOT FAILED: ${err && err.message ? err.message : err}`, "err");
  }
}

function makeContext(rate) {
  const AC = window.AudioContext || window.webkitAudioContext;
  try {
    // 48 kHz on both phones keeps their sample counts identical.
    return new AC({ sampleRate: rate, latencyHint: "interactive" });
  } catch (_) {
    return new AC({ latencyHint: "interactive" });
  }
}

async function startMic() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      // Phone voice processing would smear or remove the tones.
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    },
  });
  let source;
  try {
    source = state.ctx.createMediaStreamSource(stream);
  } catch (_) {
    // Some browsers refuse a microphone whose rate differs from the context.
    await state.ctx.close();
    state.ctx = makeContext(undefined);
    await state.ctx.resume();
    source = state.ctx.createMediaStreamSource(stream);
  }
  await state.ctx.audioWorklet.addModule("tap-worklet.js");
  const tap = new AudioWorkletNode(state.ctx, "wavetrx-tap", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
  });
  const silent = state.ctx.createGain();
  silent.gain.value = 0;
  source.connect(tap);
  tap.connect(silent).connect(state.ctx.destination); // keeps the tap running
  state.micAnalyser = state.ctx.createAnalyser();
  state.micAnalyser.fftSize = 2048;
  source.connect(state.micAnalyser);
  tap.port.onmessage = (e) => onChunk(e.data);
  state.micOn = true;
}

/* ------------------------------------------------------------ modem */

function buildModem() {
  if (state.tx) state.tx.free();
  state.timing = Array.from(pulse_timing(state.speed));
  state.tx = new WebTransmitter(state.ctx.sampleRate, state.speed);
  resetReceiver();
}

function resetReceiver() {
  if (state.rx) {
    try { state.rx.free(); } catch (_) { /* already gone after a trap */ }
  }
  state.rx = new WebReceiver(state.ctx.sampleRate, state.speed);
  state.locked = false;
  state.bits = 0;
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
  if (!state.rx || state.transmitting) return;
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

function transmit(message) {
  let samples;
  try {
    samples = state.tx.encode(message);
  } catch (err) {
    sys(`ENCODE ERROR: ${err.message || err}`);
    return;
  }
  const ctx = state.ctx;
  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
  buffer.copyToChannel(samples, 0);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(state.outGain);

  const ms = Math.trunc((samples.length / ctx.sampleRate) * 1000);
  const bytes = new TextEncoder().encode(message);
  const { el, text, bits, prog } = bubble("tx", `TX · ${clock()} · ${bytes.length} B · ${ms} ms`);
  text.textContent = message;

  state.transmitting = true;
  dropGhost();
  ui.send.disabled = true;
  ui.send.textContent = "TX…";

  const startAt = ctx.currentTime + 0.06;
  state.txJob = {
    startAt, duration: samples.length / ctx.sampleRate,
    seq: frameSequence(bytes), bitsEl: bits, progEl: prog, lastIdx: -1,
  };
  src.start(startAt);
  src.onended = () => {
    state.transmitting = false;
    state.txJob = null;
    state.resumeAt = ctx.currentTime + 0.3;
    resetReceiver();
    el.classList.add("done");
    bits.textContent = lastBits(toBits(message));
    ui.send.disabled = false;
    ui.send.textContent = "SEND";
    setStatus();
  };
  setStatus();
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
  if (!state.micOn) { st = "off"; text = "SEND ONLY"; }
  if (state.locked && state.bits > 0) { st = "rx"; text = "RECEIVING"; meta = `${state.bits} BITS`; }
  if (state.transmitting) { st = "tx"; text = "TRANSMITTING"; meta = "MIC PAUSED"; }
  ui.status.dataset.state = st;
  if (ui.statusText.textContent !== text) ui.statusText.textContent = text;
  if (ui.statusMeta.textContent !== meta) ui.statusMeta.textContent = meta;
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

/* ------------------------------------------------------------ animation */

const scopeCtx = ui.scope.getContext("2d");
let scopeData = new Float32Array(2048);

function resizeScope() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const r = ui.scope.getBoundingClientRect();
  ui.scope.width = Math.max(1, Math.round(r.width * dpr));
  ui.scope.height = Math.max(1, Math.round(r.height * dpr));
}
addEventListener("resize", resizeScope);

function frame() {
  drawScope();
  drawLamps();
  if (state.txJob) drawTx(state.txJob);
  requestAnimationFrame(frame);
}

function drawScope() {
  const w = ui.scope.width, h = ui.scope.height;
  scopeCtx.clearRect(0, 0, w, h);
  const analyser = state.transmitting ? state.outAnalyser : state.micAnalyser;
  if (!analyser) return;
  if (scopeData.length !== analyser.fftSize) scopeData = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(scopeData);

  // auto-scale so a quiet microphone still shows a readable trace
  let peak = 0.02;
  for (let i = 0; i < scopeData.length; i++) peak = Math.max(peak, Math.abs(scopeData[i]));
  const scale = (h * 0.42) / peak;

  const color = state.transmitting ? "255,190,74" : "141,255,168";
  scopeCtx.lineWidth = Math.max(1.5, h / 48);
  scopeCtx.strokeStyle = `rgba(${color},.95)`;
  scopeCtx.shadowColor = `rgba(${color},.8)`;
  scopeCtx.shadowBlur = 6;
  scopeCtx.beginPath();
  const n = 160; // the most recent ~3 ms: a few cycles of each tone
  const off = scopeData.length - n;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const y = h / 2 - scopeData[off + i] * scale;
    if (i) scopeCtx.lineTo(x, y); else scopeCtx.moveTo(x, y);
  }
  scopeCtx.stroke();
  scopeCtx.shadowBlur = 0;
}

function drawLamps() {
  for (let i = 0; i < 5; i++) {
    let on;
    if (state.transmitting) {
      on = state.txLamp === i;
    } else {
      on = state.levels[i] >= -state.threshold;
    }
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
    job.bitsEl.textContent = out.length > 44 ? "…" + out.slice(-44) : out;
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.ctx && state.ctx.state !== "running") state.ctx.resume();
});
