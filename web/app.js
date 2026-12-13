// WaveTrx web UI. The protocol itself runs in WebAssembly (./pkg), compiled
// from the original Rust crate; this file only does audio I/O and the UI.
import init, {
    WebTransmitter,
    WebReceiver,
    pulse_timing,
    tone_frequencies,
} from "./pkg/wavetrx_web.js?v=__BUILD__";

// The deploy workflow replaces the BUILD placeholder below with the commit id,
// here and in index.html, so every deploy loads its own files, not cached ones.
const BUILD = "__BUILD__";
const DEPLOYED = /^[0-9a-f]{7,40}$/.test(BUILD);   // false for a local copy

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
    hint: $("hint"), srcBtn: $("src-btn"), scrim: $("scrim"), sources: $("sources"), srcClose: $("src-close"),
    rec: $("rec"), recLabel: $("rec-label"),
};

const SPEEDS = {
    turbo: "Turbo", fast: "Fast", default: "Normal", robust: "Robust", slow: "Slow", voice: "Voice", custom: "Custom",
};
const ORDER = ["turbo", "fast", "default", "robust", "slow", "voice", "custom"];
const TIMING = {   // tone and gap in µs, the same table as wavetrx-web/src/lib.rs
    turbo: [1000, 0], fast: [1000, 100], default: [1000, 2000], robust: [2000, 2000], slow: [4000, 4000], voice: [12000, 4000],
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
    micOn: false, micDenied: false, micLost: false, micMuted: false, micSettled: false,
    transmitting: false, resumeAt: 0,
    levels: [-120, -120, -120, -120, -120], lastChunk: 0,
    locked: false, bits: 0, incoming: null, txJob: null,
    view: "spec",
};

// DEV: the custom speed (temporary). Five frequencies in Hz as LOW, NEXT,
// HIGH, START, END, tone and gap in microseconds. Kept between visits and
// shareable as a link: #custom=tone,gap,low,next,high,start,end
const CUSTOM_DEFAULT = { tone: 6000, gap: 2000, freqs: [16000, 16500, 17000, 17500, 18000] };
function parseCustom(text) {
    const n = String(text).split(",").map(Number);
    if (n.length !== 7 || n.some((v) => !Number.isFinite(v))) return null;
    return { tone: Math.round(n[0]), gap: Math.round(n[1]), freqs: n.slice(2) };
}
const customText = (c) => [c.tone, c.gap, ...c.freqs.map((f) => +f.toFixed(1))].join(",");
let customFromLink = false;
try {
    const fromHash = location.hash.startsWith("#custom=") ? parseCustom(decodeURIComponent(location.hash.slice(8))) : null;
    const stored = parseCustom(localStorage.getItem("wavetrx-custom") || "");
    state.custom = fromHash || stored || { ...CUSTOM_DEFAULT, freqs: [...CUSTOM_DEFAULT.freqs] };
    // a link only brings its settings in; the page still opens on Voice
    if (fromHash) { customFromLink = true; localStorage.setItem("wavetrx-custom", customText(fromHash)); }
    if (location.hash.startsWith("#custom=")) history.replaceState(null, "", location.pathname + location.search);
} catch (_) { state.custom = { ...CUSTOM_DEFAULT, freqs: [...CUSTOM_DEFAULT.freqs] }; }
const timingOf = (speed) => (speed === "custom" ? [state.custom.tone, state.custom.gap] : TIMING[speed]);

// Every load starts on Voice (the speed is not remembered between visits).
// The custom settings themselves are kept.
try {
    localStorage.removeItem("wavetrx-speed");   // tidy up what older versions saved
    const view = localStorage.getItem("wavetrx-view");
    if (view === "spec" || view === "scope") state.view = view;
} catch (_) { /* storage can be blocked: keep the defaults */ }

/* ------------------------------------------------------------ loading */

// Load the Rust engine straight away, so sliding the switch can start audio
// at once (phones only allow audio and the microphone inside that tap).
const ready = init({ module_or_path: new URL(`./pkg/wavetrx_web_bg.wasm?v=${BUILD}`, import.meta.url) })
    .then(() => { state.wasm = true; })
    .catch((err) => { console.error(err); state.wasmError = err; })
    .finally(() => { ui.power.disabled = false; });

/* ------------------------------------------------------------ always the latest version */

// GitHub Pages lets browsers keep index.html for up to 10 minutes. On the
// opening screen, ask which version is live (never cached) and, if it is a
// newer one, reload under a new address so the browser fetches it fresh.
async function checkForUpdate() {
    if (!DEPLOYED || state.started) return;
    try {
        const res = await fetch(`version.json?t=${Date.now()}`, { cache: "no-store" });
        const { build } = await res.json();
        if (!build || build === BUILD || state.started) return;
        const key = "wavetrx-reloaded-for";
        if (sessionStorage.getItem(key) === build) return;   // reload at most once per version
        sessionStorage.setItem(key, build);
        location.replace(`${location.pathname}?v=${build}${location.hash}`);
    } catch (_) { /* offline or blocked: keep this copy */ }
}
checkForUpdate();
addEventListener("pageshow", (e) => { if (e.persisted) checkForUpdate(); });   // restored from back/forward
document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForUpdate(); });
// tidy the address bar after such a reload
if (new URLSearchParams(location.search).has("v")) history.replaceState(null, "", location.pathname + location.hash);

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
    state.ctx.resume().catch(() => { });
    const mic = openMic(true)
        .catch((err) => { console.warn(err); state.micDenied = true; })
        .finally(() => { state.micSettled = true; ui.hint.classList.remove("show"); });
    // If the permission question is still open when the animation is done,
    // say what the page is waiting for (the browser's prompt is easy to miss).
    setTimeout(() => {
        if (state.micSettled) return;
        ui.hint.textContent = "Allow the microphone to continue";
        ui.hint.classList.add("show");
    }, (reduceMotion ? 150 : T_OPEN) + 500);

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
    state.ctx.onstatechange = () => { updateDiag(); setStatus(); };
    updateDiag();
    if (state.wasm) {
        sys(`Link ready · ${speedText()}`);
        if (customFromLink) sys("Custom settings loaded from the link · pick Custom to use them");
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
        await state.ctx.audioWorklet.addModule(`tap-worklet.js?v=${BUILD}`);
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
    watchTrack(stream);
    const settings = stream.getAudioTracks()[0]?.getSettings?.() || {};
    state.micRate = settings.sampleRate || null;
    state.micOn = true;
    updateDiag();
}

// Phones can stop the microphone (screen locked, another app, a call).
// Notice it, so the page never says "Listening" while it is deaf.
function watchTrack(stream) {
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    track.addEventListener("ended", () => {
        if (state.stream !== stream) return;
        state.micOn = false;
        state.micLost = true;
        dropIncoming();
        sys("Microphone stopped · tap anywhere to restart it");
        setStatus();
    });
    track.addEventListener("mute", () => { if (state.stream === stream) { state.micMuted = true; setStatus(); } });
    track.addEventListener("unmute", () => { if (state.stream === stream) { state.micMuted = false; setStatus(); } });
}

// Phones only allow audio to restart after a tap, so any tap on the page
// resumes paused audio and reopens a microphone that was stopped.
let reviving = false;
addEventListener("pointerdown", () => {
    if (!state.opened || !state.ctx) return;
    if (state.ctx.state !== "running") state.ctx.resume().catch(() => { });
    if (state.micLost && !reviving) {
        reviving = true;
        try { state.source && state.source.disconnect(); } catch (_) { /* already gone */ }
        openMic()
            .then(() => { state.micLost = false; state.micMuted = false; sys("Microphone back on"); })
            .catch((err) => console.warn(err))
            .finally(() => { reviving = false; setStatus(); });
    }
}, { capture: true, passive: true });

/* ------------------------------------------------------------ modem */

function buildModem() {
    if (state.tx) state.tx.free();
    if (state.speed === "custom") {
        const c = state.custom;
        try {
            state.tx = WebTransmitter.custom(state.ctx.sampleRate, c.tone, c.gap, Float32Array.from(c.freqs));
            state.timing = [c.tone, c.gap];
            state.freqs = [...c.freqs];
        } catch (err) {
            sys(`Custom speed rejected: ${err.message || err} · back to Voice`);
            state.speed = "voice";
            return buildModem();
        }
    } else {
        state.timing = Array.from(pulse_timing(state.speed));
        state.freqs = Array.from(tone_frequencies(state.speed));
        state.tx = new WebTransmitter(state.ctx.sampleRate, state.speed);
    }
    resetReceiver();
}

function resetReceiver() {
    if (state.rx) {
        try { state.rx.free(); } catch (_) { /* already gone after a trap */ }
    }
    const c = state.custom;
    state.rx = state.speed === "custom"
        ? WebReceiver.custom(state.ctx.sampleRate, c.tone, c.gap, Float32Array.from(c.freqs))
        : new WebReceiver(state.ctx.sampleRate, state.speed);
    state.locked = false;
    state.bits = 0;
}

function bitRate(speed = state.speed) {
    const [tone, gap] = timingOf(speed);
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
        `<li role="option" id="sp-${k}" data-k="${k}" aria-selected="${k === state.speed}">${speedText(k)}</li>`).join("") +
        `<li role="option" id="sp-edit" data-k="edit" class="edit" aria-selected="false">Edit custom speed…</li>`;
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
    if (k === "edit") { closeMenu(false); openDev(); return; }
    closeMenu(true);
    if (k === state.speed || state.transmitting) return;
    state.speed = k;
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
    try { localStorage.setItem("wavetrx-view", v); } catch (_) { }
}
ui.seg.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
ui.trk.addEventListener("click", () => setView(state.view === "spec" ? "scope" : "spec"));

/* ------------------------------------------------------------ receive */

function onChunk(samples) {
    if (rec.on) recPush(samples);   // the recorder gets every chunk the microphone delivers, before any filtering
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
    // noise can decode to invisible bytes (0x00, control chars, broken UTF-8): strip them
    const clean = text == null ? "" : text
        .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\ufeff\ufffd]/g, "")
        .trim();
    if (clean.length) {
        received(clean);
    } else if (text != null) {          // a message came through but had nothing visible in it
        dropIncoming();
    } else if (state.locked && state.bits >= 8) {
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
const sig = { lv: [0, 0, 0, 0, 0], loud: 0, active: -1, top: -1 };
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
    let top = -1, tv = .25;
    sig.lv.forEach((v, k) => { if (v > tv) { tv = v; top = k; } });
    sig.top = top;   // loudest tone of all five, lit up in the spectrum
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
            // the text gets its final width at once, so it never re-wraps while the bubble resizes
            this.txt.style.width = `${Math.ceil(r.width) - 26}px`;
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

/* ------------------------------------------------------------ record (for testing) */

// Saves exactly what the receiver is fed: the raw microphone samples at the
// audio context's rate, as a 32-bit float mono WAV. The file name carries the
// speed settings so the recording can be replayed into the decoder offline.
const REC_MAX_S = 300;   // stop by itself after 5 minutes (about 55 MB at 48 kHz)
const rec = { on: false, chunks: [], count: 0, start: 0, timer: 0 };

function recPush(samples) {
    rec.chunks.push(new Float32Array(samples));
    rec.count += samples.length;
    if (rec.count >= REC_MAX_S * state.ctx.sampleRate) recStop();
}

function recStart() {
    if (!state.ctx || !state.micOn) { sys("Recording needs the microphone on"); return; }
    rec.on = true; rec.chunks = []; rec.count = 0; rec.start = performance.now();
    ui.rec.setAttribute("aria-pressed", "true");
    recTick();
    rec.timer = setInterval(recTick, 250);
    sys(`Recording the microphone · ${speedText()}`);
}

function recTick() {
    const s = Math.floor((performance.now() - rec.start) / 1000);
    ui.recLabel.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function recStop() {
    if (!rec.on) return;
    rec.on = false;
    clearInterval(rec.timer);
    ui.rec.setAttribute("aria-pressed", "false");
    ui.recLabel.textContent = "Record audio";
    const rate = state.ctx.sampleRate, n = rec.count;
    if (!n) { sys("Nothing was recorded"); return; }
    const blob = wavFloat32(rec.chunks, n, rate);
    rec.chunks = [];
    const [tone, gap] = state.timing;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const name = `wavetrx-${state.speed}-${tone}us-${gap}us-${state.freqs.map((f) => Math.round(f)).join("_")}Hz-${rate}-${stamp}.wav`;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.download = name;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    sys(`Recording saved · ${(n / rate).toFixed(1)} s · ${name}`);
}

// 32-bit float mono WAV (format 3, IEEE float)
function wavFloat32(chunks, n, rate) {
    const head = new DataView(new ArrayBuffer(44));
    const str = (o, s) => { for (let i = 0; i < s.length; i++) head.setUint8(o + i, s.charCodeAt(i)); };
    str(0, "RIFF"); head.setUint32(4, 36 + n * 4, true); str(8, "WAVE");
    str(12, "fmt "); head.setUint32(16, 16, true); head.setUint16(20, 3, true); head.setUint16(22, 1, true);
    head.setUint32(24, rate, true); head.setUint32(28, rate * 4, true); head.setUint16(32, 4, true); head.setUint16(34, 32, true);
    str(36, "data"); head.setUint32(40, n * 4, true);
    return new Blob([head, ...chunks], { type: "audio/wav" });
}

ui.rec.addEventListener("click", () => (rec.on ? recStop() : recStart()));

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
    ctx.resume().catch(() => { });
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
    if (!state.micOn) {
        s = "off";
        text = state.micDenied ? "Microphone blocked" : state.micLost ? "Mic stopped · tap to restart" : "Microphone off";
    } else if (state.micMuted) { s = "off"; text = "Microphone paused"; }
    if (state.incoming) { s = "rx"; text = "Receiving"; }
    if (state.transmitting) { s = "tx"; text = "Sending"; }
    if (state.ctx && state.opened && state.ctx.state !== "running") { s = "off"; text = "Audio paused · tap to resume"; }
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
    // the spectrum keeps its scale and tone lanes even with no signal
    if (state.view === "spec") drawSpectrum(analyser);
    else if (analyser) drawScope(analyser);
    for (const b of bubbles) b.draw(now, dt);
    keepBottom();
    if (state.txJob) {
        const p = clamp((state.ctx.currentTime - state.txJob.startAt) / state.txJob.duration);
        state.txJob.prog.style.width = `${(p * 100).toFixed(1)}%`;
    }
    requestAnimationFrame(frame);
}

// The title's glass (on the opening panel and in the chat header): the
// opening page's valve glow behind WaveTrx. Every few seconds the glow replays
// the power-on flicker; the wave fades and turns deep red with it, while the
// name itself stays lit. It runs from the moment the page loads.
const warm = (a) => [196, 64, 22].map((v, i) => Math.round(v + ([255, 160, 90][i] - v) * a)).join(",");
const titles = [...document.querySelectorAll("[data-title]")].map((el) => {
    const cv = el.querySelector("canvas");
    return { el, glow: el.querySelector(".tg-glow"), rim: el.querySelector(".tg-rim"), cv, g: cv.getContext("2d"), next: 0, at: -1e9 };
});

function drawTitle(t, now) {
    if (!t.el.offsetParent) return;   // hidden (the panel not on screen)
    let b = 1;
    if (!reduceMotion) {
        if (!t.next) t.next = now + 3500 + Math.random() * 3000;
        if (now >= t.next) { t.at = now; t.next = now + 3500 + Math.random() * 3000; }
        b = flicker(now - t.at) * (.93 + .07 * Math.sin(now / 450));
    }
    const a = Math.max(0, Math.min(1, b));
    t.glow.style.opacity = a.toFixed(3);
    t.glow.style.filter = `hue-rotate(${(-12 * (1 - a)).toFixed(1)}deg) saturate(${(1 + .3 * (1 - a)).toFixed(2)})`;
    t.rim.style.opacity = (a * .35).toFixed(3);

    const { cv, g } = t, dpr = Math.min(devicePixelRatio || 1, 2);
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const fade = Math.pow(a, 1.6), c = warm(a);
    const amp = h * .38 * (reduceMotion ? 1 : .6 + .4 * Math.sin(now / 900));
    const phase = reduceMotion ? 0 : now / 620;
    const thick = h > 50 ? 1.4 : 1;   // a slightly heavier line on the big glass
    g.lineWidth = (2 + .8 * (1 - a)) * thick; g.lineCap = "round";
    g.strokeStyle = `rgba(${c},${(.5 * fade).toFixed(3)})`;
    g.shadowColor = `rgb(${c})`; g.shadowBlur = 10 * fade * thick;
    g.beginPath();
    for (let x = 0; x <= w; x += 1.5) {
        const y = h / 2 - amp * Math.sin(Math.PI * x / w) * Math.sin(x / w * 3 * Math.PI - phase);
        if (x) g.lineTo(x, y); else g.moveTo(x, y);
    }
    g.stroke();
    g.shadowBlur = 0;
}
function titleLoop(now) {
    for (const t of titles) drawTitle(t, now);
    requestAnimationFrame(titleLoop);
}
requestAnimationFrame(titleLoop);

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

// The display covers the current speed's tones (0 Hz to 1.5x the highest),
// so the tones spread across its width.
// The display covers the band the current tones use, with some room on both
// sides (Voice: 0 to 4 kHz; a 16-18 kHz custom speed: 15 to 19 kHz).
function specRange() {
    const lo0 = Math.min(...state.freqs), hi0 = Math.max(...state.freqs);
    const pad = Math.max((hi0 - lo0) * .5, 500);
    return [Math.max(0, lo0 - pad), Math.min(hi0 + pad, state.ctx.sampleRate / 2)];
}
function specStep(maxHz) {
    for (const step of [500, 1000, 2000, 5000]) if (maxHz / step <= 7) return step;
    return 10000;
}
const FONT = (px, weight) => `${weight} ${px}px "Fira Sans", system-ui, sans-serif`;

function drawSpectrum(analyser) {
    const dpr = ui.viz.width / Math.max(1, ui.viz.clientWidth);
    const w = ui.viz.width / dpr, h = ui.viz.height / dpr;
    vctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const [lo, hi] = specRange();
    const xOf = (hz) => ((hz - lo) / (hi - lo)) * w;
    const top = 18, base = h - 18;
    const minDb = -110, maxDb = -10;
    const yOf = (db) => base - clamp((db - minDb) / (maxDb - minDb)) * (base - top);

    // one lane per tone, as wide as the band the receiver listens to
    const lane = Math.max(4, xOf(lo + 1e6 / state.timing[0]));
    vctx.textAlign = "center";
    vctx.textBaseline = "alphabetic";
    "LNHSE".split("").forEach((c, i) => {
        const x = xOf(state.freqs[i]), on = i === sig.top;
        const grad = vctx.createLinearGradient(0, 0, 0, base);
        grad.addColorStop(0, on ? "#ff8a3d40" : "#ff8a3d12");
        grad.addColorStop(1, on ? "#ff8a3d10" : "#ff8a3d04");
        vctx.fillStyle = grad;
        vctx.fillRect(x - lane / 2, 0, lane, base);
        vctx.font = FONT(10, 500);
        vctx.fillStyle = on ? "#ffc08a" : "#8c8270";
        vctx.fillText(c, x, 13);
    });

    // the spectrum itself
    if (analyser) drawTrace(analyser, lo, hi, xOf, yOf, base);

    // kHz scale: notches along the bottom edge, numbers on the big ones
    vctx.fillStyle = "#ffffff18";
    vctx.fillRect(0, base, w, 1);
    const major = specStep(hi - lo), minor = major / 2;
    vctx.font = FONT(9, 400);
    for (let hz = Math.ceil(lo / minor + 1e-9) * minor; hz < hi; hz += minor) {
        const x = xOf(hz), big = hz % major === 0;
        vctx.fillStyle = "#a99f8a";
        vctx.fillRect(x - .5, base, 1, big ? 6 : 3);
        if (big && x > 10 && x < w - 10) vctx.fillText(`${Math.trunc(hz / 100) / 10}k`, x, h - 4);
    }
}

function drawTrace(analyser, lo, hi, xOf, yOf, base) {
    if (freqData.length !== analyser.frequencyBinCount) freqData = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(freqData);
    const binHz = state.ctx.sampleRate / 2 / freqData.length;
    const firstBin = Math.max(0, Math.floor(lo / binHz));
    const lastBin = Math.min(freqData.length - 1, Math.ceil(hi / binHz));
    vctx.beginPath();
    for (let b = firstBin; b <= lastBin; b++) {
        const x = xOf(b * binHz), y = yOf(freqData[b]);
        if (b > firstBin) vctx.lineTo(x, y); else vctx.moveTo(x, y);
    }
    vctx.lineWidth = 1.4;
    vctx.strokeStyle = "#ff8a3d";
    vctx.shadowColor = "#ff8a3d";
    vctx.shadowBlur = 6;
    vctx.stroke();
    vctx.shadowBlur = 0;
    vctx.lineTo(xOf(lastBin * binHz), base);
    vctx.lineTo(xOf(firstBin * binHz), base);
    vctx.closePath();
    vctx.fillStyle = "#ff8a3d24";
    vctx.fill();
}

/* ------------------------------------------------------------ DEV: custom speed editor (temporary) */

const dev = {
    el: $("dev"), tone: $("dev-tone"), gap: $("dev-gap"), tones: $("dev-tones"),
    from: $("dev-from"), to: $("dev-to"), report: $("dev-report"), link: $("dev-link"),
};
const DEV_NAMES = ["LOW", "NEXT", "HIGH", "START", "END"];
dev.tones.innerHTML = DEV_NAMES.map((n, i) =>
    `<div class="dev-row"><b>${n}</b><input type="number" step="10" inputmode="decimal" data-i="${i}" aria-label="${n} in Hz"><span id="dev-bin-${i}"></span></div>`).join("");
const devInputs = [...dev.tones.querySelectorAll("input")];
const devRate = () => (state.ctx ? state.ctx.sampleRate : 48000);
const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function devRead() {
    return {
        tone: Math.round(parseFloat(dev.tone.value) * 1000),
        gap: Math.round(parseFloat(dev.gap.value) * 1000),
        freqs: devInputs.map((i) => parseFloat(i.value)),
    };
}
function devFill(c) {
    dev.tone.value = c.tone / 1000;
    dev.gap.value = c.gap / 1000;
    devInputs.forEach((inp, i) => { inp.value = +c.freqs[i].toFixed(1); });
    dev.from.value = Math.round(Math.min(...c.freqs));
    dev.to.value = Math.round(Math.max(...c.freqs));
    devAnalyse();
}

// Works out the FFT the receiver will use for these settings: the window is
// one tone long, so the bins are (sample rate / samples per tone) Hz wide.
// Reports where each tone falls, how far apart the closest two are, and
// anything that will not work.
function devAnalyse() {
    const c = devRead(), sr = devRate(), out = [];
    const valid = Number.isFinite(c.tone) && c.tone >= 500 && Number.isFinite(c.gap) && c.gap >= 0 && c.freqs.every((f) => Number.isFinite(f) && f > 0);
    if (!valid) {
        dev.report.innerHTML = `<span class="bad">Fill in a tone of at least 0.5 ms, a gap of 0 or more, and five frequencies above 0 Hz.</span>`;
        devInputs.forEach((_, i) => { $(`dev-bin-${i}`).textContent = ""; });
        return { ok: false };
    }
    const n = Math.floor((sr * c.tone) / 1e6);          // samples per tone, as the library sizes it
    const bin = sr / n;
    const ks = c.freqs.map((f) => Math.trunc(0.5 + (n * f) / sr));   // the library's bin choice
    let ok = true;
    c.freqs.forEach((f, i) => {
        const off = f / bin - ks[i];
        const loss = off ? 20 * Math.log10(Math.abs(Math.sin(Math.PI * off) / (Math.PI * off))) : 0;
        const span = $(`dev-bin-${i}`);
        span.textContent = `bin ${ks[i]} · ${off >= 0 ? "+" : ""}${Math.round(off * 100)}%${loss < -0.5 ? ` · ${loss.toFixed(1)} dB` : ""}`;
        span.className = loss < -1.5 || f >= sr / 2 ? "bad" : "";
    });
    out.push(`${sr} Hz · tone = ${n} samples`);
    out.push(`bin width ${bin.toFixed(1)} Hz`);
    let close = { d: Infinity };
    for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) {
        const d = Math.abs(ks[a] - ks[b]);
        if (d < close.d) close = { d, a, b, hz: Math.abs(c.freqs[a] - c.freqs[b]) };
    }
    const pair = `${DEV_NAMES[close.a]} and ${DEV_NAMES[close.b]}`;
    if (close.d === 0) { ok = false; out.push(`<span class="bad">${pair} fall in the same bin: they can't be told apart</span>`); }
    else if (close.d < 2) { ok = false; out.push(`<span class="bad">${pair}: ${close.d} bin apart, they will leak into each other</span>`); }
    else if (close.d < 3) out.push(`<span class="warn">${pair}: ${close.d} bins apart (3+ is safer)</span>`);
    else out.push(`closest: ${pair}, ${close.d} bins apart`);
    const top = Math.max(...c.freqs);
    if (top >= sr / 2) { ok = false; out.push(`<span class="bad">${Math.round(top)} Hz is above half the sample rate (${sr / 2} Hz)</span>`); }
    else if (state.micRate && top >= state.micRate / 2) out.push(`<span class="bad">this mic runs at ${khzLabel(state.micRate)}: it can't hear above ${khzLabel(state.micRate / 2)}</span>`);
    else if (top > 19000) out.push(`<span class="warn">most phone speakers and mics are weak above ~19 kHz</span>`);
    const pulse = c.tone + c.gap, hello = ((16 * 5 + 4) * pulse + 8 * c.gap) / 1e6;
    out.push(`${Math.trunc(1e6 / (2 * pulse))} bit/s · "hello" takes ${hello.toFixed(1)} s`);
    dev.report.innerHTML = out.join("\n");
    return { ok, n, bin, ks, close };
}

function devSpread() {
    const a = parseFloat(dev.from.value), b = parseFloat(dev.to.value);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= a) {
        dev.report.innerHTML = `<span class="bad">Set From below To (in Hz) to spread the tones.</span>`;
        return;
    }
    devInputs.forEach((inp, i) => { inp.value = +(a + ((b - a) * i) / 4).toFixed(1); });
    devAnalyse();
}
// moves every tone to the centre of its nearest bin, where the FFT reads it fully
function devSnap() {
    const c = devRead(), sr = devRate(), n = Math.floor((sr * c.tone) / 1e6), bin = sr / n;
    if (!(n > 0)) return devAnalyse();
    devInputs.forEach((inp, i) => {
        const f = c.freqs[i];
        if (Number.isFinite(f)) inp.value = +(Math.max(1, Math.round(f / bin)) * bin).toFixed(1);
    });
    devAnalyse();
}
// the shortest tone (in 0.5 ms steps) that puts the closest two tones 3 bins apart, then snaps
function devAuto() {
    const c = devRead();
    if (!c.freqs.every(Number.isFinite)) return devAnalyse();
    let dmin = Infinity;
    for (let a = 0; a < 5; a++) for (let b = a + 1; b < 5; b++) dmin = Math.min(dmin, Math.abs(c.freqs[a] - c.freqs[b]));
    if (!(dmin > 0)) { dev.report.innerHTML = `<span class="bad">Two tones have the same frequency.</span>`; return; }
    dev.tone.value = Math.max(0.5, Math.ceil((3 / dmin) * 1000 * 2) / 2);
    devSnap();
}
function devLink(c) {
    return `${location.origin}${location.pathname}#custom=${customText(c)}`;
}

function openDev() {
    closeSources();
    devFill(state.custom);
    ui.scrim.classList.add("open");
    dev.el.classList.add("open");
    dev.el.inert = false;
    dev.tone.focus({ preventScroll: true });
}
function closeDev() {
    if (!dev.el.classList.contains("open")) return;
    ui.scrim.classList.remove("open");
    dev.el.classList.remove("open");
    dev.el.inert = true;
}
function devApply() {
    const r = devAnalyse();
    if (!r.ok) return;
    const c = devRead();
    if (state.transmitting) { dev.report.innerHTML += `\n<span class="warn">wait until sending is done</span>`; return; }
    state.custom = c;
    try { localStorage.setItem("wavetrx-custom", customText(c)); } catch (_) { }
    closeDev();
    renderSpeedMenu();
    if (state.speed === "custom") {
        buildModem();
        dropIncoming();
        ui.speedLabel.textContent = speedText();
        sys(`Custom speed updated · ${speedText()}`);
        setStatus();
    } else {
        pickSpeed("custom");
    }
}
dev.el.addEventListener("input", (e) => { if (e.target.matches("#dev-tone, #dev-gap, .dev-row input")) devAnalyse(); });
$("dev-spread").addEventListener("click", devSpread);
$("dev-snap").addEventListener("click", devSnap);
$("dev-auto").addEventListener("click", devAuto);
$("dev-apply").addEventListener("click", devApply);
$("dev-close").addEventListener("click", closeDev);
dev.link.addEventListener("click", async () => {
    const url = devLink(devRead());
    try {
        await navigator.clipboard.writeText(url);
        dev.link.textContent = "Copied";
        setTimeout(() => { dev.link.textContent = "Copy link"; }, 1500);
    } catch (_) {
        dev.report.innerHTML += `\n<span class="warn">copy this link:</span>\n${esc(url)}`;
    }
});
document.addEventListener("click", (e) => { if (!e.target.closest("#dev, .speed")) closeDev(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDev(); });

/* ------------------------------------------------------------ sources */

function openSources() {
    closeMenu(false);
    ui.scrim.classList.add("open");
    ui.sources.classList.add("open");
    ui.sources.inert = false;
    ui.srcBtn.setAttribute("aria-expanded", "true");
    ui.sources.querySelector("a").focus({ preventScroll: true });
}
function closeSources() {
    if (!ui.sources.classList.contains("open")) return;
    ui.scrim.classList.remove("open");
    ui.sources.classList.remove("open");
    ui.sources.inert = true;
    ui.srcBtn.setAttribute("aria-expanded", "false");
    ui.srcBtn.focus({ preventScroll: true });
}
ui.srcBtn.addEventListener("click", openSources);
ui.srcClose.addEventListener("click", closeSources);
// a click anywhere outside the window closes it (the dimmed chat or the sides on a wide screen)
document.addEventListener("click", (e) => { if (!e.target.closest("#sources, #src-btn")) closeSources(); });
document.addEventListener("keydown", (e) => {
    if (!ui.sources.classList.contains("open")) return;
    if (e.key === "Escape") { closeSources(); return; }
    if (e.key !== "Tab") return;
    // keep keyboard focus inside the window while it is open
    const items = [...ui.sources.querySelectorAll("a, button")];
    const i = items.indexOf(document.activeElement);
    if (e.shiftKey && i <= 0) { e.preventDefault(); items[items.length - 1].focus(); }
    else if (!e.shiftKey && i === items.length - 1) { e.preventDefault(); items[0].focus(); }
});

document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.ctx && state.ctx.state !== "running") state.ctx.resume();
});
