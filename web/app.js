// WaveTrx web UI. The protocol itself runs in WebAssembly (./pkg), compiled
// from the original Rust crate; this file only does audio I/O and the UI.
import init, {
  WebTransmitter,
  WebReceiver,
  pulse_timing,
  tone_frequencies,
} from "./pkg/wavetrx_web.js";

const $ = (id) => document.getElementById(id);
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const clamp = (v) => Math.max(0, Math.min(1, v));
const seg = (t, a, b) => clamp((t - a) / (b - a));
const inOut = (t) => (t < .5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
const noise = (x) => { const s = Math.sin(x * 127.1) * 43758.5453; return s - Math.floor(s); };

const ui = {
  app: $("app"), boot: $("boot"), power: $("power"), port: $("port"),
  glow: $("glow"), rim: $("rim"), led: $("led"), trace: $("trace"),
  chat: $("chat"), speed: $("speed"), speedLabel: $("speed-label"), speedMenu: $("speed-menu"),
  state: $("state"), stateText: $("state-text"),
  viz: $("viz"), diag: $("diag"), seg: $("seg"), trk: $("trk"),
  log: $("log"), form: $("composer"), input: $("msg"), send: $("send"),
};

const SPEEDS = {
  turbo: "Turbo", fast: "Fast", default: "Normal", robust: "Robust", slow: "Slow", voice: "Voice",
};
const ORDER = ["turbo", "fast", "default", "robust", "slow", "voice"];
const TIMING = {   // tone and gap in µs, the same table as wavetrx-web/src/lib.rs
  turbo: [1000, 0], fast: [1000, 100], default: [1000, 2000], robust: [2000, 2000], slow: [4000, 4000], voice: [4000, 2000],
};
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
  wasm: false, wasmError: null, started: false, opened: false,
  ctx: null, tap: null, workletReady: false,
  stream: null, source: null, micRate: null,
  micAnalyser: null, outAnalyser: null, outGain: null,
  tx: null, rx: null, speed: "voice", timing: [1000, 2000], freqs: [1000, 3000, 5000, 7000, 9000],
  micOn: false, micDenied: false, transmitting: false, resumeAt: 0,
  levels: [-120, -120, -120, -120, -120], lastChunk: 0,
  locked: false, bits: 0, incoming: null, txJob: null,
  view: "spec",
};

try {
  const saved = localStorage.getItem("wavetrx-speed");
  if (saved && SPEEDS[saved]) state.speed = saved;
  const view = localStorage.getItem("wavetrx-view");
  if (view === "spec" || view === "scope") state.view = view;
} catch (_) { /* storage can be blocked: keep the defaults */ }

/* ------------------------------------------------------------ loading */

// Load the Rust engine straight away, so sliding the switch can start audio
// at once (phones only allow audio and the microphone inside that tap).
const ready = init()
  .then(() => { state.wasm = true; })
  .catch((err) => { console.error(err); state.wasmError = err; })
  .finally(() => { ui.power.disabled = false; });

/* ------------------------------------------------------------ power on */

const T_FLICKER = [[0, 0], [80, 0], [110, .6], [170, .12], [260, .85], [320, .3], [430, .95], [480, .55], [600, 1], [700, 1]];
const T_TRACE = [800, 1750];
const T_OPEN = 2000;
const boot = { start: 0, raf: 0, phase: 0 };

ui.power.addEventListener("click", powerOn);

function powerOn() {
  if (state.started) return;
  state.started = true;
  ui.boot.classList.add("on");
  ui.power.setAttribute("aria-pressed", "true");

  // Both of these must start inside the tap.
  state.ctx = makeContext(48000);
  state.ctx.resume().catch(() => {});
  const mic = openMic(true).catch((err) => { console.warn(err); state.micDenied = true; });

  boot.start = performance.now();
  boot.raf = requestAnimationFrame(bootFrame);
  const shown = new Promise((r) => setTimeout(r, reduceMotion ? 150 : T_OPEN));
  Promise.all([mic, ready, shown]).then(openChat);
}

function flicker(t) {
  if (reduceMotion) return t > 80 ? 1 : 0;
  for (let i = 1; i < T_FLICKER.length; i++) {
    const [t1, v1] = T_FLICKER[i], [t0, v0] = T_FLICKER[i - 1];
    if (t <= t1) return v0 + (v1 - v0) * ((t - t0) / (t1 - t0));
  }
  return 1;
}

function bootFrame(now) {
  const t = now - boot.start;
  let b = flicker(t);
  if (t > 700 && !reduceMotion) b *= .93 + .07 * Math.sin((t - 700) / 450);   // slow breathing
  ui.glow.style.opacity = b;
  ui.rim.style.opacity = b * .35;
  ui.led.style.opacity = b;

  const c = ui.trace, g = c.getContext("2d");
  const dpr = Math.min(devicePixelRatio || 1, 2), w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  boot.phase += .065;
  const reveal = reduceMotion ? 1 : inOut(seg(t, T_TRACE[0], T_TRACE[1]));
  if (reveal > 0) {
    const A = h * .24, end = w * reveal;
    g.lineWidth = 2.6; g.strokeStyle = "#ff8a3d"; g.shadowColor = "#ff8a3d"; g.shadowBlur = 10;
    g.beginPath();
    let lx = 0, ly = h / 2;
    for (let x = 0; x <= end; x += 1.5) {
      const y = h / 2 - A * Math.sin(Math.PI * x / w) * Math.sin((x / w) * 8 * Math.PI - boot.phase);
      if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
      lx = x; ly = y;
    }
    g.stroke();
    if (reveal < 1) { g.fillStyle = "#ffe3c8"; g.shadowBlur = 16; g.beginPath(); g.arc(lx, ly, 3.5, 0, 7); g.fill(); }
  }
  if (!state.opened || now - state.openedAt < 900) boot.raf = requestAnimationFrame(bootFrame);
}

function openChat() {
  if (!state.ctx) return;
  if (state.wasm) {
    setupOutput();
    buildModem();
  }
  // the chat opens out of the round window
  const a = ui.app.getBoundingClientRect(), p = ui.port.getBoundingClientRect();
  ui.chat.style.setProperty("--ix", `${p.left - a.left + p.width / 2}px`);
  ui.chat.style.setProperty("--iy", `${p.top - a.top + p.height / 2}px`);
  ui.chat.classList.add("open");
  ui.chat.setAttribute("aria-hidden", "false");
  ui.boot.setAttribute("aria-hidden", "true");
  state.opened = true;
  state.openedAt = performance.now();
  setTimeout(() => { ui.boot.hidden = true; }, 900);

  renderSpeedMenu();
  setView(state.view);
  state.ctx.onstatechange = updateDiag;
  updateDiag();
  if (state.wasm) {
    sys(`Link ready · ${speedText()}`);
    sys("Use the same speed on both devices");
  } else {
    sys("The WaveTrx engine didn’t load. Reload the page to try again.");
    ui.send.disabled = true;
    ui.speed.disabled = true;
  }
  if (state.micDenied) sys("Microphone blocked · sending only");
  setStatus();
  resizeViz();
  requestAnimationFrame(frame);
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

function setupOutput() {
  state.outGain = state.ctx.createGain();
  state.outGain.gain.value = 0.9;
  state.outAnalyser = state.ctx.createAnalyser();
  state.outAnalyser.fftSize = 4096;
  state.outAnalyser.smoothingTimeConstant = 0.5;
  state.outGain.connect(state.ctx.destination);
  state.outGain.connect(state.outAnalyser);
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

/* ------------------------------------------------------------ modem */

function buildModem() {
  if (state.tx) state.tx.free();
  state.timing = Array.from(pulse_timing(state.speed));
  state.freqs = Array.from(tone_frequencies(state.speed));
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

function bitRate(speed = state.speed) {
  const [tone, gap] = TIMING[speed];
  return Math.trunc(1e6 / (2 * (tone + gap)));
}
function speedText(speed = state.speed) {
  return `${SPEEDS[speed]} · ${bitRate(speed)} bit/s`;
}
function khzLabel(hz) {
  return `${Math.trunc(hz / 100) / 10} kHz`;
}

/* ------------------------------------------------------------ speed menu */

let menuActive = 0;
function renderSpeedMenu() {
  ui.speedLabel.textContent = speedText();
  ui.speedMenu.innerHTML = ORDER.map((k) =>
    `<li role="option" id="sp-${k}" data-k="${k}" aria-selected="${k === state.speed}">${speedText(k)}</li>`).join("");
  [...ui.speedMenu.children].forEach((li, i) => {
    li.addEventListener("click", () => pickSpeed(li.dataset.k));
    li.addEventListener("mousemove", () => markActive(i));
  });
}
function markActive(i) {
  const items = [...ui.speedMenu.children];
  menuActive = (i + items.length) % items.length;
  items.forEach((li, j) => li.classList.toggle("active", j === menuActive));
  ui.speedMenu.setAttribute("aria-activedescendant", items[menuActive].id);
}
function openMenu() {
  ui.speedMenu.classList.add("open");
  ui.speed.setAttribute("aria-expanded", "true");
  markActive(ORDER.indexOf(state.speed));
  ui.speedMenu.focus();
}
function closeMenu(refocus) {
  ui.speedMenu.classList.remove("open");
  ui.speed.setAttribute("aria-expanded", "false");
  [...ui.speedMenu.children].forEach((li) => li.classList.remove("active"));
  if (refocus) ui.speed.focus();
}
function pickSpeed(k) {
  closeMenu(true);
  if (k === state.speed || state.transmitting) return;
  state.speed = k;
  try { localStorage.setItem("wavetrx-speed", k); } catch (_) {}
  ui.speedLabel.textContent = speedText();
  [...ui.speedMenu.children].forEach((li) => li.setAttribute("aria-selected", String(li.dataset.k === k)));
  buildModem();
  dropIncoming();
  sys(`Speed set · ${speedText()}`);
  setStatus();
}
ui.speed.addEventListener("click", () => (ui.speedMenu.classList.contains("open") ? closeMenu(false) : openMenu()));
ui.speedMenu.addEventListener("keydown", (e) => {
  const items = [...ui.speedMenu.children];
  if (e.key === "ArrowDown") { e.preventDefault(); markActive(menuActive + 1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); markActive(menuActive - 1); }
  else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickSpeed(items[menuActive].dataset.k); }
  else if (e.key === "Escape" || e.key === "Tab") closeMenu(e.key === "Escape");
});
document.addEventListener("click", (e) => { if (!e.target.closest(".speed")) closeMenu(false); });

/* ------------------------------------------------------------ Spec / Scope */

function setView(v) {
  state.view = v;
  ui.seg.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === v)));
  ui.seg.classList.toggle("right", v === "scope");
  try { localStorage.setItem("wavetrx-view", v); } catch (_) {}
}
ui.seg.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
ui.trk.addEventListener("click", () => setView(state.view === "spec" ? "scope" : "spec"));

/* ------------------------------------------------------------ receive */

function onChunk(samples) {
  if (!state.rx || state.transmitting || !state.micOn) return;
  if (state.ctx.currentTime < state.resumeAt) return; // our own echo tail
  let text = null;
  try {
    text = state.rx.push(samples);
    state.levels = Array.from(state.rx.levels());
    state.lastChunk = performance.now();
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
    if (!state.incoming) state.incoming = new Incoming();
  } else if (!state.locked && state.incoming) {
    state.incoming.fail();
    state.incoming = null;
  }
  setStatus();
}

function received(text) {
  const bubble = state.incoming || new Incoming();
  state.incoming = null;
  bubble.success(text);
  if (navigator.vibrate) navigator.vibrate(25);
}

function dropIncoming() {
  if (state.incoming) { state.incoming.fail(); state.incoming = null; }
}

// Signal strength per tone (LOW, NEXT, HIGH, START, END), 0..1, from the
// receiver's levels in dB. A clean tone reads close to 0 dB.
const sig = { lv: [0, 0, 0, 0, 0], loud: 0, active: -1 };
function updateSignal(now) {
  const fresh = !state.transmitting && now - state.lastChunk < 120;
  for (let k = 0; k < 5; k++) {
    const target = fresh ? clamp((state.levels[k] + 26) / 24) : 0;
    sig.lv[k] += (target - sig.lv[k]) * .35;
  }
  sig.loud = Math.max(...sig.lv);
  let best = -1, bv = .25;
  sig.lv.forEach((v, k) => { if (k !== 1 && v > bv) { bv = v; best = k; } });   // NEXT is only a separator
  sig.active = best;
}

const measure = document.createElement("div");
measure.className = "measure";
document.body.appendChild(measure);

class Incoming {
  constructor() {
    const el = document.createElement("div");
    el.className = "in";
    el.innerHTML = `<canvas></canvas><div class="txt"></div>`;
    ui.log.appendChild(el);
    this.el = el;
    this.cv = el.querySelector("canvas");
    this.g = this.cv.getContext("2d");
    this.txt = el.querySelector(".txt");
    this.state = "rx";
    this.born = performance.now();
    this.endAt = 0;
    this.amp = 0; this.cyc = 3; this.ph = 0;
    scrollDown();
    void el.offsetWidth;
    el.classList.add("on");
    bubbles.add(this);
  }
  success(text) {
    this.state = "ok";
    this.endAt = performance.now();
    setTimeout(() => {
      // grow to the size the finished message will have, then become a normal bubble
      measure.style.maxWidth = `${(ui.log.clientWidth - 32) * .8}px`;   // same as .msg: 80% of the log's content width
      measure.textContent = text;
      const r = measure.getBoundingClientRect();
      this.txt.textContent = text;
      this.el.style.width = `${Math.ceil(r.width)}px`;
      this.el.style.height = `${Math.ceil(r.height)}px`;
      this.el.classList.add("ok");
      scrollDown();
      setTimeout(() => {
        const msg = document.createElement("div");
        msg.className = "msg rx";
        msg.style.animation = "none";
        msg.textContent = text;
        this.el.replaceWith(msg);
        bubbles.delete(this);
        scrollDown();
      }, 520);
    }, reduceMotion ? 0 : 320);
  }
  fail() {
    if (this.state !== "rx") return;
    this.state = "bad";
    this.endAt = performance.now();
    setTimeout(() => this.el.classList.add("bad"), reduceMotion ? 0 : 380);
    setTimeout(() => { this.el.remove(); bubbles.delete(this); }, 1000);
  }
  draw(now, dt) {
    const age = now - this.born;
    if (this.state === "rx" && age > 250 && !this.el.style.width) this.el.style.width = "150px";
    const cv = this.cv, g = this.g, dpr = Math.min(devicePixelRatio || 1, 2);
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    // the wave follows the live signal: height = strength, tightness = tone
    const targetCyc = sig.active >= 0 ? [1.6, 3, 4.2, 5.6, 7][sig.active] : this.cyc;
    this.cyc += (targetCyc - this.cyc) * .18;
    this.amp += (sig.loud - this.amp) * .3;
    this.ph += dt * .006 * (1 + this.cyc * .25);
    const end = this.state === "rx" ? 0 : seg(now, this.endAt, this.endAt + 400);
    const amp = (this.state === "ok" ? 1 - end : 1) * h * .34 * Math.max(this.amp, .08);
    const grain = (this.state === "bad" ? .7 * end : 0) + (1 - clamp(this.amp * 1.6)) * .22;
    g.lineCap = "round"; g.lineWidth = 2;
    g.strokeStyle = "#ff8a3d"; g.shadowColor = "#ff8a3d"; g.shadowBlur = 6;
    g.beginPath();
    for (let x = 8; x <= w - 8; x += 2) {
      const env = Math.sin(Math.PI * (x - 8) / (w - 16));
      let y = h / 2 - amp * env * Math.sin((x - 8) / (w - 16) * this.cyc * 2 * Math.PI - this.ph);
      y += grain * (noise(x + Math.floor(now / 45)) - .5) * h * .5;
      if (x === 8) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
    g.shadowBlur = 0;
  }
}
const bubbles = new Set();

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
    sys(`Couldn’t send: ${err.message || err}`);
    return;
  }
  const ctx = state.ctx;
  ctx.resume().catch(() => {});
  const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
  buffer.copyToChannel(samples, 0);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(state.outGain);

  const el = document.createElement("div");
  el.className = "msg tx";
  el.textContent = message;
  const prog = document.createElement("i");
  prog.className = "prog";
  el.appendChild(prog);
  ui.log.appendChild(el);
  scrollDown(true);

  state.transmitting = true;
  dropIncoming();
  ui.send.disabled = true;
  ui.speed.disabled = true;
  closeMenu(false);

  const startAt = ctx.currentTime + 0.06;
  state.txJob = { startAt, duration: samples.length / ctx.sampleRate, prog };
  src.start(startAt);
  src.onended = () => {
    state.transmitting = false;
    state.txJob = null;
    state.resumeAt = ctx.currentTime + 0.3;
    resetReceiver();
    prog.style.width = "100%";
    el.classList.add("sent");
    ui.send.disabled = false;
    ui.speed.disabled = false;
    setStatus();
  };
  setStatus();
}

/* ------------------------------------------------------------ status + log */

function setStatus() {
  let s = "listen", text = "Listening";
  if (!state.micOn) { s = "off"; text = state.micDenied ? "Microphone blocked" : "Microphone off"; }
  if (state.incoming) { s = "rx"; text = "Receiving"; }
  if (state.transmitting) { s = "tx"; text = "Sending"; }
  ui.state.dataset.s = s;
  if (ui.stateText.textContent !== text) ui.stateText.textContent = text;
}

function updateDiag() {
  if (!state.ctx) return;
  const mic = state.micRate ? khzLabel(state.micRate) : "–";
  const extra = state.ctx.state === "running" ? "" : ` · ${state.ctx.state.toUpperCase()}`;
  ui.diag.textContent = `MIC ${mic} · CTX ${khzLabel(state.ctx.sampleRate)}${extra}`;
}

function sys(text) {
  const div = document.createElement("div");
  div.className = "sys";
  div.textContent = text;
  ui.log.appendChild(div);
  scrollDown();
}

// The log follows new messages while it is at the bottom. If you scroll up
// to read, it stays where you are until you send something.
let pinned = true, touching = false;
ui.log.addEventListener("scroll", () => {
  pinned = ui.log.scrollHeight - ui.log.scrollTop - ui.log.clientHeight < 48;
}, { passive: true });
ui.log.addEventListener("touchstart", () => { touching = true; }, { passive: true });
addEventListener("touchend", () => { touching = false; }, { passive: true });
addEventListener("touchcancel", () => { touching = false; }, { passive: true });
ui.log.addEventListener("wheel", () => { touching = true; setTimeout(() => { touching = false; }, 150); }, { passive: true });

function scrollDown(force = false) {
  if (force) pinned = true;
  if (pinned) ui.log.scrollTop = ui.log.scrollHeight;
}

// bubbles keep changing size while they animate, so keep up with them
function keepBottom() {
  const log = ui.log;
  if (pinned && !touching && log.scrollHeight - log.scrollTop - log.clientHeight > 1) log.scrollTop = log.scrollHeight;
}

/* ------------------------------------------------------------ display + animation */

const vctx = ui.viz.getContext("2d");
let timeData = new Float32Array(4096);
let freqData = new Float32Array(2048);
const SPEC_MAX_HZ = 12000; // shows where a 24 kHz voice-mode microphone cuts off

function resizeViz() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  ui.viz.width = Math.max(1, Math.round(ui.viz.offsetWidth * dpr));
  ui.viz.height = Math.max(1, Math.round(ui.viz.offsetHeight * dpr));
}
addEventListener("resize", resizeViz);

let last = performance.now();
function frame(now) {
  const dt = Math.min(50, now - last);
  last = now;
  updateSignal(now);
  const analyser = state.transmitting ? state.outAnalyser : (state.micOn ? state.micAnalyser : null);
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.clearRect(0, 0, ui.viz.width, ui.viz.height);
  if (analyser) {
    if (state.view === "spec") drawSpectrum(analyser);
    else drawScope(analyser);
  }
  for (const b of bubbles) b.draw(now, dt);
  keepBottom();
  if (state.txJob) {
    const p = clamp((state.ctx.currentTime - state.txJob.startAt) / state.txJob.duration);
    state.txJob.prog.style.width = `${(p * 100).toFixed(1)}%`;
  }
  requestAnimationFrame(frame);
}

function drawScope(analyser) {
  const w = ui.viz.width, h = ui.viz.height, dpr = w / Math.max(1, ui.viz.clientWidth);
  if (timeData.length !== analyser.fftSize) timeData = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(timeData);
  let peak = 0.02;
  for (let i = 0; i < timeData.length; i++) peak = Math.max(peak, Math.abs(timeData[i]));
  const scale = (h * 0.38) / peak;
  vctx.lineWidth = 2 * dpr;
  vctx.strokeStyle = "#ff8a3d";
  vctx.shadowColor = "#ff8a3d";
  vctx.shadowBlur = 8 * dpr;
  vctx.beginPath();
  const n = 160; // the most recent ~3 ms: a few cycles of each tone
  const off = timeData.length - n;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w;
    const y = h / 2 - timeData[off + i] * scale;
    if (i) vctx.lineTo(x, y); else vctx.moveTo(x, y);
  }
  vctx.stroke();
  vctx.shadowBlur = 0;
}

function drawSpectrum(analyser) {
  const w = ui.viz.width, h = ui.viz.height, dpr = w / Math.max(1, ui.viz.clientWidth);
  if (freqData.length !== analyser.frequencyBinCount) freqData = new Float32Array(analyser.frequencyBinCount);
  analyser.getFloatFrequencyData(freqData);
  const binHz = state.ctx.sampleRate / 2 / freqData.length;
  const lastBin = Math.min(freqData.length - 1, Math.floor(SPEC_MAX_HZ / binHz));
  const minDb = -110, maxDb = -10;
  const base = h - 16 * dpr;
  const yOf = (db) => base - clamp((db - minDb) / (maxDb - minDb)) * (base - 8 * dpr);
  const xOf = (hz) => (hz / SPEC_MAX_HZ) * w;

  // tone markers for the current speed
  vctx.font = `${10 * dpr}px "Fira Sans", sans-serif`;
  vctx.textAlign = "center";
  vctx.textBaseline = "alphabetic";
  "LNHSE".split("").forEach((c, i) => {
    const x = xOf(state.freqs[i]);
    vctx.fillStyle = "#ff8a3d26";
    vctx.fillRect(x - dpr / 2, 6 * dpr, dpr, base - 6 * dpr);
    vctx.fillStyle = i === sig.active ? "#ffb070" : "#a99f8a";
    vctx.fillText(c, x, h - 4 * dpr);
  });

  vctx.beginPath();
  for (let b = 0; b <= lastBin; b++) {
    const x = xOf(b * binHz), y = yOf(freqData[b]);
    if (b) vctx.lineTo(x, y); else vctx.moveTo(x, y);
  }
  vctx.lineWidth = 1.4 * dpr;
  vctx.strokeStyle = "#ff8a3d";
  vctx.shadowColor = "#ff8a3d";
  vctx.shadowBlur = 6 * dpr;
  vctx.stroke();
  vctx.shadowBlur = 0;
  vctx.lineTo(xOf(lastBin * binHz), base);
  vctx.lineTo(0, base);
  vctx.closePath();
  vctx.fillStyle = "#ff8a3d24";
  vctx.fill();
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && state.ctx && state.ctx.state !== "running") state.ctx.resume();
});
