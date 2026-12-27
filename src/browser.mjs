import { compareWithBaseline } from "./image-compare.mjs";
import { PRIVATE_IO_SHIM, BrowserCompanion, answerDialogs, sessionAction } from "./browser-session.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  findBrowserExecutable,
  createProfileDir,
  removeDir,
  ensureDir,
  startStaticServer,
  sleep,
  scrubSensitiveText,
  killProcessTree,
} from "./utils.mjs";

const AUDIO_SHIM_SCRIPT = `
(() => {
  window.__ghostAudioEvents = window.__ghostAudioEvents || [];
  const logAudio = (kind, detail) => {
    try {
      window.__ghostAudioEvents.push({
        kind,
        detail: String(detail || "").slice(0, 160),
        time: Date.now()
      });
    } catch {}
  };

  // Patch AudioNode.prototype.connect IMMEDIATELY (not lazily inside new AudioContext)
  // and return destination per Web Audio spec so chained calls continue to work.
  // Routes audio through a SILENT analysis tap (ChannelSplitter + L/R AnalyserNode + GainNode(0))
  // so speaker output stays 0.00% while ghost-test measures peak/RMS/clipping/stereo pan.
  const ctxTaps = new WeakMap();
  const spatialNodes = [];
  let listenerState = { px: 0, py: 0, pz: 0, fx: 0, fy: 0, fz: -1 };
  let maxPeakSeen = 0;
  let clippedCount = 0;

  const ensureCtxTap = (ctx, origConnect) => {
    let tap = ctxTaps.get(ctx);
    if (tap) return tap;
    try {
      const bus = ctx.createGain();
      bus.gain.value = 1;
      const splitter = ctx.createChannelSplitter(2);
      const analyserL = ctx.createAnalyser();
      const analyserR = ctx.createAnalyser();
      analyserL.fftSize = 512;
      analyserR.fftSize = 512;
      const muteGain = ctx.createGain();
      muteGain.gain.value = 0;
      origConnect.call(bus, splitter);
      origConnect.call(splitter, analyserL, 0);
      origConnect.call(splitter, analyserR, 1);
      origConnect.call(bus, muteGain);
      origConnect.call(muteGain, ctx.destination);
      tap = {
        bus,
        analyserL,
        analyserR,
        bufL: new Float32Array(analyserL.fftSize),
        bufR: new Float32Array(analyserR.fftSize),
        muteGain,
        connectedCount: 0,
      };
      ctxTaps.set(ctx, tap);
      return tap;
    } catch {
      return null;
    }
  };

  window.__ghostGetAudioStats = () => {
    let peakL = 0, peakR = 0, sumSqL = 0, sumSqR = 0, samples = 0, activeTaps = 0, connectedSources = 0;
    const seen = window.__ghostAudioContexts || [];
    for (const ctx of seen) {
      const tap = ctxTaps.get(ctx);
      if (!tap) continue;
      activeTaps++;
      connectedSources += tap.connectedCount;
      try {
        tap.analyserL.getFloatTimeDomainData(tap.bufL);
        tap.analyserR.getFloatTimeDomainData(tap.bufR);
        for (let i = 0; i < tap.bufL.length; i++) {
          const vl = tap.bufL[i] || 0;
          const vr = tap.bufR[i] || 0;
          const al = Math.abs(vl);
          const ar = Math.abs(vr);
          if (al > peakL) peakL = al;
          if (ar > peakR) peakR = ar;
          sumSqL += vl * vl;
          sumSqR += vr * vr;
          samples++;
        }
      } catch {}
    }
    const peak = Math.max(peakL, peakR);
    if (peak > maxPeakSeen) maxPeakSeen = peak;
    if (peak >= 0.99) clippedCount++;
    const rmsL = samples ? Math.sqrt(sumSqL / samples) : 0;
    const rmsR = samples ? Math.sqrt(sumSqR / samples) : 0;
    const rms = samples ? Math.sqrt((sumSqL + sumSqR) / (samples * 2)) : 0;
    const rmsDb = rms > 1e-7 ? Math.round(20 * Math.log10(rms) * 100) / 100 : -Infinity;
    const panBalance = (rmsL + rmsR) > 1e-7
      ? Math.round(((rmsR - rmsL) / (rmsL + rmsR)) * 1000) / 1000
      : 0;
    const panDirection = Math.abs(panBalance) < 0.08 ? "center" : panBalance < 0 ? "left" : "right";
    const spatial = spatialNodes.slice(-20).map((n) => {
      const dx = n.x - listenerState.px;
      const dy = n.y - listenerState.py;
      const dz = n.z - listenerState.pz;
      const dist = Math.round(Math.sqrt(dx * dx + dy * dy + dz * dz) * 100) / 100;
      const rx = -(listenerState.fz);
      const rz = listenerState.fx;
      const sideDot = dx * rx + dz * rz;
      const frontDot = dx * listenerState.fx + dz * listenerState.fz;
      return {
        x: Math.round(n.x * 100) / 100,
        y: Math.round(n.y * 100) / 100,
        z: Math.round(n.z * 100) / 100,
        distance: dist,
        horizontal: Math.abs(sideDot) < 0.1 ? "center" : sideDot > 0 ? "right" : "left",
        depth: Math.abs(frontDot) < 0.1 ? "inline" : frontDot > 0 ? "front" : "behind",
      };
    });
    return {
      speakerOutputMuted: true,
      activeTaps,
      connectedSources,
      peak: Math.round(peak * 10000) / 10000,
      maxPeakSeen: Math.round(maxPeakSeen * 10000) / 10000,
      rms: Math.round(rms * 10000) / 10000,
      rmsDb: Number.isFinite(rmsDb) ? rmsDb : null,
      leftRms: Math.round(rmsL * 10000) / 10000,
      rightRms: Math.round(rmsR * 10000) / 10000,
      panBalance,
      panDirection,
      clipped: peak >= 0.99 || clippedCount > 0,
      clippedCount,
      listener: { ...listenerState },
      spatialNodeCount: spatialNodes.length,
      spatialSample: spatial,
    };
  };

  window.__ghostAudioContexts = window.__ghostAudioContexts || [];

  try {
    if (typeof AudioNode !== "undefined" && !AudioNode.prototype.__ghostPatched) {
      AudioNode.prototype.__ghostPatched = true;
      const origConnect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (dest, ...rest) {
        if (dest && this.context && dest === this.context.destination) {
          logAudio("audio-node-to-destination-muted", this.constructor?.name || "AudioNode");
          try {
            if (!window.__ghostAudioContexts.includes(this.context)) {
              window.__ghostAudioContexts.push(this.context);
            }
            const tap = ensureCtxTap(this.context, origConnect);
            if (tap) {
              tap.connectedCount++;
              origConnect.call(this, tap.bus, ...rest);
              return dest;
            }
            const gain = this.context.createGain();
            gain.gain.value = 0;
            origConnect.call(this, gain, ...rest);
            origConnect.call(gain, dest);
            return dest;
          } catch {}
        }
        return origConnect.apply(this, [dest, ...rest]);
      };
    }
  } catch {}

  // Track 3D PannerNode positions & AudioListener pose for silent spatial verification
  try {
    if (typeof PannerNode !== "undefined" && !PannerNode.prototype.__ghostSpatialPatched) {
      PannerNode.prototype.__ghostSpatialPatched = true;
      const origSetPos = PannerNode.prototype.setPosition;
      if (origSetPos) {
        PannerNode.prototype.setPosition = function (x, y, z) {
          let rec = this.__ghostPosRec;
          if (!rec) { rec = { x: 0, y: 0, z: 0 }; this.__ghostPosRec = rec; spatialNodes.push(rec); }
          rec.x = Number(x) || 0; rec.y = Number(y) || 0; rec.z = Number(z) || 0;
          return origSetPos.call(this, x, y, z);
        };
      }
    }
    if (typeof BaseAudioContext !== "undefined" && !BaseAudioContext.prototype.__ghostPannerWrapped) {
      BaseAudioContext.prototype.__ghostPannerWrapped = true;
      const origCreatePanner = BaseAudioContext.prototype.createPanner;
      if (origCreatePanner) {
        BaseAudioContext.prototype.createPanner = function (...args) {
          const panner = origCreatePanner.apply(this, args);
          const rec = { x: 0, y: 0, z: 0 };
          panner.__ghostPosRec = rec;
          spatialNodes.push(rec);
          try {
            ["positionX", "positionY", "positionZ"].forEach((axis, i) => {
              const param = panner[axis];
              const key = i === 0 ? "x" : i === 1 ? "y" : "z";
              if (param && typeof param.setValueAtTime === "function") {
                const origSV = param.setValueAtTime.bind(param);
                param.setValueAtTime = (v, t) => { rec[key] = Number(v) || 0; return origSV(v, t); };
              }
            });
          } catch {}
          return panner;
        };
      }
    }
    if (typeof AudioListener !== "undefined" && !AudioListener.prototype.__ghostListenerPatched) {
      AudioListener.prototype.__ghostListenerPatched = true;
      const origLPos = AudioListener.prototype.setPosition;
      if (origLPos) {
        AudioListener.prototype.setPosition = function (x, y, z) {
          listenerState.px = Number(x) || 0; listenerState.py = Number(y) || 0; listenerState.pz = Number(z) || 0;
          return origLPos.call(this, x, y, z);
        };
      }
      const origLOri = AudioListener.prototype.setOrientation;
      if (origLOri) {
        AudioListener.prototype.setOrientation = function (fx, fy, fz, ux, uy, uz) {
          listenerState.fx = Number(fx) || 0; listenerState.fy = Number(fy) || 0; listenerState.fz = Number(fz) || -1;
          return origLOri.call(this, fx, fy, fz, ux, uy, uz);
        };
      }
    }
  } catch {}

  // Force all HTMLMediaElement playback silent
  try {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (...args) {
      // The browser itself runs with --mute-audio, so the page's own muted/volume state is left alone:
      // a mute button must show what the page really set.
      const what = this.currentSrc || this.src || this.tagName;
      logAudio("media-play-muted", what);
      const p = origPlay.apply(this, args);
      p.catch((err) => logAudio("media-play-failed", (err && err.name) + ": " + what)); // noted here, but still the page's to handle
      return p;
    };
  } catch {}

  // Wrap AudioContext / webkitAudioContext / OfflineAudioContext
  const wrapAudioCtx = (name) => {
    const Orig = window[name];
    if (!Orig) return;
    window[name] = function (...args) {
      logAudio("audio-context-created", name);
      const ctx = new Orig(...args);
      try {
        const origResume = ctx.resume?.bind(ctx);
        if (origResume) {
          ctx.resume = () => {
            logAudio("audio-context-resume-silenced", name);
            return origResume().catch(() => {});
          };
        }
      } catch {}
      return ctx;
    };
    window[name].prototype = Orig.prototype;
  };
  wrapAudioCtx("AudioContext");
  wrapAudioCtx("webkitAudioContext");
  wrapAudioCtx("OfflineAudioContext");

  // Silence speechSynthesis
  try {
    if (window.speechSynthesis && window.speechSynthesis.speak) {
      window.speechSynthesis.speak = function (utterance) {
        logAudio("speech-synthesis-silenced", utterance?.text?.slice(0, 80) || "");
      };
    }
  } catch {}
})();
`;

const POINTER_LOCK_SHIM_SCRIPT = `
(() => {
  let lockedEl = null;
  const origDesc = Object.getOwnPropertyDescriptor(Document.prototype, "pointerLockElement");
  try {
    Object.defineProperty(document, "pointerLockElement", {
      configurable: true,
      get() {
        return lockedEl || (origDesc && origDesc.get ? origDesc.get.call(this) : null);
      },
    });
  } catch {}

  const fireLockChange = () => {
    try { document.dispatchEvent(new Event("pointerlockchange", { bubbles: false })); } catch {}
  };

  window.__ghostPointerLock = (el) => {
    lockedEl = el || document.body;
    fireLockChange();
    return Boolean(lockedEl);
  };
  window.__ghostPointerUnlock = () => {
    lockedEl = null;
    fireLockChange();
  };
  window.__ghostPointerLockStatus = () => ({
    locked: Boolean(lockedEl),
    tag: lockedEl ? lockedEl.tagName : null,
    id: lockedEl ? lockedEl.id : null,
  });

  try {
    if (typeof Element !== "undefined" && !Element.prototype.__ghostPlPatched) {
      Element.prototype.__ghostPlPatched = true;
      const origReq = Element.prototype.requestPointerLock;
      Element.prototype.requestPointerLock = function (...args) {
        lockedEl = this;
        setTimeout(fireLockChange, 0);
        try {
          if (origReq) {
            const p = origReq.apply(this, args);
            if (p && typeof p.catch === "function") p.catch(() => {});
          }
        } catch {}
      };
      const origExit = document.exitPointerLock?.bind(document);
      document.exitPointerLock = () => {
        lockedEl = null;
        setTimeout(fireLockChange, 0);
        try { origExit?.(); } catch {}
      };
    }
  } catch {}

  window.__ghostDispatchMouseDelta = (dx, dy, button = 0, buttons = 0) => {
    const target = lockedEl || document.activeElement || document.body || document.documentElement;
    const init = {
      bubbles: true,
      cancelable: true,
      view: window,
      movementX: dx,
      movementY: dy,
      button,
      buttons,
      clientX: Math.round(window.innerWidth / 2),
      clientY: Math.round(window.innerHeight / 2),
    };
    try {
      const pe = new PointerEvent("pointermove", { ...init, pointerType: "mouse", isPrimary: true });
      Object.defineProperty(pe, "movementX", { value: dx });
      Object.defineProperty(pe, "movementY", { value: dy });
      target.dispatchEvent(pe);
    } catch {}
    const me = new MouseEvent("mousemove", init);
    try {
      Object.defineProperty(me, "movementX", { value: dx });
      Object.defineProperty(me, "movementY", { value: dy });
    } catch {}
    target.dispatchEvent(me);
    return { dispatched: true, dx, dy, targetTag: target?.tagName || null, locked: Boolean(lockedEl) };
  };
})();
`;

// Virtual gamepads (navigator.getGamepads + connect events) and a render gate for exclusive FPS runs.
const INPUT_SHIM_SCRIPT = `
(() => {
  if (window.__ghostGamepad) return;
  const pads = [null, null, null, null];
  const NAMES = { A:0,B:1,X:2,Y:3,LB:4,RB:5,LT:6,RT:7,Back:8,Select:8,Start:9,LS:10,RS:11,Up:12,Down:13,Left:14,Right:15,Home:16 };
  const orig = navigator.getGamepads ? navigator.getGamepads.bind(navigator) : () => [];
  Object.defineProperty(navigator, "getGamepads", { configurable: true, value: () => pads.some(Boolean) ? pads.map((p) => p ? { ...p, buttons: p.buttons.map((b) => ({ ...b })), axes: [...p.axes] } : null) : orig() });
  const fire = (type, pad) => { const e = new Event(type); Object.defineProperty(e, "gamepad", { value: pad }); window.dispatchEvent(e); };
  window.__ghostGamepad = (cmd) => {
    const i = cmd.index || 0;
    if (i < 0 || i > 3) return { ok: false, error: "gamepad index must be 0-3" };
    if (cmd.disconnect) { const p = pads[i]; pads[i] = null; if (p) { p.connected = false; fire("gamepaddisconnected", p); } return { ok: true, connected: false }; }
    if (!pads[i]) {
      pads[i] = { id: cmd.padId || "Ghost Test Pad (STANDARD GAMEPAD)", index: i, connected: true, mapping: "standard", timestamp: performance.now(), axes: [0, 0, 0, 0],
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })),
        vibrationActuator: { type: "dual-rumble", playEffect: async () => "complete", reset: async () => "complete" } };
      fire("gamepadconnected", pads[i]);
    }
    const p = pads[i];
    for (const [k, v] of Object.entries(cmd.buttons || {})) {
      const n = k in NAMES ? NAMES[k] : Number(k);
      if (!(n >= 0 && n < 17)) return { ok: false, error: "unknown gamepad button: " + k };
      const val = Math.max(0, Math.min(1, Number(v) || 0)); p.buttons[n] = { pressed: val > 0.1, touched: val > 0, value: val };
    }
    if (Array.isArray(cmd.axes)) cmd.axes.forEach((v, a) => { if (v != null && a < 4) p.axes[a] = Math.max(-1, Math.min(1, Number(v) || 0)); });
    p.timestamp = performance.now();
    return { ok: true, connected: true, pressed: p.buttons.map((b, n) => b.pressed ? n : -1).filter((n) => n >= 0), axes: [...p.axes] };
  };

  const raf = window.requestAnimationFrame.bind(window), caf = window.cancelAnimationFrame.bind(window);
  let paused = false, nextId = 1e9; const waiting = new Map();
  window.requestAnimationFrame = (cb) => { if (!paused) return raf(cb); const id = nextId++; waiting.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { if (!waiting.delete(id)) caf(id); };
  window.__ghostPauseRender = (on) => { paused = on; if (!on) { const run = [...waiting.values()]; waiting.clear(); run.forEach((cb) => raf(cb)); } return paused; };
})();
`;

const SPECIAL_KEYS = {
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38, text: "" },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, text: "" },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, text: "" },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, text: "" },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", keyCode: 27, text: "" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9, text: "" },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8, text: "" },
  Delete: { key: "Delete", code: "Delete", keyCode: 46, text: "" },
  Insert: { key: "Insert", code: "Insert", keyCode: 45, text: "" },
  Home: { key: "Home", code: "Home", keyCode: 36, text: "" },
  End: { key: "End", code: "End", keyCode: 35, text: "" },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33, text: "" },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34, text: "" },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, text: "" },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, text: "" },
  Ctrl: { key: "Control", code: "ControlLeft", keyCode: 17, text: "" },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, text: "" },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, text: "" },
  ",": { key: ",", code: "Comma", keyCode: 188, text: "," },
  ".": { key: ".", code: "Period", keyCode: 190, text: "." },
  "/": { key: "/", code: "Slash", keyCode: 191, text: "/" },
  ";": { key: ";", code: "Semicolon", keyCode: 186, text: ";" },
  "'": { key: "'", code: "Quote", keyCode: 222, text: "'" },
  "[": { key: "[", code: "BracketLeft", keyCode: 219, text: "[" },
  "]": { key: "]", code: "BracketRight", keyCode: 221, text: "]" },
  "\\": { key: "\\", code: "Backslash", keyCode: 220, text: "\\" },
  "-": { key: "-", code: "Minus", keyCode: 189, text: "-" },
  "=": { key: "=", code: "Equal", keyCode: 187, text: "=" },
  "`": { key: "`", code: "Backquote", keyCode: 192, text: "`" },
};

for (let i = 1; i <= 12; i++) {
  SPECIAL_KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i, text: "" };
}

const MODIFIER_BITS = {
  alt: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  shift: 8,
};

function computeModifierMask(modifiers = []) {
  let mask = 0;
  for (const m of Array.isArray(modifiers) ? modifiers : []) {
    const bit = MODIFIER_BITS[String(m || "").toLowerCase()];
    if (bit) mask |= bit;
  }
  return mask;
}

function resolveKeySpec(rawKey, extraModifiers = []) {
  let s = String(rawKey || "");
  const mods = [...(Array.isArray(extraModifiers) ? extraModifiers : [])];

  // Support chord shorthand like "Control+a" or "Shift+Tab"
  if (s.includes("+") && s.length > 1) {
    const parts = s.split("+");
    s = parts.pop();
    for (const p of parts) {
      if (MODIFIER_BITS[p.toLowerCase()]) mods.push(p);
    }
  }

  const modifiers = computeModifierMask(mods);
  if (SPECIAL_KEYS[s]) return { ...SPECIAL_KEYS[s], modifiers };
  if (s.length === 1) {
    const upper = s.toUpperCase();
    if (upper >= "A" && upper <= "Z") {
      return { key: s, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: modifiers & 2 ? "" : s, modifiers };
    }
    if (s >= "0" && s <= "9") {
      return { key: s, code: `Digit${s}`, keyCode: s.charCodeAt(0), text: modifiers & 2 ? "" : s, modifiers };
    }
    return { key: s, code: s, keyCode: s.charCodeAt(0), text: s, modifiers };
  }
  return { key: s, code: s, keyCode: 0, text: "", modifiers };
}

function interpolateValue(val, vars) {
  if (!vars || vars.size === 0) return val;
  if (typeof val === "string") {
    return val.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, keyPath) => {
      const parts = keyPath.split(".");
      let cur = vars.get(parts[0]);
      if (cur === undefined) return match;
      for (let i = 1; i < parts.length; i++) {
        if (cur == null || typeof cur !== "object") return match;
        cur = cur[parts[i]];
      }
      return cur === undefined ? match : String(cur);
    });
  }
  if (Array.isArray(val)) return val.map((item) => interpolateValue(item, vars));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = interpolateValue(v, vars);
    }
    return out;
  }
  return val;
}

function shouldIgnoreUrl(url, ignorePatterns = []) {
  if (!url || !ignorePatterns.length) return false;
  for (const pat of ignorePatterns) {
    if (!pat) continue;
    try {
      if (pat.startsWith("/") && pat.lastIndexOf("/") > 0) {
        const last = pat.lastIndexOf("/");
        const re = new RegExp(pat.slice(1, last), pat.slice(last + 1));
        if (re.test(url)) return true;
      } else if (url.includes(pat)) {
        return true;
      }
    } catch {
      if (url.includes(pat)) return true;
    }
  }
  return false;
}

export class CdpClient {
  constructor(wsUrl, { defaultTimeoutMs = 30000 } = {}) {
    this.wsUrl = wsUrl;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect(timeoutMs = 15000) {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connection timed out")), timeoutMs);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err.message || "connection failed"}`));
      });
    });

    // Without this, a page or app that crashes mid-run leaves every command waiting for its full timeout.
    this.ws.addEventListener("close", () => {
      this.disconnected = true;
      const waiting = [...this.pending.values()];
      this.pending.clear();
      for (const p of waiting) p.reject(new Error("The page or app closed its debugging connection"));
    });

    this.ws.addEventListener("message", (event) => {
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        } else {
          resolve(msg.result);
        }
      } else if (msg.method) {
        const handlers = this.listeners.get(msg.method);
        if (handlers) {
          for (const h of [...handlers]) h(msg.params, msg.sessionId || null);
        }
      }
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) {
      this.listeners.set(method, []);
    }
    this.listeners.get(method).push(handler);
  }

  off(method, handler) {
    const list = this.listeners.get(method);
    if (!list) return;
    const idx = list.indexOf(handler);
    if (idx !== -1) list.splice(idx, 1);
  }

  send(method, params = {}, timeoutMs = this.defaultTimeoutMs, sessionId = null) {
    if (this.disconnected) return Promise.reject(new Error("The page or app closed its debugging connection"));
    const effectiveTimeout = Math.max(1000, Number(timeoutMs) || this.defaultTimeoutMs);
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${effectiveTimeout}ms: ${method}`));
      }, effectiveTimeout);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

/** Loads an unpacked extension over Chrome's private pipe, the only way current versions still allow. */
function loadExtension(proc, dir) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome did not answer when asked to load the extension")), 15000);
    let buf = "";
    proc.stdio[4].on("data", (d) => {
      buf += d;
      let end;
      while ((end = buf.indexOf("\0")) !== -1) {
        const msg = JSON.parse(buf.slice(0, end));
        buf = buf.slice(end + 1);
        if (msg.id !== 1) continue;
        clearTimeout(timer);
        if (msg.error) reject(new Error(`Chrome refused the extension: ${msg.error.message}`));
        else resolve(msg.result.id);
      }
    });
    proc.stdio[3].on("error", reject);
    proc.stdio[3].write(`${JSON.stringify({ id: 1, method: "Extensions.loadUnpacked", params: { path: path.resolve(dir) } })}\0`);
  });
}

/** Collects errors from the extension's background worker, which belongs to no page. */
async function watchExtension(port, id, errors) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const cdp = new CdpClient(webSocketDebuggerUrl, { defaultTimeoutMs: 10000 });
  await cdp.connect(8000);
  const mine = new Set();
  const add = (sessionId, text) => { if (mine.has(sessionId)) errors.push({ text: scrubSensitiveText(text), source: "extension background worker", url: `chrome-extension://${id}/`, line: null, column: null }); };
  cdp.on("Runtime.exceptionThrown", (p, s) => add(s, p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  cdp.on("Runtime.consoleAPICalled", (p, s) => { if (p.type === "error") add(s, (p.args || []).map(formatRemoteObject).join(" ")); });
  cdp.on("Target.attachedToTarget", async ({ sessionId, targetInfo }) => {
    if (targetInfo.url.startsWith(`chrome-extension://${id}/`) && targetInfo.type === "service_worker") {
      mine.add(sessionId);
      await cdp.send("Runtime.enable", {}, 5000, sessionId).catch(() => {}); // also replays errors that already happened
    }
    await cdp.send("Runtime.runIfWaitingForDebugger", {}, 5000, sessionId).catch(() => {});
  });
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "service_worker" }] });
  return cdp;
}

export async function waitForDevToolsPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = await res.json();
        const page = list.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
        if (page) return page.webSocketDebuggerUrl;
      }
    } catch {
      // still booting
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for headless browser CDP endpoint on port ${port}`);
}

function readPortFromDevToolsActivePort(userDataDir) {
  const filePath = path.join(userDataDir, "DevToolsActivePort");
  if (!fs.existsSync(filePath)) return null;
  const lines = fs.readFileSync(filePath, "utf8").trim().split(/\r?\n/);
  const port = Number(lines[0]);
  return Number.isFinite(port) && port > 0 ? port : null;
}

async function waitForActivePortFile(userDataDir, proc, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Headless browser exited early with code ${proc.exitCode}`);
    }
    const port = readPortFromDevToolsActivePort(userDataDir);
    if (port) return port;
    await sleep(100);
  }
  throw new Error("Timed out waiting for headless browser DevToolsActivePort file");
}

function formatRemoteObject(obj) {
  if (!obj) return "";
  if ("value" in obj) {
    return typeof obj.value === "string" ? obj.value : JSON.stringify(obj.value);
  }
  if (obj.description) return obj.description;
  return obj.type || "";
}

function buildGpuArgs(gpuMode = "auto") {
  const mode = String(gpuMode || "auto").toLowerCase();
  const base = ["--disable-gpu-sandbox", "--enable-webgl", "--ignore-gpu-blocklist"];
  if (mode === "swiftshader" || mode === "software") {
    return [...base, "--use-gl=angle", "--use-angle=swiftshader-webgl", "--enable-unsafe-swiftshader"];
  }
  if (mode === "igpu" || mode === "low-power" || mode === "integrated") {
    if (process.platform === "win32") {
      return [...base, "--use-gl=angle", "--use-angle=d3d11", "--force_low_power_gpu", "--enable-gpu-rasterization"];
    }
    return [...base, "--force_low_power_gpu", "--enable-gpu-rasterization"];
  }
  // auto | hardware | dgpu | high-performance | nvidia -> force discrete GPU (e.g. RTX 3050 Ti) on hybrid laptops
  if (process.platform === "win32") {
    return [...base, "--use-gl=angle", "--use-angle=d3d11", "--force_high_performance_gpu", "--enable-gpu-rasterization"];
  }
  return [...base, "--force_high_performance_gpu", "--enable-gpu-rasterization"];
}

function createWsSocketEntry(url) {
  const now = Date.now();
  return {
    url: scrubSensitiveText(url || ""),
    createdAt: now,
    closedAt: null,
    resetCount: 0,
    lifetime: createWsCounters(now),
    window: createWsCounters(now),
  };
}

function createWsCounters(startedAt = Date.now()) {
  return {
    windowStartAt: startedAt,
    framesSent: 0,
    framesReceived: 0,
    bytesSent: 0,
    bytesReceived: 0,
    lastSentAt: null,
    lastReceivedAt: null,
    sentGapsMs: [],
    receivedGapsMs: [],
    messageTypes: {},
    recentSent: [],
    recentReceived: [],
  };
}

function decodeWsPayloadMeta(opcode, payloadData, maxPreviewChars = 500) {
  if (typeof payloadData !== "string") return { size: 0, preview: "", type: null };
  // Opcode 2 = binary frame (base64-encoded by CDP)
  if (opcode === 2) {
    const size = Buffer.byteLength(payloadData, "base64");
    return { size, preview: `<binary ${size}B>`, type: "binary" };
  }
  const size = Buffer.byteLength(payloadData, "utf8");
  let msgType = null;
  if (payloadData.length < 16384 && payloadData[0] === "{") {
    try {
      const parsed = JSON.parse(payloadData);
      if (parsed && typeof parsed.type === "string") msgType = parsed.type;
    } catch {
      // ignore non-JSON
    }
  }
  return {
    size,
    preview: scrubSensitiveText(payloadData.slice(0, maxPreviewChars)),
    type: msgType,
  };
}

function recordWsCounters(bucket, dir, meta, now, sampleLimit = 20) {
  if (dir === "sent") {
    if (bucket.lastSentAt !== null) {
      bucket.sentGapsMs.push({ from: bucket.lastSentAt, to: now });
      if (bucket.sentGapsMs.length > 500) bucket.sentGapsMs.shift();
    }
    bucket.lastSentAt = now;
    bucket.framesSent++;
    bucket.bytesSent += meta.size;
    bucket.recentSent.push({ size: meta.size, t: now, preview: meta.preview, ...(meta.type ? { type: meta.type } : {}) });
    if (bucket.recentSent.length > sampleLimit) bucket.recentSent.shift();
  } else {
    if (bucket.lastReceivedAt !== null) {
      bucket.receivedGapsMs.push({ from: bucket.lastReceivedAt, to: now });
      if (bucket.receivedGapsMs.length > 500) bucket.receivedGapsMs.shift();
    }
    bucket.lastReceivedAt = now;
    bucket.framesReceived++;
    bucket.bytesReceived += meta.size;
    bucket.recentReceived.push({ size: meta.size, t: now, preview: meta.preview, ...(meta.type ? { type: meta.type } : {}) });
    if (bucket.recentReceived.length > sampleLimit) bucket.recentReceived.shift();
  }
  if (meta.type) {
    const key = `${dir}:${meta.type}`;
    bucket.messageTypes[key] = (bucket.messageTypes[key] || 0) + 1;
  }
}

/** Gap lengths minus any time ghost-test itself held the client at a sync barrier. */
function calcGapStats(spans, harnessWaits = []) {
  if (!spans.length) return { avgGapMs: 0, p95GapMs: 0, maxGapMs: 0, rawMaxGapMs: 0 };
  const rawMaxGapMs = Math.max(...spans.map((g) => g.to - g.from));
  const gaps = spans.map((g) => {
    let held = 0;
    for (const w of harnessWaits) held += Math.max(0, Math.min(g.to, w.to ?? Date.now()) - Math.max(g.from, w.from));
    return Math.max(0, g.to - g.from - held);
  });
  const sorted = [...gaps].sort((a, b) => a - b);
  const sum = gaps.reduce((a, b) => a + b, 0);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const round2 = (n) => Math.round(n * 100) / 100;
  return {
    avgGapMs: round2(sum / gaps.length),
    p95GapMs: round2(sorted[p95Idx]),
    maxGapMs: round2(sorted[sorted.length - 1]),
    rawMaxGapMs: round2(rawMaxGapMs),
  };
}

function summarizeWebSockets(
  wsTracker,
  { urlIncludes = "", includeSamples = true, direction = "both", useWindow = false } = {}
) {
  const filter = String(urlIncludes || "");
  const all = [...wsTracker.sockets.values()].filter((s) => !filter || s.url.includes(filter));
  const round2 = (n) => Math.round(n * 100) / 100;
  const now = Date.now();

  const connections = all.map((s) => {
    const bucket = useWindow ? s.window : s.lifetime;
    const endTime = s.closedAt ?? now;
    const durationMs = Math.max(1, endTime - bucket.windowStartAt);
    const activeSec = durationMs / 1000;
    const recvGaps = calcGapStats(bucket.receivedGapsMs, wsTracker.harnessWaits);
    const sentGaps = calcGapStats(bucket.sentGapsMs, wsTracker.harnessWaits);

    const conn = {
      url: s.url,
      open: !s.closedAt,
      window: useWindow && s.resetCount > 0 ? "since-reset" : "lifetime",
      resetCount: s.resetCount,
      framesSent: bucket.framesSent,
      framesReceived: bucket.framesReceived,
      bytesSent: bucket.bytesSent,
      bytesReceived: bucket.bytesReceived,
      sentHz: round2(bucket.framesSent / activeSec),
      receivedHz: round2(bucket.framesReceived / activeSec),
      avgSentGapMs: sentGaps.avgGapMs,
      maxSentGapMs: sentGaps.maxGapMs,
      avgReceivedGapMs: recvGaps.avgGapMs,
      p95ReceivedGapMs: recvGaps.p95GapMs,
      maxReceivedGapMs: recvGaps.maxGapMs,
      rawMaxGapMs: Math.max(recvGaps.rawMaxGapMs, sentGaps.rawMaxGapMs),
      durationMs: Math.round(durationMs),
      messageTypes: { ...bucket.messageTypes },
    };

    if (includeSamples) {
      if (direction === "sent") conn.recentSent = bucket.recentSent.map((x) => ({ ...x }));
      else if (direction === "received") conn.recentReceived = bucket.recentReceived.map((x) => ({ ...x }));
      else {
        conn.recentSent = bucket.recentSent.map((x) => ({ ...x }));
        conn.recentReceived = bucket.recentReceived.map((x) => ({ ...x }));
      }
    }
    return conn;
  });

  return {
    window: useWindow && all.some((s) => s.resetCount > 0) ? "since-reset" : "lifetime",
    socketCount: connections.length,
    totalFramesSent: connections.reduce((a, c) => a + c.framesSent, 0),
    totalFramesReceived: connections.reduce((a, c) => a + c.framesReceived, 0),
    totalBytesSent: connections.reduce((a, c) => a + c.bytesSent, 0),
    totalBytesReceived: connections.reduce((a, c) => a + c.bytesReceived, 0),
    maxGapMs: connections.length ? Math.max(...connections.map((c) => Math.max(c.maxReceivedGapMs, c.maxSentGapMs))) : 0,
    rawMaxGapMs: connections.length ? Math.max(...connections.map((c) => c.rawMaxGapMs)) : 0,
    connections,
  };
}

function summarizeCdpTraceEvents(events = []) {
  let jsExecuteMs = 0;
  let gcMs = 0;
  let layoutMs = 0;
  let paintMs = 0;
  for (const ev of events) {
    if (!ev || ev.ph !== "X" || typeof ev.dur !== "number") continue;
    const ms = ev.dur / 1000;
    const name = String(ev.name || "");
    if (name === "EvaluateScript" || name === "FunctionCall" || name === "v8.execute" || name === "RunMicrotasks") {
      jsExecuteMs += ms;
    } else if (name === "MajorGC" || name === "MinorGC" || name.startsWith("V8.GC")) {
      gcMs += ms;
    } else if (name === "Layout" || name === "UpdateLayoutTree" || name === "RecalculateStyles") {
      layoutMs += ms;
    } else if (name === "Paint" || name === "CompositeLayers" || name === "RasterTask") {
      paintMs += ms;
    }
  }
  const r2 = (n) => Math.round(n * 100) / 100;
  return {
    eventCount: events.length,
    jsExecuteMs: r2(jsExecuteMs),
    gcMs: r2(gcMs),
    layoutMs: r2(layoutMs),
    paintMs: r2(paintMs),
  };
}

function buildFpsMeasureExpression(durationMs = 1500) {
  const safeDuration = Math.max(100, Math.min(120000, Number(durationMs) || 1500));
  return `(async () => {
    const durationMs = ${safeDuration};
    const deltas = [];
    let droppedOver5s = 0;
    const longTasks = [];
    let observer = null;
    try {
      if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longTasks.push({
              startTime: Math.round(entry.startTime),
              durationMs: Math.round(entry.duration * 100) / 100,
              name: entry.name || "self",
            });
          }
        });
        observer.observe({ type: "longtask", buffered: false });
      }
    } catch {}

    // Zero-overhead MessageChannel probe to detect sub-50ms main-thread JS stalls
    const mcLags = [];
    let mcPending = false;
    let mcSentAt = 0;
    let mc = null;
    try {
      if (typeof MessageChannel !== "undefined") {
        mc = new MessageChannel();
        mc.port1.onmessage = () => {
          const lag = performance.now() - mcSentAt;
          if (lag >= 0 && lag < 5000) mcLags.push(lag);
          mcPending = false;
        };
      }
    } catch {}

    let last = performance.now();
    const start = last;
    await new Promise((resolve) => {
      const tick = (now) => {
        const dt = now - last;
        last = now;
        if (dt >= 5000) {
          droppedOver5s++;
        } else if (dt > 0) {
          deltas.push(dt);
        }
        if (mc && !mcPending) {
          mcPending = true;
          mcSentAt = performance.now();
          mc.port2.postMessage(0);
        }
        if (now - start >= durationMs) {
          resolve();
        } else {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
    });
    try { observer?.disconnect(); } catch {}
    try { mc?.port1.close(); mc?.port2.close(); } catch {}

    const elapsedMs = Math.round(performance.now() - start);
    if (!deltas.length) {
      return {
        frames: 0,
        durationMs: elapsedMs,
        droppedOver5s,
        avgFps: 0,
        minFps: 0,
        maxFps: 0,
        low1PctFps: 0,
        avgFrameMs: 0,
        minFrameMs: 0,
        p50FrameMs: 0,
        p95FrameMs: 0,
        p99FrameMs: 0,
        maxFrameMs: 0,
        droppedFrames: 0,
        longFrames: 0,
        histogram: { under17ms: 0, from17to33ms: 0, from33to50ms: 0, from50to100ms: 0, over100ms: 0 },
        attribution: {
          likelyCause: "no-frames",
          longTaskCount: longTasks.length,
          totalLongTaskMs: 0,
          maxLongTaskMs: 0,
          topLongTasks: [],
          note: "Heuristic based on PerformanceObserver longtask entries (>=50ms only).",
        },
      };
    }

    const round2 = (n) => Math.round(n * 100) / 100;
    const sorted = [...deltas].sort((a, b) => a - b);
    const pct = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * p)))];
    const sum = deltas.reduce((a, b) => a + b, 0);
    const avgFrameMs = sum / deltas.length;
    const minFrameMs = sorted[0];
    const p05FrameMs = pct(0.05);
    const p50FrameMs = pct(0.5);
    const p95FrameMs = pct(0.95);
    const p99FrameMs = pct(0.99);
    const maxFrameMs = sorted[sorted.length - 1];

    const histogram = {
      under17ms: deltas.filter((d) => d <= 17).length,
      from17to33ms: deltas.filter((d) => d > 17 && d <= 33.4).length,
      from33to50ms: deltas.filter((d) => d > 33.4 && d <= 50).length,
      from50to100ms: deltas.filter((d) => d > 50 && d <= 100).length,
      over100ms: deltas.filter((d) => d > 100).length,
    };

    const droppedFrames = deltas.filter((d) => d > 33.4).length;
    const longFrames = deltas.filter((d) => d > 50).length;

    const totalLongTaskMs = round2(longTasks.reduce((a, t) => a + t.durationMs, 0));
    const maxLongTaskMs = longTasks.length ? Math.max(...longTasks.map((t) => t.durationMs)) : 0;
    const mcSorted = [...mcLags].sort((a, b) => a - b);
    const maxMainThreadLagMs = mcSorted.length ? round2(mcSorted[mcSorted.length - 1]) : 0;
    const p95MainThreadLagMs = mcSorted.length
      ? round2(mcSorted[Math.min(mcSorted.length - 1, Math.floor(mcSorted.length * 0.95))])
      : 0;
    const sub50JsStalls = mcLags.filter((l) => l >= 12 && l < 50).length;

    let likelyCause = "smooth";
    if (droppedFrames > 0 || maxFrameMs > 33.4) {
      if (maxLongTaskMs >= maxFrameMs * 0.5 && longTasks.length > 0) {
        likelyCause = "main-thread-js";
      } else if (longTasks.length > 0) {
        likelyCause = "mixed-js-and-gpu";
      } else if (maxMainThreadLagMs >= 16) {
        likelyCause = "main-thread-js-under-50ms";
      } else {
        likelyCause = "gpu-or-compositor";
      }
    }
    const topLongTasks = [...longTasks].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);

    return {
      frames: deltas.length,
      durationMs: elapsedMs,
      droppedOver5s,
      avgFps: round2(1000 / avgFrameMs),
      minFps: round2(1000 / maxFrameMs),
      // Use p05FrameMs instead of single-frame minFrameMs to avoid rAF bounce outliers
      maxFps: round2(1000 / p05FrameMs),
      low1PctFps: round2(1000 / p99FrameMs),
      avgFrameMs: round2(avgFrameMs),
      minFrameMs: round2(minFrameMs),
      p50FrameMs: round2(p50FrameMs),
      p95FrameMs: round2(p95FrameMs),
      p99FrameMs: round2(p99FrameMs),
      maxFrameMs: round2(maxFrameMs),
      droppedFrames,
      longFrames,
      histogram,
      attribution: {
        source: "messagechannel+longtask",
        likelyCause,
        longTaskCount: longTasks.length,
        totalLongTaskMs,
        maxLongTaskMs: round2(maxLongTaskMs),
        maxMainThreadLagMs,
        p95MainThreadLagMs,
        sub50JsStalls,
        topLongTasks,
        note: "MessageChannel probe detects sub-50ms main-thread JS stalls. Pass trace:true on measureFps for exact sub-ms CDP Tracing breakdowns (JS/GC/Layout/Paint).",
      },
    };
  })()`;
}

async function pollUntil(cdp, { expression, timeoutMs = 30000, pollMs = 150, evalSliceMs = 8000 }) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let lastError = null;
  let lastValue = undefined;
  let attempts = 0;

  while (Date.now() < deadline) {
    attempts++;
    const remaining = Math.max(500, deadline - Date.now());
    const sliceTimeout = Math.min(remaining, Math.max(evalSliceMs, 2000));
    try {
      const res = await cdp.send(
        "Runtime.evaluate",
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
        },
        sliceTimeout
      );
      if (res.exceptionDetails) {
        lastError = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error";
      } else {
        lastValue = res.result?.value;
        if (lastValue && (lastValue === true || lastValue.ok === true || (typeof lastValue === "object" && lastValue.matched === true))) {
          return { ok: true, value: lastValue, elapsedMs: Date.now() - start, attempts };
        }
        if ((typeof lastValue === "string" || typeof lastValue === "number") && lastValue) {
          return { ok: true, value: lastValue, elapsedMs: Date.now() - start, attempts };
        }
        lastError = null;
      }
    } catch (err) {
      lastError = err.message || String(err);
    }

    const left = deadline - Date.now();
    if (left > 0) {
      await sleep(Math.min(pollMs, left));
    }
  }

  return {
    ok: false,
    elapsedMs: Date.now() - start,
    attempts,
    lastValue,
    error: lastError || `Condition not met within ${timeoutMs}ms`,
  };
}

function buildWaitSelectorExpression({ selector, visible = false, hidden = false, text = null }) {
  const selJson = JSON.stringify(String(selector || ""));
  const textJson = text != null ? JSON.stringify(String(text)) : "null";
  return `(() => {
    const el = document.querySelector(${selJson});
    if (${hidden ? "true" : "false"}) {
      if (!el) return { matched: true, reason: "absent" };
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const isHidden = st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0 || (r.width === 0 && r.height === 0);
      return { matched: isHidden, reason: isHidden ? "hidden" : "still-visible" };
    }
    if (!el) return { matched: false, reason: "not-found" };
    if (${visible ? "true" : "false"}) {
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const isVisible = st.display !== "none" && st.visibility !== "hidden" && Number(st.opacity) > 0 && r.width > 0 && r.height > 0;
      if (!isVisible) return { matched: false, reason: "not-visible" };
    }
    if (${textJson} !== null) {
      const content = (el.innerText || el.textContent || "").trim();
      if (!content.includes(${textJson})) return { matched: false, reason: "text-mismatch", actual: content.slice(0, 120) };
    }
    return { matched: true, tag: el.tagName, text: (el.innerText || el.textContent || "").trim().slice(0, 120) };
  })()`;
}

async function verifyExpectations(cdp, action, defaultTimeoutMs, vars) {
  const hasExpect =
    action.expectSelector ||
    action.expectHidden ||
    action.expectText != null ||
    action.expectValue != null ||
    action.expectExpression;
  if (!hasExpect) return { checked: false, ok: true };

  const timeoutMs = Number(action.expectTimeoutMs ?? Math.min(defaultTimeoutMs, 8000));
  const pollMs = Number(action.pollMs ?? 120);

  if (action.expectSelector) {
    const r = await pollUntil(cdp, {
      expression: buildWaitSelectorExpression({
        selector: action.expectSelector,
        visible: action.expectVisible !== false,
        text: action.expectText != null ? interpolateValue(action.expectText, vars) : null,
      }),
      timeoutMs,
      pollMs,
    });
    return { checked: true, kind: "expectSelector", target: action.expectSelector, ...r };
  }

  if (action.expectHidden) {
    const r = await pollUntil(cdp, {
      expression: buildWaitSelectorExpression({ selector: action.expectHidden, hidden: true }),
      timeoutMs,
      pollMs,
    });
    return { checked: true, kind: "expectHidden", target: action.expectHidden, ...r };
  }

  if (action.expectText != null) {
    const expected = String(interpolateValue(action.expectText, vars));
    const textJson = JSON.stringify(expected);
    const selJson = JSON.stringify(action.expectTextSelector || "body");
    const r = await pollUntil(cdp, {
      expression: `(() => {
        const el = document.querySelector(${selJson});
        const txt = (el?.innerText || el?.textContent || "");
        return txt.includes(${textJson}) ? { matched: true } : { matched: false };
      })()`,
      timeoutMs,
      pollMs,
    });
    return { checked: true, kind: "expectText", target: expected, selector: action.expectTextSelector || "body", ...r };
  }

  if (action.expectValue != null && action.selector) {
    const expected = String(interpolateValue(action.expectValue, vars));
    const selJson = JSON.stringify(action.selector);
    const valJson = JSON.stringify(expected);
    const r = await pollUntil(cdp, {
      expression: `(() => {
        const el = document.querySelector(${selJson});
        if (!el) return { matched: false };
        return String(el.value ?? "") === ${valJson} ? { matched: true, value: el.value } : { matched: false, actual: el.value };
      })()`,
      timeoutMs,
      pollMs,
    });
    return { checked: true, kind: "expectValue", target: expected, ...r };
  }

  if (action.expectExpression) {
    const r = await pollUntil(cdp, {
      expression: `Boolean(${interpolateValue(action.expectExpression, vars)})`,
      timeoutMs,
      pollMs,
    });
    return { checked: true, kind: "expectExpression", target: action.expectExpression, ...r };
  }

  return { checked: false, ok: true };
}

async function dispatchKey(cdp, eventType, spec, timeoutMs, { autoRepeat = false } = {}) {
  const payload = {
    type: eventType,
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
  };
  if (spec.modifiers) {
    payload.modifiers = spec.modifiers;
  }
  if (eventType === "keyDown") {
    if (spec.text) payload.text = spec.text;
    if (autoRepeat) payload.autoRepeat = true;
  }
  await cdp.send("Input.dispatchKeyEvent", payload, timeoutMs);
}

async function getElementCenter(cdp, selector, timeoutMs) {
  const selJson = JSON.stringify(selector);
  const res = await cdp.send("Runtime.evaluate", {
    expression: `(() => {
      const el = document.querySelector(${selJson});
      if (!el) return { found: false };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { found: true, x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    })()`,
    returnByValue: true,
  }, timeoutMs);
  return res.result?.value || { found: false };
}

/** Like getElementCenter, but never scrolls: used for a drop target while the drag source must stay put. */
async function getElementRect(cdp, selector, timeoutMs) {
  const res = await cdp.send("Runtime.evaluate", {
    expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return { found: false }; const r = el.getBoundingClientRect(); return { found: true, x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
    returnByValue: true,
  }, timeoutMs);
  return res.result?.value || { found: false };
}

/**
 * Returns a client whose Runtime calls run inside the iframe whose URL or name contains `match`, and
 * whose mouse and touch coordinates are shifted by the iframe's position. Works across origins.
 */
async function frameClient(cdp, match, timeoutMs) {
  const wanted = String(match);
  const deadline = Date.now() + Math.min(timeoutMs, 10000);
  for (;;) {
    let frameId = null;
    let sessionId = null;
    let contextId = null;
    for (const [sid, t] of cdp.childTargets || []) {
      if (t.type === "iframe" && t.url.includes(wanted)) { frameId = t.targetId; sessionId = sid; }
    }
    if (!frameId) {
      const { frameTree } = await cdp.send("Page.getFrameTree", {}, timeoutMs);
      const visit = (n) => {
        for (const c of n.childFrames || []) {
          if (c.frame.url.includes(wanted) || c.frame.name === wanted) frameId ||= c.frame.id;
          visit(c);
        }
      };
      visit(frameTree);
      contextId = frameId ? cdp.frameContexts?.get(frameId) : null;
    }
    if (frameId && (sessionId || contextId)) {
      const offset = async () => {
        const owner = await cdp.send("DOM.getFrameOwner", { frameId }, timeoutMs);
        const box = await cdp.send("DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, timeoutMs);
        return { x: box.model.content[0], y: box.model.content[1] };
      };
      return {
        on: cdp.on.bind(cdp),
        off: cdp.off.bind(cdp),
        async send(method, params = {}, t = timeoutMs) {
          if (method.startsWith("Input.")) {
            const p = { ...params };
            if (p.x != null || p.touchPoints) {
              const o = await offset();
              if (p.x != null) { p.x += o.x; p.y += o.y; }
              if (p.touchPoints) p.touchPoints = p.touchPoints.map((q) => ({ ...q, x: q.x + o.x, y: q.y + o.y }));
            }
            return cdp.send(method, p, t);
          }
          if (method.startsWith("Runtime.")) return cdp.send(method, contextId ? { ...params, contextId } : params, t, sessionId);
          return cdp.send(method, params, t);
        },
      };
    }
    if (Date.now() > deadline) return null;
    await sleep(150);
  }
}

export async function runAction(cdp, action, artifactsDir, defaultTimeoutMs, ctx = {}) {
  if (action.frame) {
    const type = action.type || action.action;
    const inner = await frameClient(cdp, action.frame, Number(action.timeoutMs ?? defaultTimeoutMs));
    if (!inner) return { action: type, ok: false, frame: action.frame, error: `No iframe whose URL or name matches '${action.frame}'` };
    const { frame, ...rest } = action;
    return { frame, ...(await runActionIn(inner, rest, artifactsDir, defaultTimeoutMs, ctx)) };
  }
  return runActionIn(cdp, action, artifactsDir, defaultTimeoutMs, ctx);
}

async function runActionIn(cdp, action, artifactsDir, defaultTimeoutMs, ctx = {}) {
  const { heldKeys = new Map(), fpsSamples = [], wsTracker = null, sync = null, vars = new Map() } = ctx;
  const type = action.type || action.action;
  const actionTimeout = Number(action.timeoutMs ?? defaultTimeoutMs);

  const session = await sessionAction(cdp, action, actionTimeout, ctx);
  if (session) return session;

  if (type === "wait") {
    const ms = Number(action.ms || 500);
    await sleep(ms);
    return { action: "wait", ok: true, ms };
  }

  if (type === "waitForSelector" || (type === "waitFor" && action.selector && !action.expression && !action.fn)) {
    const res = await pollUntil(cdp, {
      expression: buildWaitSelectorExpression({
        selector: action.selector,
        visible: Boolean(action.visible),
        hidden: Boolean(action.hidden),
        text: action.text != null ? interpolateValue(action.text, vars) : null,
      }),
      timeoutMs: actionTimeout,
      pollMs: Number(action.pollMs ?? 150),
    });
    return { action: "waitForSelector", selector: action.selector, ...res };
  }

  if (type === "waitForText") {
    const expectedText = String(interpolateValue(action.text ?? "", vars));
    const textJson = JSON.stringify(expectedText);
    const selJson = JSON.stringify(action.selector || "body");
    const exact = Boolean(action.exact);
    const res = await pollUntil(cdp, {
      expression: `(() => {
        const el = document.querySelector(${selJson});
        if (!el) return { matched: false, reason: "element-not-found" };
        const txt = (el.innerText || el.textContent || "").trim();
        const ok = ${exact ? "txt === " + textJson : "txt.includes(" + textJson + ")"};
        return ok ? { matched: true, text: txt.slice(0, 120) } : { matched: false, actual: txt.slice(0, 120) };
      })()`,
      timeoutMs: actionTimeout,
      pollMs: Number(action.pollMs ?? 150),
    });
    return { action: "waitForText", text: expectedText, selector: action.selector || "body", ...res };
  }

  if (type === "waitForFunction" || (type === "waitFor" && (action.expression || action.fn))) {
    const raw = String(interpolateValue(action.expression || action.fn || "true", vars));
    const expr = raw.trim().startsWith("() =>") || raw.trim().startsWith("function") ? `(${raw})()` : raw;
    const res = await pollUntil(cdp, {
      expression: expr,
      timeoutMs: actionTimeout,
      pollMs: Number(action.pollMs ?? 150),
      evalSliceMs: Math.min(actionTimeout, 8000),
    });
    return { action: "waitForFunction", expression: raw.slice(0, 160), ...res };
  }

  if (type === "resize") {
    const width = Number(action.width || 1280);
    const height = Number(action.height || 720);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: Number(action.deviceScaleFactor || 1),
      mobile: Boolean(action.mobile),
    }, actionTimeout);
    return { action: "resize", ok: true, width, height };
  }

  if (type === "eval") {
    const expr = String(interpolateValue(action.expression || action.js || "null", vars));
    const res = await cdp.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    }, actionTimeout);
    if (res.exceptionDetails) {
      return {
        action: "eval",
        ok: false,
        error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error",
      };
    }
    if (action.saveAs) {
      vars.set(String(action.saveAs), res.result?.value);
    }
    return { action: "eval", ok: true, value: res.result?.value };
  }

  if (type === "click") {
    const selector = JSON.stringify(action.selector);
    const force = Boolean(action.force);
    const button = action.button || "left";
    const dblClick = Boolean(action.dblClick);
    const modMask = computeModifierMask(action.modifiers);

    const res = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const el = document.querySelector(${selector});
        if (!el) return { found: false, reason: "not-found" };
        if (!${force ? "true" : "false"}) {
          if (el.disabled) return { found: true, blocked: true, reason: "element-disabled" };
          const st = getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
            return { found: true, blocked: true, reason: "element-hidden" };
          }
          if (st.pointerEvents === "none") {
            return { found: true, blocked: true, reason: "pointer-events-none" };
          }
        }
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = el.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        if (!${force ? "true" : "false"}) {
          if (rect.width === 0 || rect.height === 0) {
            return { found: true, blocked: true, reason: "zero-size-rect" };
          }
          const topEl = document.elementFromPoint(cx, cy);
          if (topEl && topEl !== el && !el.contains(topEl)) {
            return {
              found: true,
              blocked: true,
              reason: "covered-by-overlay",
              coveredBy: topEl.tagName + (topEl.id ? "#" + topEl.id : "") + (topEl.className && typeof topEl.className === "string" ? "." + topEl.className.trim().split(/\\s+/)[0] : "")
            };
          }
        }
        return {
          found: true,
          blocked: false,
          tag: el.tagName,
          text: (el.innerText || el.value || '').trim().slice(0, 80),
          rect: { x: Math.round(cx), y: Math.round(cy), w: Math.round(rect.width), h: Math.round(rect.height) }
        };
      })()`,
      returnByValue: true,
    }, actionTimeout);

    const val = res.result?.value;
    if (!val?.found) {
      return { action: "click", ok: false, selector: action.selector, error: "Element not found" };
    }
    if (val.blocked) {
      const detail = val.coveredBy ? ` (${val.coveredBy})` : "";
      return { action: "click", ok: false, selector: action.selector, error: `Click blocked: ${val.reason}${detail}` };
    }

    const { x, y } = val.rect;
    const clickCount = dblClick ? 2 : 1;
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers: modMask }, actionTimeout);
    for (let i = 1; i <= clickCount; i++) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: i, modifiers: modMask }, actionTimeout);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: i, modifiers: modMask }, actionTimeout);
    }

    await sleep(Number(action.waitAfterMs ?? 150));
    const expectResult = await verifyExpectations(cdp, action, actionTimeout, vars);
    return {
      action: "click",
      ok: expectResult.ok,
      selector: action.selector,
      button,
      target: val,
      ...(expectResult.checked ? { expectation: expectResult } : {}),
      ...(expectResult.ok ? {} : { error: `Post-click check failed: ${expectResult.error}` }),
    };
  }

  if (type === "hover") {
    const pos = await getElementCenter(cdp, action.selector, actionTimeout);
    if (!pos.found) return { action: "hover", ok: false, selector: action.selector, error: "Element not found" };
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y }, actionTimeout);
    await sleep(Number(action.waitAfterMs ?? 100));
    return { action: "hover", ok: true, selector: action.selector, x: Math.round(pos.x), y: Math.round(pos.y) };
  }

  if (type === "mouseMove") {
    const x = Number(action.x ?? 0);
    const y = Number(action.y ?? 0);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, actionTimeout);
    return { action: "mouseMove", ok: true, x, y };
  }

  if (type === "drag") {
    const from = action.fromSelector ? await getElementCenter(cdp, action.fromSelector, actionTimeout) : { found: true, x: Number(action.fromX), y: Number(action.fromY) };
    if (!from.found) return { action: "drag", ok: false, error: `Source not found: ${action.fromSelector}` };
    const to = action.toSelector ? await getElementRect(cdp, action.toSelector, actionTimeout) : { found: true, x: Number(action.toX), y: Number(action.toY) };
    if (!to.found) return { action: "drag", ok: false, error: `Target not found: ${action.toSelector}` };
    const steps = Math.max(2, Number(action.steps ?? 10));
    let dragData = null;
    const onDrag = (p) => { dragData = p.data; };
    // draggable="true" elements hand over to an operating system drag, which would hang (or use the real
    // mouse). Intercepting it lets the page see a complete dragstart / dragover / drop / dragend sequence.
    cdp.on("Input.dragIntercepted", onDrag);
    await cdp.send("Input.setInterceptDrags", { enabled: true }, actionTimeout).catch(() => {});
    try {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y }, actionTimeout);
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", clickCount: 1 }, actionTimeout);
      let entered = false;
      for (let i = 1; i <= steps; i++) {
        const x = from.x + ((to.x - from.x) * i) / steps;
        const y = from.y + ((to.y - from.y) * i) / steps;
        if (dragData) {
          await cdp.send("Input.dispatchDragEvent", { type: entered ? "dragOver" : "dragEnter", x, y, data: dragData }, actionTimeout);
          entered = true;
        } else {
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 }, actionTimeout);
        }
        await sleep(16);
      }
      if (dragData) {
        if (!entered) await cdp.send("Input.dispatchDragEvent", { type: "dragEnter", x: to.x, y: to.y, data: dragData }, actionTimeout);
        await cdp.send("Input.dispatchDragEvent", { type: "dragOver", x: to.x, y: to.y, data: dragData }, actionTimeout);
        await cdp.send("Input.dispatchDragEvent", { type: "drop", x: to.x, y: to.y, data: dragData }, actionTimeout);
      }
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", clickCount: 1 }, actionTimeout);
    } finally {
      cdp.off("Input.dragIntercepted", onDrag);
      await cdp.send("Input.setInterceptDrags", { enabled: false }, 3000).catch(() => {});
    }
    await sleep(Number(action.waitAfterMs ?? 100));
    const expectResult = await verifyExpectations(cdp, action, actionTimeout, vars);
    return {
      action: "drag",
      ok: expectResult.ok,
      kind: dragData ? "html5-drag-and-drop" : "pointer",
      from: action.fromSelector ?? [from.x, from.y],
      to: action.toSelector ?? [to.x, to.y],
      ...(expectResult.ok ? {} : { error: `Post-drag check failed: ${expectResult.error}` }),
    };
  }

  if (type === "navigate" || type === "goto") {
    const to = String(action.url || "").replace(/^extension:/, `chrome-extension://${vars.get("extensionId")}/`);
    const loaded = new Promise((r) => { const h = (_p, sid) => { if (!sid) { cdp.off("Page.loadEventFired", h); r(true); } }; cdp.on("Page.loadEventFired", h); });
    const res = await cdp.send("Page.navigate", { url: to }, actionTimeout);
    if (res.errorText) return { action: type, ok: false, url: to, error: res.errorText };
    const done = await Promise.race([loaded, sleep(actionTimeout).then(() => false)]);
    await sleep(Number(action.waitAfterMs ?? 300));
    return { action: type, ok: done, url: scrubSensitiveText(to), ...(done ? {} : { error: `Page did not finish loading within ${actionTimeout}ms` }) };
  }

  if (type === "tap" || type === "longPress" || type === "swipe" || type === "pinch") {
    const c = action.selector ? await getElementCenter(cdp, action.selector, actionTimeout) : { found: true, x: Number(action.x ?? action.fromX ?? 200), y: Number(action.y ?? action.fromY ?? 200) };
    if (!c.found) return { action: type, ok: false, selector: action.selector, error: "Element not found" };
    const touch = (kind, pts) => cdp.send("Input.dispatchTouchEvent", { type: kind, touchPoints: pts.map((p, id) => ({ x: p[0], y: p[1], id })) }, actionTimeout);
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, actionTimeout);
    const steps = Math.max(2, Number(action.steps ?? 12));
    const duration = Math.max(0, Number(action.durationMs ?? (type === "longPress" ? 700 : type === "tap" ? 40 : 250)));
    const spread = (i) => {
      const r = (Number(action.fromDistance ?? 80) + ((Number(action.toDistance ?? Number(action.fromDistance ?? 80) * Number(action.scale ?? 2.5)) - Number(action.fromDistance ?? 80)) * i) / steps) / 2;
      return [[c.x - r, c.y], [c.x + r, c.y]];
    };
    const end = action.toSelector ? await getElementCenter(cdp, action.toSelector, actionTimeout) : { found: true, x: Number(action.toX ?? c.x + Number(action.dx ?? 0)), y: Number(action.toY ?? c.y + Number(action.dy ?? 0)) };
    if (!end.found) return { action: type, ok: false, selector: action.toSelector, error: "Element not found" };
    if (type === "swipe" && Math.hypot(end.x - c.x, end.y - c.y) < 1) return { action: type, ok: false, error: "A swipe needs somewhere to go: give toX/toY, dx/dy or toSelector" };
    const slide = (i) => [[c.x + ((end.x - c.x) * i) / steps, c.y + ((end.y - c.y) * i) / steps]];
    if (type === "tap" || type === "longPress") {
      await touch("touchStart", [[c.x, c.y]]);
      await sleep(duration);
    } else {
      const at = type === "pinch" ? spread : slide;
      await touch("touchStart", at(0));
      for (let i = 1; i <= steps; i++) {
        await touch("touchMove", at(i));
        await sleep(duration / steps);
      }
    }
    await touch("touchEnd", []);
    await sleep(Number(action.waitAfterMs ?? 100));
    const expectResult = await verifyExpectations(cdp, action, actionTimeout, vars);
    return { action: type, ok: expectResult.ok, x: Math.round(c.x), y: Math.round(c.y), ...(expectResult.ok ? {} : { error: `Post-${type} check failed: ${expectResult.error}` }) };
  }

  if (type === "gamepad") {
    const call = async (cmd) => {
      const res = await cdp.send("Runtime.evaluate", { expression: `window.__ghostGamepad ? window.__ghostGamepad(${JSON.stringify(cmd)}) : { ok: false, error: "gamepad shim not loaded" }`, returnByValue: true }, actionTimeout);
      return res.result?.value || { ok: false, error: "gamepad shim gave no answer" };
    };
    const result = await call({ index: action.index, buttons: action.buttons, axes: action.axes, disconnect: action.disconnect, padId: action.padId });
    const hold = Number(action.durationMs ?? 0);
    if (result.ok && hold > 0) {
      await sleep(hold);
      await call({ index: action.index, buttons: Object.fromEntries(Object.keys(action.buttons || {}).map((k) => [k, 0])), axes: action.axes ? action.axes.map(() => 0) : undefined });
    }
    const expectResult = result.ok ? await verifyExpectations(cdp, action, actionTimeout, vars) : { ok: false };
    return { action: "gamepad", ...result, ok: result.ok && expectResult.ok, ...(result.ok && !expectResult.ok ? { error: `Post-gamepad check failed: ${expectResult.error}` } : {}) };
  }

  if (type === "scroll") {
    const dx = Number(action.deltaX ?? 0);
    const dy = Number(action.deltaY ?? 0);
    const selJson = action.selector ? JSON.stringify(action.selector) : "null";
    const to = action.to ? JSON.stringify(action.to) : "null";
    await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const el = ${selJson} ? document.querySelector(${selJson}) : null;
        const target = el || window;
        if (${to} === "top") target.scrollTo(0, 0);
        else if (${to} === "bottom") target.scrollTo(0, el ? el.scrollHeight : document.documentElement.scrollHeight);
        else target.scrollBy(${dx}, ${dy});
        return true;
      })()`,
      returnByValue: true,
    }, actionTimeout);
    await sleep(Number(action.waitAfterMs ?? 100));
    return { action: "scroll", ok: true, deltaX: dx, deltaY: dy, to: action.to || null };
  }

  if (type === "wheel") {
    const x = Number(action.x ?? 640);
    const y = Number(action.y ?? 360);
    const deltaX = Number(action.deltaX ?? 0);
    const deltaY = Number(action.deltaY ?? 120);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY }, actionTimeout);
    await sleep(Number(action.waitAfterMs ?? 100));
    return { action: "wheel", ok: true, x, y, deltaX, deltaY };
  }

  if (type === "setOffline") {
    const offline = Boolean(action.offline);
    await cdp.send("Network.emulateNetworkConditions", {
      offline,
      latency: 0,
      downloadThroughput: offline ? 0 : -1,
      uploadThroughput: offline ? 0 : -1,
    }, actionTimeout);
    return { action: "setOffline", ok: true, offline };
  }

  if (type === "setNetworkConditions") {
    await cdp.send("Network.emulateNetworkConditions", {
      offline: Boolean(action.offline),
      latency: Number(action.latencyMs ?? 0),
      downloadThroughput: Number(action.downloadThroughput ?? -1),
      uploadThroughput: Number(action.uploadThroughput ?? -1),
    }, actionTimeout);
    return { action: "setNetworkConditions", ok: true };
  }

  if (type === "fill" || type === "type") {
    const selector = JSON.stringify(action.selector);
    const desiredRaw = String(interpolateValue(action.value ?? "", vars));
    const value = JSON.stringify(desiredRaw);
    const res = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const el = document.querySelector(${selector});
        if (!el) return { found: false, reason: "not-found" };
        if (el.disabled) return { found: true, ok: false, reason: "element-disabled" };

        const tag = el.tagName.toUpperCase();
        const desired = ${value};

        if (tag === "SELECT") {
          const opts = Array.from(el.options || []);
          let match = opts.find((o) => o.value === desired)
            || opts.find((o) => (o.textContent || "").trim() === desired)
            || opts.find((o) => (o.textContent || "").trim().toLowerCase() === desired.toLowerCase());
          if (!match) {
            return {
              found: true,
              ok: false,
              tag,
              reason: "option-not-found",
              availableOptions: opts.slice(0, 20).map((o) => ({ value: o.value, text: (o.textContent || "").trim() }))
            };
          }
          el.focus();
          el.value = match.value;
          match.selected = true;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          const actual = el.value;
          return {
            found: true,
            ok: actual === match.value,
            tag,
            value: actual,
            selectedText: (match.textContent || "").trim(),
            ...(actual === match.value ? {} : { reason: "value-did-not-stick" })
          };
        }

        if (el.type === "checkbox" || el.type === "radio") {
          el.focus();
          const boolVal = desired === "true" || desired === "1" || desired === "on";
          el.checked = boolVal;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return { found: true, ok: el.checked === boolVal, tag, checked: el.checked };
        }

        el.focus();
        const proto = tag === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(el, desired);
        else el.value = desired;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return {
          found: true,
          ok: String(el.value) === desired,
          tag,
          value: String(el.value),
          ...(String(el.value) === desired ? {} : { reason: "value-did-not-stick" })
        };
      })()`,
      returnByValue: true,
    }, actionTimeout);
    const val = res.result?.value;
    if (!val?.found) {
      return { action: "fill", ok: false, selector: action.selector, error: "Element not found" };
    }
    if (!val.ok) {
      return {
        action: "fill",
        ok: false,
        selector: action.selector,
        error: `Fill failed: ${val.reason}`,
        ...(val.availableOptions ? { availableOptions: val.availableOptions } : {}),
      };
    }
    await sleep(Number(action.waitAfterMs ?? 120));
    const expectResult = await verifyExpectations(cdp, action, actionTimeout, vars);
    return {
      action: "fill",
      ok: expectResult.ok,
      selector: action.selector,
      tag: val.tag,
      value: val.value ?? val.checked,
      ...(val.selectedText ? { selectedText: val.selectedText } : {}),
      ...(expectResult.checked ? { expectation: expectResult } : {}),
      ...(expectResult.ok ? {} : { error: `Post-fill check failed: ${expectResult.error}` }),
    };
  }

  if (type === "press") {
    const spec = resolveKeySpec(action.key || "Enter", action.modifiers);
    try {
      await dispatchKey(cdp, "keyDown", spec, actionTimeout);
      heldKeys.set(spec.code, spec);
      await sleep(Number(action.holdMs ?? 20));
    } finally {
      await dispatchKey(cdp, "keyUp", spec, actionTimeout).catch(() => {});
      heldKeys.delete(spec.code);
    }
    await sleep(Number(action.waitAfterMs ?? 100));
    return { action: "press", ok: true, key: spec.key, code: spec.code, modifiers: spec.modifiers };
  }

  if (type === "keyDown") {
    const spec = resolveKeySpec(action.key, action.modifiers);
    await dispatchKey(cdp, "keyDown", spec, actionTimeout);
    heldKeys.set(spec.code, spec);
    return { action: "keyDown", ok: true, key: spec.key, code: spec.code, modifiers: spec.modifiers };
  }

  if (type === "keyUp") {
    const spec = resolveKeySpec(action.key, action.modifiers);
    await dispatchKey(cdp, "keyUp", spec, actionTimeout);
    heldKeys.delete(spec.code);
    return { action: "keyUp", ok: true, key: spec.key, code: spec.code };
  }

  if (type === "holdKey" || type === "holdKeys") {
    const rawKeys = Array.isArray(action.keys) ? action.keys : [action.key];
    const specs = rawKeys.filter(Boolean).map((k) => resolveKeySpec(k, action.modifiers));
    if (!specs.length) {
      return { action: "holdKey", ok: false, error: "No key(s) provided for holdKey" };
    }
    const durationMs = Math.max(20, Number(action.durationMs ?? action.ms ?? 500));
    const repeatMs = Number(action.repeatMs ?? 0);
    const shouldRelease = action.release !== false;

    const start = Date.now();
    try {
      for (const spec of specs) {
        await dispatchKey(cdp, "keyDown", spec, actionTimeout);
        heldKeys.set(spec.code, spec);
      }

      if (repeatMs > 0) {
        // Drift-corrected scheduling
        let nextTick = start + repeatMs;
        const endAt = start + durationMs;
        while (Date.now() < endAt) {
          const waitFor = Math.max(1, Math.min(nextTick, endAt) - Date.now());
          await sleep(waitFor);
          if (Date.now() >= endAt) break;
          for (const spec of specs) {
            await dispatchKey(cdp, "keyDown", spec, actionTimeout, { autoRepeat: true });
          }
          nextTick += repeatMs;
        }
      } else {
        await sleep(durationMs);
      }
    } finally {
      if (shouldRelease) {
        for (const spec of [...specs].reverse()) {
          await dispatchKey(cdp, "keyUp", spec, actionTimeout).catch(() => {});
          heldKeys.delete(spec.code);
        }
      }
    }

    await sleep(Number(action.waitAfterMs ?? 50));
    return {
      action: "holdKey",
      ok: true,
      keys: specs.map((s) => s.key),
      released: shouldRelease,
      durationMs: Date.now() - start,
    };
  }

  if (type === "keySequence") {
    const steps = Array.isArray(action.steps) ? action.steps : [];
    if (!steps.length) {
      return { action: "keySequence", ok: false, error: "keySequence requires a non-empty 'steps' array" };
    }
    const seqHeld = new Map();
    const start = Date.now();
    const executed = [];
    const releaseAtEnd = action.releaseAtEnd !== false;

    try {
      for (const step of steps) {
        if (step.down != null) {
          const keys = Array.isArray(step.down) ? step.down : [step.down];
          for (const k of keys) {
            const spec = resolveKeySpec(k, step.modifiers);
            await dispatchKey(cdp, "keyDown", spec, actionTimeout);
            seqHeld.set(spec.code, spec);
            heldKeys.set(spec.code, spec);
          }
          executed.push({ down: keys });
        }
        if (step.tap != null) {
          const keys = Array.isArray(step.tap) ? step.tap : [step.tap];
          const tapMs = Math.max(10, Number(step.tapMs ?? 100));
          const tapSpecs = keys.map((k) => resolveKeySpec(k, step.modifiers));
          try {
            for (const spec of tapSpecs) {
              await dispatchKey(cdp, "keyDown", spec, actionTimeout);
              seqHeld.set(spec.code, spec);
              heldKeys.set(spec.code, spec);
            }
            await sleep(tapMs);
          } finally {
            for (const spec of [...tapSpecs].reverse()) {
              await dispatchKey(cdp, "keyUp", spec, actionTimeout).catch(() => {});
              seqHeld.delete(spec.code);
              heldKeys.delete(spec.code);
            }
          }
          executed.push({ tap: keys, tapMs });
        }
        if (step.up != null) {
          const keys = Array.isArray(step.up) ? step.up : [step.up];
          for (const k of keys) {
            const spec = resolveKeySpec(k, step.modifiers);
            await dispatchKey(cdp, "keyUp", spec, actionTimeout);
            seqHeld.delete(spec.code);
            heldKeys.delete(spec.code);
          }
          executed.push({ up: keys });
        }
        const waitStepMs = Number(step.ms ?? step.waitMs ?? 0);
        if (waitStepMs > 0) {
          await sleep(waitStepMs);
          executed.push({ waitMs: waitStepMs });
        }
      }
    } finally {
      if (releaseAtEnd) {
        for (const [code, spec] of [...seqHeld.entries()].reverse()) {
          await dispatchKey(cdp, "keyUp", spec, actionTimeout).catch(() => {});
          seqHeld.delete(code);
          heldKeys.delete(code);
        }
      }
    }

    return {
      action: "keySequence",
      ok: true,
      steps: executed.length,
      durationMs: Date.now() - start,
      stillHeld: [...heldKeys.keys()],
    };
  }

  if (type === "measureFps" || type === "fps") {
    const durationMs = Number(action.durationMs ?? action.ms ?? 1500);
    const label = action.label || "sample";
    const wantTrace = Boolean(action.trace);
    const evalTimeout = Math.max(actionTimeout, durationMs + 5000);

    // exclusive: one client measures at a time while the others stop drawing (their network and timers keep running)
    const releaseGpu = action.exclusive && sync?.acquireGpu ? await sync.acquireGpu(ctx.clientName) : null;
    const contentionTicket = sync?.beginGpuSample ? sync.beginGpuSample() : null;
    const traceEvents = [];
    let traceStarted = false;
    let traceDonePromise = null;
    const onTraceData = (params) => {
      if (Array.isArray(params?.value) && traceEvents.length < 25000) {
        for (const ev of params.value) {
          if (traceEvents.length >= 25000) break;
          traceEvents.push(ev);
        }
      }
    };
    let resolveTraceDone = null;
    const onTraceComplete = () => {
      resolveTraceDone?.();
    };

    try {
      if (wantTrace) {
        traceDonePromise = new Promise((r) => {
          resolveTraceDone = r;
          setTimeout(r, 4000);
        });
        cdp.on("Tracing.dataCollected", onTraceData);
        cdp.on("Tracing.tracingComplete", onTraceComplete);
        try {
          await cdp.send("Tracing.start", {
            categories: "devtools.timeline,v8.execute,blink.user_timing",
            transferMode: "ReportEvents",
          }, Math.min(actionTimeout, 5000));
          traceStarted = true;
        } catch {
          traceStarted = false;
        }
      }

      const res = await cdp.send("Runtime.evaluate", {
        expression: buildFpsMeasureExpression(durationMs),
        awaitPromise: true,
        returnByValue: true,
      }, evalTimeout);

      if (traceStarted) {
        try {
          await cdp.send("Tracing.end", {}, 4000);
          await traceDonePromise;
        } catch {
          // ignore
        }
      }

      if (res.exceptionDetails) {
        return {
          action: "measureFps",
          ok: false,
          label,
          error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || "FPS measure error",
        };
      }
      const sample = { label, ...res.result?.value };
      if (traceStarted) {
        const traceSummary = summarizeCdpTraceEvents(traceEvents);
        sample.attribution = {
          ...(sample.attribution || {}),
          source: "cdp-tracing+messagechannel+longtask",
          trace: traceSummary,
        };
      }
      if (contentionTicket) {
        const peak = contentionTicket.end();
        sample.gpuContention = {
          concurrentGpuClients: peak,
          contended: peak > 1,
          ...(releaseGpu ? { exclusive: true } : {}),
          ...(peak > 1
            ? { note: "Multiple GPU clients measured FPS concurrently; add \"exclusive\": true to measureFps for an uncontested number." }
            : {}),
        };
      }
      fpsSamples.push(sample);

      const failures = [];
      if (action.expectMinAvgFps != null && sample.avgFps < Number(action.expectMinAvgFps)) {
        failures.push(`avgFps ${sample.avgFps} < ${action.expectMinAvgFps}`);
      }
      if (action.expectMaxP95FrameMs != null && sample.p95FrameMs > Number(action.expectMaxP95FrameMs)) {
        failures.push(`p95FrameMs ${sample.p95FrameMs} > ${action.expectMaxP95FrameMs}`);
      }
      if (action.expectMaxDroppedFrames != null && sample.droppedFrames > Number(action.expectMaxDroppedFrames)) {
        failures.push(`droppedFrames ${sample.droppedFrames} > ${action.expectMaxDroppedFrames}`);
      }

      return {
        action: "measureFps",
        ok: failures.length === 0,
        ...sample,
        ...(failures.length ? { error: `FPS assertion failed: ${failures.join("; ")}` } : {}),
      };
    } finally {
      if (wantTrace) {
        cdp.off("Tracing.dataCollected", onTraceData);
        cdp.off("Tracing.tracingComplete", onTraceComplete);
      }
      if (contentionTicket && !contentionTicket.ended) contentionTicket.end();
      await releaseGpu?.();
    }
  }

  if (type === "sync" || type === "barrier") {
    if (!sync) {
      return { action: "sync", ok: false, error: "sync barrier is only available inside 'ghost-test multi'" };
    }
    const name = String(action.name || "default");
    const count = Number(action.count || sync.totalClients || 2);
    const start = Date.now();
    const held = { from: start, to: null };
    wsTracker?.harnessWaits?.push(held);
    try {
      await sync.waitBarrier(name, count, actionTimeout).finally(() => { held.to = Date.now(); });
      return { action: "sync", ok: true, name, count, waitedMs: Date.now() - start };
    } catch (err) {
      return { action: "sync", ok: false, name, count, waitedMs: Date.now() - start, error: err.message || String(err) };
    }
  }

  if (type === "signal") {
    if (!sync) {
      return { action: "signal", ok: false, error: "signal is only available inside 'ghost-test multi'" };
    }
    const name = String(action.name || "default");
    let payload = action.payload !== undefined ? action.payload : action.data;
    if (payload !== undefined) {
      payload = interpolateValue(payload, vars);
    }
    if (action.expression) {
      const evalRes = await cdp.send("Runtime.evaluate", {
        expression: String(interpolateValue(action.expression, vars)),
        awaitPromise: true,
        returnByValue: true,
      }, actionTimeout);
      payload = evalRes.result?.value;
    }
    sync.signal(name, payload);
    return { action: "signal", ok: true, name, ...(payload !== undefined ? { data: payload } : {}) };
  }

  if (type === "waitForSignal" || type === "waitForClient") {
    if (!sync) {
      return { action: "waitForSignal", ok: false, error: "waitForSignal is only available inside 'ghost-test multi'" };
    }
    const name = String(action.name || action.signal || "default");
    const start = Date.now();
    const held = { from: start, to: null };
    wsTracker?.harnessWaits?.push(held);
    try {
      const payload = await sync.waitSignal(name, actionTimeout).finally(() => { held.to = Date.now(); });
      if (action.saveAs && payload !== undefined) {
        vars.set(String(action.saveAs), payload);
      }
      return {
        action: "waitForSignal",
        ok: true,
        name,
        waitedMs: Date.now() - start,
        ...(payload !== undefined ? { data: payload } : {}),
      };
    } catch (err) {
      return { action: "waitForSignal", ok: false, name, waitedMs: Date.now() - start, error: err.message || String(err) };
    }
  }

  if (type === "webSocketStats" || type === "wsStats") {
    if (!wsTracker) {
      return { action: "webSocketStats", ok: false, error: "WebSocket tracker unavailable" };
    }
    const useWindow = action.useWindow !== false;
    const stats = summarizeWebSockets(wsTracker, {
      urlIncludes: action.urlIncludes || "",
      includeSamples: action.includeSamples !== false,
      direction: action.direction || "both",
      useWindow,
    });

    const failures = [];
    if (action.expectMinSent != null && stats.totalFramesSent < Number(action.expectMinSent)) {
      failures.push(`framesSent ${stats.totalFramesSent} < ${action.expectMinSent}`);
    }
    if (action.expectMinReceived != null && stats.totalFramesReceived < Number(action.expectMinReceived)) {
      failures.push(`framesReceived ${stats.totalFramesReceived} < ${action.expectMinReceived}`);
    }
    if (action.expectMinSentHz != null && stats.connections.every((c) => c.sentHz < Number(action.expectMinSentHz))) {
      failures.push(`sentHz below ${action.expectMinSentHz}`);
    }
    if (action.expectMinReceivedHz != null && stats.connections.every((c) => c.receivedHz < Number(action.expectMinReceivedHz))) {
      failures.push(`receivedHz below ${action.expectMinReceivedHz}`);
    }
    if (action.expectMaxGapMs != null && stats.maxGapMs > Number(action.expectMaxGapMs)) {
      failures.push(`maxGapMs ${stats.maxGapMs} > ${action.expectMaxGapMs}`);
    }
    if (action.expectMessageType) {
      const targetType = String(action.expectMessageType);
      const found = stats.connections.some((c) =>
        Object.keys(c.messageTypes || {}).some((k) => k === targetType || k.endsWith(`:${targetType}`))
      );
      if (!found) failures.push(`messageType '${targetType}' not observed`);
    }

    if (action.reset) {
      const now = Date.now();
      for (const s of wsTracker.sockets.values()) {
        s.resetCount++;
        s.window = createWsCounters(now);
      }
    }

    return {
      action: "webSocketStats",
      ok: failures.length === 0,
      ...stats,
      ...(failures.length ? { error: `WebSocket assertion failed: ${failures.join("; ")}` } : {}),
    };
  }

  if (type === "audioStats" || type === "measureAudio") {
    const sampleMs = Math.max(0, Number(action.sampleMs ?? 0));
    const samples = sampleMs > 0 ? Math.max(2, Math.ceil(sampleMs / 50)) : 1;
    let lastStats = null;
    let peakOverall = 0;
    let maxRms = 0;
    let anyClipped = false;
    for (let i = 0; i < samples; i++) {
      const res = await cdp.send("Runtime.evaluate", {
        expression: `window.__ghostGetAudioStats ? window.__ghostGetAudioStats() : null`,
        returnByValue: true,
      }, actionTimeout);
      lastStats = res.result?.value || null;
      if (lastStats) {
        if (lastStats.peak > peakOverall) peakOverall = lastStats.peak;
        if (lastStats.rms > maxRms) maxRms = lastStats.rms;
        if (lastStats.clipped) anyClipped = true;
      }
      if (i + 1 < samples) await sleep(50);
    }
    if (!lastStats) {
      return { action: "audioStats", ok: false, error: "Audio analyzer shim not available" };
    }
    const merged = {
      ...lastStats,
      peak: Math.round(Math.max(peakOverall, lastStats.peak) * 10000) / 10000,
      rms: Math.round(Math.max(maxRms, lastStats.rms) * 10000) / 10000,
      clipped: anyClipped || lastStats.clipped,
    };
    const failures = [];
    if (action.expectMinPeak != null && merged.peak < Number(action.expectMinPeak)) {
      failures.push(`peak ${merged.peak} < ${action.expectMinPeak}`);
    }
    if (action.expectMaxPeak != null && merged.peak > Number(action.expectMaxPeak)) {
      failures.push(`peak ${merged.peak} > ${action.expectMaxPeak}`);
    }
    if (action.expectNoClipping && merged.clipped) {
      failures.push(`audio clipped (peak ${merged.peak}, maxPeakSeen ${merged.maxPeakSeen})`);
    }
    if (action.expectPanDirection && merged.panDirection !== String(action.expectPanDirection)) {
      failures.push(`panDirection '${merged.panDirection}' !== '${action.expectPanDirection}' (panBalance ${merged.panBalance})`);
    }
    if (action.expectMinSources != null && merged.connectedSources < Number(action.expectMinSources)) {
      failures.push(`connectedSources ${merged.connectedSources} < ${action.expectMinSources}`);
    }
    return {
      action: "audioStats",
      ok: failures.length === 0,
      ...merged,
      ...(failures.length ? { error: `Audio assertion failed: ${failures.join("; ")}` } : {}),
    };
  }

  if (type === "pointerLock") {
    const state = String(action.state || "status").toLowerCase();
    if (state === "lock") {
      const selJson = action.selector ? JSON.stringify(action.selector) : "null";
      const res = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const el = ${selJson} ? document.querySelector(${selJson}) : (document.querySelector('canvas') || document.body);
          if (!el) return { locked: false, error: 'element-not-found' };
          return { locked: Boolean(window.__ghostPointerLock?.(el)), tag: el.tagName, id: el.id || null };
        })()`,
        returnByValue: true,
      }, actionTimeout);
      const val = res.result?.value || { locked: false };
      return { action: "pointerLock", ok: Boolean(val.locked), ...val };
    }
    if (state === "unlock") {
      await cdp.send("Runtime.evaluate", { expression: `window.__ghostPointerUnlock?.()`, returnByValue: true }, actionTimeout);
      return { action: "pointerLock", ok: true, locked: false };
    }
    const res = await cdp.send("Runtime.evaluate", {
      expression: `window.__ghostPointerLockStatus ? window.__ghostPointerLockStatus() : { locked: false }`,
      returnByValue: true,
    }, actionTimeout);
    return { action: "pointerLock", ok: true, ...(res.result?.value || { locked: false }) };
  }

  if (type === "mouseDelta" || type === "look" || type === "moveMouseRelative") {
    const dx = Number(action.dx ?? action.deltaX ?? 0);
    const dy = Number(action.dy ?? action.deltaY ?? 0);
    const steps = Math.max(1, Math.min(120, Math.round(Number(action.steps ?? 1))));
    const durationMs = Math.max(0, Number(action.durationMs ?? 0));
    const stepWait = steps > 1 && durationMs > 0 ? Math.max(4, Math.floor(durationMs / steps)) : 0;
    const stepDx = dx / steps;
    const stepDy = dy / steps;
    let lastRes = null;
    for (let i = 0; i < steps; i++) {
      const res = await cdp.send("Runtime.evaluate", {
        expression: `window.__ghostDispatchMouseDelta ? window.__ghostDispatchMouseDelta(${stepDx}, ${stepDy}, ${Number(action.button ?? 0)}, ${Number(action.buttons ?? 0)}) : { dispatched: false }`,
        returnByValue: true,
      }, actionTimeout);
      lastRes = res.result?.value || { dispatched: false };
      if (stepWait > 0 && i + 1 < steps) await sleep(stepWait);
    }
    return {
      action: "mouseDelta",
      ok: Boolean(lastRes?.dispatched),
      dx,
      dy,
      steps,
      locked: Boolean(lastRes?.locked),
      targetTag: lastRes?.targetTag || null,
    };
  }

  if (type === "screenshot") {
    ensureDir(artifactsDir);
    const fileName = action.name ? String(action.name).replace(/[^a-zA-Z0-9._-]/g, "_") : `step-${Date.now()}.png`;
    const filePath = path.join(artifactsDir, fileName.endsWith(".png") ? fileName : `${fileName}.png`);
    const shot = await cdp.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: Boolean(action.fullPage),
    }, actionTimeout);
    fs.writeFileSync(filePath, Buffer.from(shot.data, "base64"));
    return { action: "screenshot", ok: true, path: filePath };
  }

  return { action: type || "unknown", ok: false, error: `Unsupported action type: ${type}` };
}

/**
 * Turns on error, network, WebSocket and audio capture for a page and for every iframe and worker it
 * starts, on any origin. Used for headless Chrome and for Electron / WebView2 apps alike.
 */
export async function instrumentPage(cdp, { ignoreUrls = [], includeAborted = false } = {}) {
  const consoleLogs = [];
  const consoleErrors = [];
  const exceptions = [];
  const networkFailures = [];
  const ignoredNetworkFailures = [];
  const wsTracker = { sockets: new Map(), harnessWaits: [] };
  const requestUrls = new Map();
  cdp.childTargets = new Map();
  cdp.frameContexts = new Map();

  const sourceOf = (sessionId) => {
    const t = sessionId && cdp.childTargets.get(sessionId);
    return t ? { source: t.type, sourceUrl: scrubSensitiveText(t.url) } : {};
  };

  cdp.on("Runtime.executionContextCreated", ({ context }, sessionId) => {
    if (!sessionId && context.auxData?.isDefault) cdp.frameContexts.set(context.auxData.frameId, context.id);
  });
  cdp.on("Runtime.consoleAPICalled", (params, sessionId) => {
    const text = scrubSensitiveText((params.args || []).map(formatRemoteObject).join(" "));
    const entry = { type: params.type, text, timestamp: params.timestamp, ...sourceOf(sessionId) };
    consoleLogs.push(entry);
    if (params.type === "error") consoleErrors.push(entry);
  });
  cdp.on("Runtime.exceptionThrown", (params, sessionId) => {
    const d = params.exceptionDetails || {};
    // Sound refused before the first click is normal browser behaviour. It is listed among the audio events instead.
    if (/^(NotAllowedError: play\(\) failed|AbortError: The play\(\) request was interrupted)/.test(d.exception?.description || "")) return;
    exceptions.push({
      text: scrubSensitiveText(d.exception?.description || d.text || "Uncaught exception"),
      url: scrubSensitiveText(d.url || ""),
      line: d.lineNumber ?? null,
      column: d.columnNumber ?? null,
      ...sourceOf(sessionId),
    });
  });
  cdp.on("Inspector.targetCrashed", (_p, sessionId) => {
    exceptions.push({ text: "The page process crashed", url: "", line: null, column: null, ...sourceOf(sessionId) });
  });

  cdp.on("Network.requestWillBeSent", (params) => requestUrls.set(params.requestId, params.request?.url || ""));
  cdp.on("Network.responseReceived", (params, sessionId) => {
    const status = params.response?.status;
    if (!status || status < 400) return;
    const url = scrubSensitiveText(params.response?.url || requestUrls.get(params.requestId) || "");
    const item = { url, status, statusText: params.response?.statusText || "", type: params.type || "", ...sourceOf(sessionId) };
    (shouldIgnoreUrl(url, ignoreUrls) ? ignoredNetworkFailures : networkFailures).push(item);
  });
  cdp.on("Network.loadingFailed", (params, sessionId) => {
    const url = scrubSensitiveText(requestUrls.get(params.requestId) || "");
    const errorText = params.errorText || "Loading failed";
    const item = { url, errorText, type: params.type || "", ...sourceOf(sessionId) };
    const ignored = (!includeAborted && errorText === "net::ERR_ABORTED") || shouldIgnoreUrl(url, ignoreUrls);
    (ignored ? ignoredNetworkFailures : networkFailures).push(item);
  });

  // Native CDP WebSocket tracking (lifetime + resettable window counters, binary bytes, gap stats)
  cdp.on("Network.webSocketCreated", (params) => wsTracker.sockets.set(params.requestId, createWsSocketEntry(params.url)));
  const onFrame = (dir) => (params) => {
    const sock = wsTracker.sockets.get(params.requestId);
    if (!sock) return;
    const now = Date.now();
    const meta = decodeWsPayloadMeta(params.response?.opcode, params.response?.payloadData);
    recordWsCounters(sock.lifetime, dir, meta, now);
    recordWsCounters(sock.window, dir, meta, now);
  };
  cdp.on("Network.webSocketFrameSent", onFrame("sent"));
  cdp.on("Network.webSocketFrameReceived", onFrame("received"));
  cdp.on("Network.webSocketClosed", (params) => {
    const sock = wsTracker.sockets.get(params.requestId);
    if (sock) sock.closedAt = Date.now();
  });

  // Cross-origin iframes and workers live in other processes. Each is paused at birth, instrumented, then
  // released, so errors in its very first line are caught too.
  const attach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  cdp.on("Target.attachedToTarget", async ({ sessionId, targetInfo, waitingForDebugger }) => {
    cdp.childTargets.set(sessionId, { ...targetInfo });
    const send = (m, p = {}) => cdp.send(m, p, 5000, sessionId).catch(() => {});
    const setup = [send("Runtime.enable"), send("Network.enable"), send("Target.setAutoAttach", attach)];
    if (targetInfo.type === "iframe") {
      setup.push(send("Page.enable"));
      for (const source of PAGE_SHIMS) setup.push(send("Page.addScriptToEvaluateOnNewDocument", { source }));
    }
    if (waitingForDebugger) setup.push(send("Runtime.runIfWaitingForDebugger"));
    await Promise.all(setup);
  });
  cdp.on("Target.targetInfoChanged", ({ targetInfo }) => {
    for (const t of cdp.childTargets.values()) if (t.targetId === targetInfo.targetId) t.url = targetInfo.url;
  });
  cdp.on("Page.frameNavigated", ({ frame }, sessionId) => {
    const t = sessionId && cdp.childTargets.get(sessionId);
    if (t && t.targetId === frame.id) t.url = frame.url;
  });

  const dialogs = answerDialogs(cdp);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  await cdp.send("Target.setAutoAttach", attach).catch(() => {});
  for (const source of PAGE_SHIMS) await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source });
  return { consoleLogs, consoleErrors, exceptions, networkFailures, ignoredNetworkFailures, wsTracker, dialogs };
}

const PAGE_SHIMS = [AUDIO_SHIM_SCRIPT, POINTER_LOCK_SHIM_SCRIPT, INPUT_SHIM_SCRIPT, PRIVATE_IO_SHIM];

/**
 * Runs a silent, headless Chrome/Edge verification pass against a URL, HTML file,
 * or static directory. Zero audio output, zero visible windows, zero focus theft.
 */
export async function runBrowserTest({
  target,
  artifactsDir,
  viewport = { width: 1280, height: 720 },
  deviceScaleFactor = 1,
  mobile = false,
  fullPage = false,
  waitMs = 600,
  timeoutMs = 30000,
  gpuMode = "auto",
  measureFpsMs = 0,
  autoMeasureFps = false,
  forceFinalScreenshot = false,
  noFinalScreenshot = false,
  spaFallback = false,
  coopCoep = false,
  ignoreUrls = [],
  includeAborted = false,
  sync = null,
  clientName = "client",
  failFast = true,
  actions = [],
  extension = null,
  onStep = () => {},
}) {
  if (!(timeoutMs > 0)) timeoutMs = 2_000_000_000; // 0 means no limit
  const browserPath = findBrowserExecutable();
  if (!browserPath) {
    throw new Error(
      "No Chrome/Edge/Chromium executable found. Install Chrome or set GHOST_TEST_BROWSER to its path."
    );
  }

  ensureDir(artifactsDir);
  const userDataDir = await createProfileDir("ghost-test-chrome-");
  let staticServer = null;
  let chromeProc = null;
  let cdp = null;

  let consoleLogs = [];
  let consoleErrors = [];
  let exceptions = [];
  let networkFailures = [];
  let ignoredNetworkFailures = [];
  const actionResults = [];
  const artifacts = [];
  const heldKeys = new Map();
  const fpsSamples = [];
  let wsTracker = { sockets: new Map(), harnessWaits: [] };
  const vars = new Map();
  const extensionErrors = [];
  let browserCdp = null;
  let companion = null;

  try {
    let url = target;
    if (/^(extension:|about:blank$)/.test(target) || /^https?:\/\//i.test(target) || /^file:\/\//i.test(target)) {
      url = target;
    } else {
      const resolved = path.resolve(target);
      const stat = fs.statSync(resolved);
      if (stat.isDirectory()) {
        staticServer = await startStaticServer(resolved, { spaFallback, coopCoep });
        url = staticServer.url;
      } else {
        staticServer = await startStaticServer(path.dirname(resolved), { spaFallback, coopCoep });
        url = `${staticServer.url}/${encodeURIComponent(path.basename(resolved))}`;
      }
    }

    onStep(`Launching headless browser (muted, hidden, gpu=${gpuMode}) -> ${path.basename(browserPath)}`);

    const args = [
      "--headless=new",
      "--mute-audio",
      "--disable-audio-output",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-popup-blocking",
      ...(extension ? ["--remote-debugging-pipe", "--enable-unsafe-extension-debugging"] : ["--disable-extensions"]),
      "--disable-background-networking",
      // A made-up camera and microphone, so a page can be tested without switching on the user's real ones.
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--disable-sync",
      "--disable-dev-shm-usage",
      ...buildGpuArgs(gpuMode),
      "--remote-debugging-port=0",
      `--window-size=${viewport.width},${viewport.height}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ];

    const chromeEnv = { ...process.env };
    const modeLower = String(gpuMode || "auto").toLowerCase();
    if (process.platform === "win32" && modeLower !== "swiftshader" && modeLower !== "software" && modeLower !== "igpu" && modeLower !== "low-power" && modeLower !== "integrated") {
      chromeEnv.SHIM_MCCOMPAT = "0x800000001";
    }
    chromeProc = spawn(browserPath, args, {
      stdio: extension ? ["ignore", "ignore", "pipe", "pipe", "pipe"] : ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env: chromeEnv,
    });

    const port = await waitForActivePortFile(userDataDir, chromeProc, 30000);
    const wsUrl = await waitForDevToolsPort(port, 15000);

    cdp = new CdpClient(wsUrl, { defaultTimeoutMs: Math.max(timeoutMs, 15000) });
    await cdp.connect(15000);

    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const browserClient = new CdpClient(webSocketDebuggerUrl, { defaultTimeoutMs: 10000 });
    await browserClient.connect(8000);
    companion = new BrowserCompanion({
      client: browserClient, port, mainTargetId: wsUrl.split("/").pop(), downloadDir: path.join(artifactsDir, "downloads"),
      newClient: (u) => new CdpClient(u, { defaultTimeoutMs: Math.max(timeoutMs, 15000) }),
      instrument: async (c) => {
        const extra = await instrumentPage(c, { ignoreUrls, includeAborted });
        for (const source of PAGE_SHIMS) await c.send("Runtime.evaluate", { expression: source }).catch(() => {});
        await c.send("Emulation.setDeviceMetricsOverride", { width: viewport.width, height: viewport.height, deviceScaleFactor: Number(deviceScaleFactor || 1), mobile: Boolean(mobile) }).catch(() => {});
        return extra;
      },
    });
    if (extension) {
      const id = await loadExtension(chromeProc, extension);
      vars.set("extensionId", id);
      onStep(`Extension loaded with id ${id}`);
      browserCdp = await watchExtension(port, id, extensionErrors);
      if (url.startsWith("extension:")) url = `chrome-extension://${id}/${url.slice(10)}`;
    }
    await companion.start();
    const page = await instrumentPage(cdp, { ignoreUrls, includeAborted });
    ({ consoleLogs, consoleErrors, exceptions, networkFailures, ignoredNetworkFailures, wsTracker } = page);
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: Number(deviceScaleFactor || 1),
      mobile: Boolean(mobile),
    });
    if (mobile) await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

    sync?.registerRenderGate?.(clientName, (paused) =>
      cdp.send("Runtime.evaluate", { expression: `window.__ghostPauseRender?.(${paused})` }, 3000).catch(() => {})
    );

    onStep(`Loading ${scrubSensitiveText(url)}`);
    const loadPromise = new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      cdp.on("Page.loadEventFired", (_p, sessionId) => {
        if (sessionId) return; // an iframe finished, not the page
        clearTimeout(timer);
        resolve();
      });
    });

    // A browser that has only just started draws a few frames a second at first. Waiting that out on the blank page
    // keeps the first second of a game or animation from looking frozen.
    await cdp.send("Runtime.evaluate", {
      expression: "new Promise((done) => { let good = 0, last = performance.now(); const end = last + 3000; const f = () => { const now = performance.now(); good = now - last < 40 ? good + 1 : 0; last = now; good >= 5 || now > end ? done(good) : requestAnimationFrame(f); }; requestAnimationFrame(f); setTimeout(done, 3000); })",
      awaitPromise: true,
    }, 5000).catch(() => {});
    await cdp.send("Page.navigate", { url }, timeoutMs);
    await loadPromise;
    await sleep(waitMs);

    const actionCtx = { heldKeys, fpsSamples, wsTracker, sync, vars, clientName, companion, dialogs: page.dialogs };
    let current = { cdp, page }; // the tab that steps act on
    let namedScreenshotsTaken = 0;
    let explicitFpsTaken = false;
    for (const action of actions) {
      const aType = action.type || action.action;
      if (aType === "screenshot") namedScreenshotsTaken++;
      if (aType === "measureFps" || aType === "fps") explicitFpsTaken = true;
      const label = action.selector || action.name || action.label || action.text || (Array.isArray(action.keys) ? action.keys.join("+") : action.key) || "";
      onStep(`Action: ${aType} ${label}`.trim());
      let result;
      if (aType === "switchTab" || aType === "closeTab") {
        const wait = Number(action.timeoutMs ?? Math.min(timeoutMs, 10000));
        const back = action.to === "main" || action.main;
        const tab = aType === "closeTab" ? companion.tabs.find((t) => t.cdp === current.cdp) || (await companion.findTab(action.url || action.title, wait)) : back ? null : await companion.findTab(action.url || action.title, wait);
        result = tab || back ? { action: aType, ok: true, url: scrubSensitiveText(tab?.url || url) } : { action: aType, ok: false, error: `The page opened no tab or window${action.url || action.title ? ` matching '${action.url || action.title}'` : ""} within ${wait}ms` };
        if (aType === "closeTab" && tab) await companion.client.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
        if (result.ok) current = aType === "switchTab" && tab ? tab : { cdp, page };
        actionCtx.dialogs = current.page.dialogs;
        actionCtx.wsTracker = current.page.wsTracker;
        if (aType === "switchTab") await current.cdp.send("Page.bringToFront").catch(() => {});
      } else result = await runAction(current.cdp, action, artifactsDir, timeoutMs, actionCtx);
      if (aType === "screenshot") result = await compareWithBaseline(result, action, () => runAction(current.cdp, action, artifactsDir, timeoutMs, actionCtx));
      actionResults.push(result);
      if (result.path) artifacts.push(result.path);
      if (result.diffPath) artifacts.push(result.diffPath);
      if (!result.ok && sync?.markFailed && failFast && action.failFast !== false) {
        sync.markFailed(clientName, new Error(`Action '${aType}' failed: ${result.error || "failed"}`));
        break;
      }
    }

    if (measureFpsMs > 0 && (!explicitFpsTaken || autoMeasureFps)) {
      onStep(`Measuring FPS for ${measureFpsMs}ms`);
      const fpsResult = await runAction(
        cdp,
        { type: "measureFps", durationMs: measureFpsMs, label: "auto" },
        artifactsDir,
        timeoutMs,
        actionCtx
      );
      actionResults.push(fpsResult);
    }

    onStep("Inspecting DOM, WebGL renderer, and audio guard log");
    const evalSummary = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const text = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
        const imgs = Array.from(document.querySelectorAll("img"));
        const brokenImages = imgs.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.src || i.alt || "<img?>");

        let webgl = { available: false, renderer: null, vendor: null, isSoftware: false };
        try {
          const c = document.createElement("canvas");
          const gl = c.getContext("webgl2") || c.getContext("webgl");
          if (gl) {
            const ext = gl.getExtension("WEBGL_debug_renderer_info");
            const vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
            const renderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
            const rStr = String(renderer || "");
            const isSoftware = /swiftshader|llvmpipe|software|subzero/i.test(rStr);
            const isDiscrete = !isSoftware && /nvidia|rtx|gtx|geforce|radeon|rx\s*\d|arc\s*a\d/i.test(rStr);
            webgl = {
              available: true,
              vendor: String(vendor || ""),
              renderer: rStr,
              isSoftware,
              isDiscrete,
              gpuTier: isSoftware ? "software" : isDiscrete ? "discrete" : "integrated",
            };
          }
        } catch {}

        return {
          title: document.title || "",
          url: location.href,
          readyState: document.readyState,
          headings: Array.from(document.querySelectorAll("h1,h2")).slice(0, 5).map((h) => (h.innerText || "").trim()),
          interactiveCount: document.querySelectorAll("a,button,input,select,textarea,[role='button']").length,
          canvasCount: document.querySelectorAll("canvas").length,
          svgCount: document.querySelectorAll("svg").length,
          imageCount: imgs.length,
          brokenImages,
          textSample: text.slice(0, 400),
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          horizontalOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          webgl,
          audioEvents: window.__ghostAudioEvents || [],
          outside: window.__ghostClipboard ? window.__ghostClipboard.events : [],
          audioTelemetry: window.__ghostGetAudioStats ? window.__ghostGetAudioStats() : null
        };
      })()`,
      returnByValue: true,
    }, timeoutMs);
    const dom = evalSummary.result?.value || {};
    if (dom.url) dom.url = scrubSensitiveText(dom.url);
    const audioEvents = Array.isArray(dom.audioEvents) ? dom.audioEvents : [];
    const warnings = [];
    const refused = audioEvents.filter((e) => /media-play-failed/.test(JSON.stringify(e)) && /NotAllowedError/.test(JSON.stringify(e))).length;
    if (refused) warnings.push(`${refused} sound(s) were refused by the browser because the page played them before any click or key press. Real visitors will not hear them either.`);
    const audioTelemetry = dom.audioTelemetry || null;
    const webgl = dom.webgl ? { ...dom.webgl, gpuMode } : { available: false, gpuMode };
    delete dom.audioEvents;
    delete dom.audioTelemetry;
    delete dom.webgl;

    let screenshotPath = null;
    const shouldCaptureFinal = !noFinalScreenshot && (forceFinalScreenshot || namedScreenshotsTaken === 0);
    if (shouldCaptureFinal) {
      onStep("Capturing silent screenshot");
      screenshotPath = path.join(artifactsDir, "screenshot.png");
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: fullPage,
      }, timeoutMs);
      fs.writeFileSync(screenshotPath, Buffer.from(shot.data, "base64"));
      artifacts.push(screenshotPath);
    } else {
      const lastShot = [...actionResults].reverse().find((r) => r.action === "screenshot" && r.path);
      screenshotPath = lastShot?.path || null;
    }

    const domPath = path.join(artifactsDir, "dom-summary.json");
    fs.writeFileSync(domPath, JSON.stringify(dom, null, 2) + "\n", "utf8");
    artifacts.push(domPath);

    // Always report lifetime totals at report root so it never silently mismatches reset windows
    const websockets = summarizeWebSockets(wsTracker, { includeSamples: true, useWindow: false });

    const failedActions = actionResults.filter((r) => !r.ok);
    exceptions.push(...companion.findings("exceptions"));
    consoleErrors.push(...companion.findings("consoleErrors"));
    networkFailures.push(...companion.findings("networkFailures"));
    exceptions.push(...extensionErrors.filter((e) => !exceptions.some((x) => x.text === e.text))); // the page sees some of them too
    const ok =
      exceptions.length === 0 &&
      consoleErrors.length === 0 &&
      networkFailures.length === 0 &&
      failedActions.length === 0;

    const performance = fpsSamples.length
      ? {
          fpsSamples,
          summary: {
            samples: fpsSamples.length,
            avgFps: Math.round((fpsSamples.reduce((a, s) => a + (s.avgFps || 0), 0) / fpsSamples.length) * 100) / 100,
            minFps: Math.min(...fpsSamples.map((s) => s.minFps ?? 0)),
            low1PctFps: Math.min(...fpsSamples.map((s) => s.low1PctFps ?? 0)),
            totalDroppedFrames: fpsSamples.reduce((a, s) => a + (s.droppedFrames || 0), 0),
          },
        }
      : { fpsSamples: [], summary: null };

    const MAX_CONSOLE_LOGS = 200;
    return {
      ok,
      adapter: "browser",
      browser: path.basename(browserPath),
      url: scrubSensitiveText(url),
      target: scrubSensitiveText(target),
      muted: true,
      hidden: true,
      viewport,
      deviceScaleFactor: Number(deviceScaleFactor || 1),
      mobile: Boolean(mobile),
      webgl,
      performance,
      websockets,
      dom,
      consoleCount: consoleLogs.length,
      consoleLogsTruncated: consoleLogs.length > MAX_CONSOLE_LOGS,
      consoleErrors,
      consoleLogs: consoleLogs.slice(0, MAX_CONSOLE_LOGS),
      exceptions,
      networkFailures,
      ignoredNetworkFailuresCount: ignoredNetworkFailures.length,
      dialogs: page.dialogs.seen.map(({ taken, ...d }) => d),
      downloads: companion.downloads.map(({ guid, taken, ...d }) => d),
      tabs: companion.tabs.map((t) => ({ url: scrubSensitiveText(t.url), title: t.title, open: t.open })),
      heldBack: dom.outside || [],
      audioEventsSilenced: audioEvents,
      warnings,
      audioTelemetry,
      actions: actionResults,
      artifacts,
      screenshotPath,
      summary: ok
        ? `Page loaded cleanly (${dom.title || "untitled"}), 0 errors, ${audioEvents.length} audio event(s) silenced` +
          (performance.summary ? `, avg ${performance.summary.avgFps} FPS` : "") +
          (websockets.socketCount ? `, ${websockets.totalFramesSent}/${websockets.totalFramesReceived} WS frames (lifetime)` : "") +
          "."
        : `Found ${exceptions.length} exception(s), ${consoleErrors.length} console error(s), ${networkFailures.length} failed request(s)` +
          (failedActions.length ? `, ${failedActions.length} failed action(s).` : "."),
    };
  } finally {
    if (cdp && heldKeys.size > 0) {
      for (const [, spec] of [...heldKeys.entries()].reverse()) {
        await dispatchKey(cdp, "keyUp", spec, 3000).catch(() => {});
      }
      heldKeys.clear();
    }
    companion?.close();
    browserCdp?.close();
    cdp?.close();
    if (chromeProc && chromeProc.exitCode === null) {
      await killProcessTree(chromeProc, 1000);
    }
    if (staticServer) {
      await staticServer.close().catch(() => {});
    }
    await removeDir(userDataDir);
  }
}

export function fallbackFileUrl(filePath) {
  return pathToFileURL(path.resolve(filePath)).href;
}
