import { compareWithBaseline } from "./image-compare.mjs";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createTempDir, removeDirSafe, ensureDir, sleep, scrubSensitiveText, waitUntil, findExecutableOnPath } from "./utils.mjs";
import { startHost, hostSupport } from "./native/index.mjs";
import { buildWindowsCommandLine, buildWindowsHost, inspectPe } from "./native/windows.mjs";
import { CdpClient, instrumentPage, runAction, waitForDevToolsPort } from "./browser.mjs";
import { findLogIssues } from "./log-issues.mjs";
import { StateGuard, repairInterruptedRuns, unityState } from "./state-guard.mjs";

// Chromium stops drawing windows it believes nobody can see. On a private desktop that is all of them.
export const CHROMIUM_FLAGS = [
  "--disable-features=CalculateNativeWinOcclusion",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-background-timer-throttling",
];

const LOCKDOWN = 0x8 | 0x10 | 0x80; // system parameters, display settings, sign-out / shutdown
const INTERPRETERS = /^(python|pythonw|python3|node|java|javaw|dotnet|electron|cmd|powershell|pwsh|wscript|cscript|ruby|perl|godot.*|unity|unrealeditor.*)(\.exe)?$/i;
const ERROR_DIALOG = /error|exception|fail|crash|stopped working|not found|cannot|could not|couldn't|invalid|denied|unexpected|missing|unhandled/i;

const CRASH_CODES = {
  0xc0000005: "access violation (bad memory access)",
  0xc0000094: "integer divide by zero",
  0xc00000fd: "stack overflow",
  0xc0000135: "a required DLL was not found",
  0xc0000139: "a DLL is missing a function the app needs",
  0xc0000142: "a DLL failed to initialise",
  0xc0000374: "heap corruption",
  0xc0000409: "fail-fast or buffer overrun",
  0xc000041d: "unhandled exception in a window callback",
  0xe0434352: "unhandled .NET exception",
  0x80131623: "Environment.FailFast",
  0x40000015: "fatal app exit",
};

export function describeExit(code, platform = process.platform) {
  if (code == null) return null;
  if (platform === "win32") {
    const u = code >>> 0;
    const known = CRASH_CODES[u];
    return known ? `0x${u.toString(16)}: ${known}` : u > 0xffff ? `0x${u.toString(16)}` : String(code);
  }
  const signals = { 4: "SIGILL", 5: "SIGTRAP", 6: "SIGABRT", 8: "SIGFPE", 9: "SIGKILL", 10: "SIGBUS", 11: "SIGSEGV", 15: "SIGTERM" };
  const sig = code > 128 ? code - 128 : code < 0 ? -code : 0;
  return signals[sig] ? `${code}: ${signals[sig]}` : String(code);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function readLog(file, from = 0) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(from, size - 2_000_000);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf8").replace(/\0/g, "");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** Works out how to start a target so that it renders in the background, and what kind of app it is. */
export async function planLaunch(spec, workDir, { displayOff = false } = {}) {
  const { command, args = [], cwd, env = {} } = spec;
  const plan = { command, args: [...args], cwd: cwd || process.cwd(), env: { ...process.env, GHOST_TEST_ACTIVE: "1", ...env }, kind: spec.kind || "native", uiLimits: 0, notes: [] };
  plan.env.GHOST_TEST_ARTIFACTS_DIR = spec.artifactsDir || workDir;
  // Asking for administrator rights would put Windows' own prompt in front of the user, so the app runs with normal rights.
  if (process.platform === "win32") plan.env.__COMPAT_LAYER = plan.env.__COMPAT_LAYER || "RunAsInvoker";
  if (spec.terminal) {
    // A real terminal window, so menus, colours, prompts and arrow keys work as they do for a person.
    if (process.platform === "win32") Object.assign(plan, { command: path.join(process.env.SystemRoot || "C:\\Windows", "System32", "conhost.exe"), args: [command, ...args], kind: "terminal" });
    else {
      const xterm = process.platform === "linux" && findExecutableOnPath(["xterm"]);
      if (!xterm) throw new Error(process.platform === "linux" ? "--terminal needs xterm (sudo apt install xterm)" : "--terminal is not available on macOS; use exec --stdin instead");
      Object.assign(plan, { command: xterm, args: ["-fa", "Monospace", "-fs", "12", "-e", command, ...args], kind: "terminal" });
    }
    return plan;
  }
  delete plan.env.ELECTRON_RUN_AS_NODE; // set when we are launched from an Electron-based editor; it breaks Electron apps

  const pe = process.platform === "win32" ? inspectPe(command) : { valid: false };
  const base = path.basename(command);
  const electron = spec.kind === "electron" || pe.electron || (process.platform === "darwin" && isMacElectron(command)) ||
    (process.platform === "linux" && fs.existsSync(path.join(path.dirname(command), "resources", "app.asar")));

  if (electron) {
    plan.kind = "electron";
    plan.cdp = spec.noDebugPort ? null : "electron";
    // A throwaway profile keeps the test away from the user's own copy of the app, its data and its single-instance lock.
    plan.args = [...(spec.noDebugPort ? [] : ["--remote-debugging-port=0"]), `--user-data-dir=${path.join(workDir, "profile")}`, ...CHROMIUM_FLAGS, ...plan.args];
  }
  if (process.platform === "win32") {
    plan.env.__COMPAT_LAYER = plan.env.__COMPAT_LAYER || "RunAsInvoker"; // never raise an admin prompt on the user's screen
    // Prefer the discrete GPU: some integrated-GPU OpenGL drivers discard frames of windows that are not displayed.
    if (spec.gpuMode !== "igpu") plan.env.SHIM_MCCOMPAT = plan.env.SHIM_MCCOMPAT || "0x800000001";
    if (!electron) {
      const port = await freePort();
      plan.webviewPort = port;
      plan.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = [plan.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, `--remote-debugging-port=${port}`, ...CHROMIUM_FLAGS].filter(Boolean).join(" ");
      plan.env.WEBVIEW2_USER_DATA_FOLDER = path.join(workDir, "webview2");
    }
    const native = buildWindowsHost();
    plan.env.DOTNET_STARTUP_HOOKS = [plan.env.DOTNET_STARTUP_HOOKS, native.wpfHook].filter(Boolean).join(";");
    if (pe.wpfFramework && spec.wpfSoftware !== false) {
      plan.args = [command, ...plan.args];
      plan.command = pe.bits === 32 ? native.wpfLoader32 : native.wpfLoader;
      plan.kind = "wpf";
      plan.notes.push("WPF is drawn in software mode so it can render in the background; GPU-specific WPF glitches would not show.");
    }
    // Chromium's sandbox cannot start inside a UI-restricted job. The guardian process covers those apps instead.
    if (pe.valid && !pe.chromium) plan.uiLimits = LOCKDOWN;
    if (pe.unity) {
      plan.kind = "unity-player";
      if (!plan.args.some((a) => /^-screen-fullscreen/i.test(a))) plan.args.push("-screen-fullscreen", "0", "-screen-width", "1280", "-screen-height", "720");
      if (!plan.args.some((a) => /^-logfile/i.test(a))) plan.args.push("-logFile", path.join(spec.artifactsDir || workDir, "player.log"));
      plan.extraLogs = [path.join(spec.artifactsDir || workDir, "player.log")];
    }
  }
  if (displayOff) {
    // Without this, a v-synced program gets a frame every half second while the monitor sleeps.
    plan.env.SDL_RENDER_VSYNC = plan.env.SDL_RENDER_VSYNC || "0"; // SDL, pygame, LOVE
    const noVsync = electron ? ["--disable-gpu-vsync", "--disable-frame-rate-limit"]
      : plan.kind === "godot" || pe.godot ? ["--disable-vsync", "--max-fps", "60"]
        : plan.kind === "unreal" || pe.unreal ? ["-NoVSync", "-ExecCmds=r.VSync 0,t.MaxFPS 60"] : null;
    if (electron) plan.args.unshift(...noVsync);
    else if (noVsync) {
      const at = plan.args.indexOf("--"); // everything after a bare "--" belongs to the game itself
      plan.args.splice(at === -1 ? plan.args.length : at, 0, ...noVsync);
    }
    plan.slow = !noVsync;
    plan.notes.push(noVsync ? "The monitor is asleep, so v-sync was switched off for this run to keep a normal frame rate."
      : "The monitor is asleep. Windows then gives v-synced programs only about 2 to 7 frames a second, so animation, timing and frame-rate results from this run are not realistic. Step timeouts were tripled.");
  }
  plan.checkRunning = pe.valid && pe.gui && !electron && !INTERPRETERS.test(base);
  return plan;
}

function isMacElectron(command) {
  const m = command.match(/^(.*\.app)\//);
  return Boolean(m && fs.existsSync(path.join(m[1], "Contents", "Frameworks", "Electron Framework.framework")));
}

const NATIVE_KEYS = ["name", "text", "automationId", "controlType", "ref", "index", "window", "hwnd", "timeoutMs"];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] != null).map((k) => [k, o[k]]));
const isWebAction = (a) => Boolean(a.selector || a.fromSelector || a.expectSelector || a.expectExpression || a.frame) ||
  ["eval", "waitForSelector", "waitForFunction", "waitForText", "measureFps", "fps", "gamepad", "webSocketStats", "wsStats", "pointerLock", "mouseDelta", "look", "setOffline", "setNetworkConditions", "tap", "swipe", "pinch", "longPress", "onDialog", "expectDialog", "upload", "expectClipboard", "setClipboard", "emulate"].includes(a.type);

// Recognised text confuses a few look-alike characters, so both sides are folded before comparing.
const fold = (t) => String(t).toLowerCase().replace(/[o0]/g, "0").replace(/[il1|!]/g, "1").replace(/[^\p{L}\p{N}]+/gu, "");

/** Position of text that is only visible as pixels, as in most games. Prefers the closest match. */
function locateText(lines, wanted) {
  const w = fold(wanted);
  if (!w) return null;
  let best = null;
  const offer = (text, rect) => {
    const f = fold(text);
    if (f.includes(w) && (!best || f.length < best.size)) best = { size: f.length, text, rect };
  };
  for (const l of lines) {
    offer(l.text, l.rect);
    for (let i = 0; i < l.words.length; i++) {
      for (let j = i; j < l.words.length; j++) {
        const part = l.words.slice(i, j + 1);
        const x = Math.min(...part.map((p) => p.rect[0]));
        const y = Math.min(...part.map((p) => p.rect[1]));
        offer(part.map((p) => p.text).join(" "), [x, y, Math.max(...part.map((p) => p.rect[0] + p.rect[2])) - x, Math.max(...part.map((p) => p.rect[1] + p.rect[3])) - y]);
      }
    }
  }
  return best && { text: best.text, rect: best.rect, x: Math.round(best.rect[0] + best.rect[2] / 2), y: Math.round(best.rect[1] + best.rect[3] / 2) };
}

/** Share of the picture (0 to 1) that differs visibly between two fingerprints. */
function changedShare(a, b) {
  const p = Buffer.from(a, "base64");
  const q = Buffer.from(b, "base64");
  let n = 0;
  for (let i = 0; i < p.length; i += 3) if (Math.abs(p[i] - q[i]) + Math.abs(p[i + 1] - q[i + 1]) + Math.abs(p[i + 2] - q[i + 2]) > 24) n++;
  return n / (p.length / 3);
}

function parseColor(c) {
  if (Array.isArray(c)) return c;
  const m = String(c).match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  if (!m) throw new Error(`Colour must look like #ff8800: ${c}`);
  return m.slice(1).map((x) => parseInt(x, 16));
}

/** Wraps a step with "expectScreenChange": input that has no visible effect is the commonest game bug. */
async function runNativeAction(host, a, ctx) {
  if (a.expectScreenChange == null) return runNativeStep(host, a, ctx);
  const at = { ...pick(a, ["window", "hwnd", "region"]), fingerprint: true };
  const before = await host.send("look", at);
  if (before.ok === false) return { action: a.type, ok: false, error: before.error };
  const r = await runNativeStep(host, { ...a, expectScreenChange: undefined }, ctx);
  if (!r.ok) return r;
  const want = a.expectScreenChange === true ? 0.0005 : Number(a.expectScreenChange);
  let share = 0;
  const same = a.expectScreenChange === false;
  const hit = await waitUntil(async () => {
    const now = await host.send("look", at);
    share = Math.max(share, now.fingerprint ? changedShare(before.fingerprint, now.fingerprint) : 0);
    return !same && share >= want;
  }, same ? 300 : Number(a.expectTimeoutMs ?? 3000), 100);
  const ok = same ? share < 0.0005 : Boolean(hit);
  return { ...r, screenChange: Number(share.toFixed(4)), ok, ...(ok ? {} : { error: same ? "The screen changed but should not have" : "Nothing changed on screen. The step had no visible effect, or this game reads input in a way that background input cannot reach." }) };
}

/** Runs one scripted step against the app's native window. */
async function runNativeStep(host, a, ctx) {
  const type = a.type || a.action;
  const t = Number(a.timeoutMs ?? ctx.stepTimeoutMs);
  const target = pick(a, NATIVE_KEYS);
  const out = (r, extra = {}) => { const { id, tookMs, ...rest } = r; return { action: type, ...rest, ...extra, ok: r.ok !== false && extra.ok !== false }; };
  // Buttons and fields often appear a moment after the previous step, so locating them retries.
  const retry = (cmd, params) => waitUntil(async () => {
    const r = await host.send(cmd, params);
    return r.ok !== false || !/not found|no visible window|is disabled/i.test(r.error || "") ? r : null;
  }, t, 150).then(async (r) => r || host.send(cmd, params));

  let r;
  switch (type) {
    case "wait": await sleep(Number(a.ms || 500)); return { action: type, ok: true, ms: Number(a.ms || 500) };
    case "waitForWindow": {
      const hit = await waitUntil(async () => {
        const w = (await host.send("windows")).windows.filter((x) => x.visible && x.rect[2] > 1 && (!a.title || x.title.toLowerCase().includes(String(a.title).toLowerCase())));
        return a.gone ? (w.length ? null : { gone: true }) : w[0];
      }, t, 120);
      return hit ? { action: type, ok: true, window: hit } : { action: type, ok: false, error: `Window ${a.title ? `'${a.title}' ` : ""}${a.gone ? "did not close" : "did not appear"} within ${t}ms` };
    }
    case "waitForElement": case "expectElement": case "waitForNativeText": case "expectText": {
      const { timeoutMs, ...q } = target;
      const hit = await waitUntil(async () => { const f = await host.send("find", q); return a.gone ? !f.found && { gone: true } : f.found && f.element; }, t, 150);
      return hit ? { action: type, ok: true, element: hit } : { action: type, ok: false, error: `${JSON.stringify(q)} ${a.gone ? "was still there" : "was not found"} after ${t}ms` };
    }
    case "readScreen": case "screenText": {
      r = await host.send("look", { ...pick(a, ["window", "hwnd", "region"]), text: true });
      return { action: type, ok: r.ok !== false, lines: r.lines?.map(({ text, rect }) => ({ text, rect })), ...(r.error ? { error: r.error } : {}) };
    }
    case "waitForScreenText": case "expectScreenText": {
      let seen = [];
      let err = null;
      const hit = await waitUntil(async () => {
        r = await host.send("look", { ...pick(a, ["window", "hwnd", "region"]), text: true });
        err = r.ok === false ? r.error : null;
        seen = r.lines || [];
        const m = locateText(seen, a.text);
        return a.gone ? !m && !err && { gone: true } : m;
      }, t, 200);
      return hit ? { action: type, ok: true, match: hit } : { action: type, ok: false, error: err || `'${a.text}' ${a.gone ? "was still" : "was not"} on screen after ${t}ms. Visible text: ${seen.map((l) => l.text).join(" / ").slice(0, 400) || "none"}` };
    }
    case "waitForStableScreen": {
      let prev = null;
      let since = Date.now();
      const need = Number(a.stableMs ?? 800);
      const hit = await waitUntil(async () => {
        const now = (await host.send("look", { ...pick(a, ["window", "hwnd", "region"]), fingerprint: true })).fingerprint;
        if (!prev || !now || changedShare(prev, now) > Number(a.tolerance ?? 0.002)) since = Date.now();
        prev = now;
        return now && Date.now() - since >= need;
      }, t, 120);
      return hit ? { action: type, ok: true } : { action: type, ok: false, error: `The screen kept changing for ${t}ms` };
    }
    case "expectColor": case "waitForColor": {
      const want = parseColor(a.color);
      const tol = Number(a.tolerance ?? 24);
      let got = null;
      const hit = await waitUntil(async () => {
        r = await host.send("look", { ...pick(a, ["window", "hwnd"]), x: a.x, y: a.y });
        got = r.color;
        return got && got.every((v, i) => Math.abs(v - want[i]) <= tol);
      }, t, 100);
      return hit ? { action: type, ok: true, color: got } : { action: type, ok: false, error: r.error || `Colour at ${a.x},${a.y} is rgb(${got}), expected rgb(${want})` };
    }
    case "click": if (a.screenText) {
      const { screenText, ...rest } = a;
      const found = await runNativeStep(host, { ...rest, type: "waitForScreenText", text: screenText }, ctx);
      if (!found.ok) return { ...found, action: "click" };
      r = await host.send("click", { ...pick(a, ["window", "hwnd", "button", "dblClick", "holdMs"]), x: found.match.x, y: found.match.y });
      r.screenText = found.match.text;
      break;
    }
    r = await retry("click", { ...target, ...pick(a, ["x", "y", "button", "dblClick", "mouse", "force", "holdMs"]) }); break;
    case "fill": r = await retry("fill", { ...target, value: String(a.value ?? "") }); break;
    case "type": r = await host.send("text", { ...pick(a, ["window", "hwnd", "delayMs"]), value: String(a.value ?? a.text ?? "") }); break;
    case "press": r = await host.send("key", { ...pick(a, ["window", "hwnd", "holdMs"]), key: a.key, op: "press" }); break;
    case "keyDown": case "keyUp": r = await host.send("key", { ...pick(a, ["window", "hwnd"]), key: a.key, op: type === "keyDown" ? "down" : "up" }); break;
    case "holdKey": case "holdKeys": {
      const keys = a.keys || [a.key];
      for (const k of keys) await host.send("key", { ...pick(a, ["window", "hwnd"]), key: k, op: "down" });
      await sleep(Number(a.durationMs ?? a.ms ?? 500));
      if (a.release !== false) for (const k of [...keys].reverse()) r = await host.send("key", { ...pick(a, ["window", "hwnd"]), key: k, op: "up" });
      r = { ok: true, keys }; break;
    }
    case "drag": case "wheel": case "mouseMove": case "mouseDown": case "mouseUp":
      r = await host.send("mouse", { ...pick(a, ["window", "hwnd", "toX", "toY", "steps", "delta", "button"]), x: a.x ?? a.fromX, y: a.y ?? a.fromY, op: { drag: "drag", wheel: "wheel", mouseMove: "move", mouseDown: "down", mouseUp: "up" }[type] }); break;
    case "resize": case "minimize": case "maximize": case "restore": case "closeWindow":
      r = await host.send("window", { ...pick(a, ["window", "hwnd", "width", "height"]), op: type === "closeWindow" ? "close" : type }); break;
    case "tree": {
      r = await host.send("tree", pick(a, ["window", "hwnd", "depth", "maxNodes"]));
      const file = path.join(ctx.artifactsDir, `${String(a.name || "ui-tree").replace(/[^\w.-]/g, "_")}.json`);
      fs.writeFileSync(file, JSON.stringify(r.windows || [], null, 2));
      return { action: type, ok: r.ok !== false, nodeCount: r.nodeCount, path: file, ...(r.error ? { error: r.error } : {}) };
    }
    case "screenshot": {
      const file = path.join(ctx.artifactsDir, `${String(a.name || `step-${ctx.step}`).replace(/\.png$/i, "").replace(/[^\w.-]/g, "_")}.png`);
      return out(await host.send("screenshot", { ...pick(a, ["window", "hwnd", "all"]), path: file }));
    }
    case "audioStats": case "measureAudio": {
      await host.send("audio", { reset: true });
      await sleep(Math.max(50, Number(a.sampleMs ?? 500)));
      const s = await host.send("audio");
      const peak = s.windowPeak ?? 0;
      const errors = [];
      if (s.ok === false) errors.push(s.error);
      if (a.expectMinPeak != null && peak < a.expectMinPeak) errors.push(`peak ${peak} < ${a.expectMinPeak}`);
      if (a.expectMaxPeak != null && peak > a.expectMaxPeak) errors.push(`peak ${peak} > ${a.expectMaxPeak}`);
      if (a.expectSilent && peak > 0.00001) errors.push(`expected silence, peak was ${peak}`);
      if (a.expectNoClipping && peak >= 0.99) errors.push(`audio clipped (peak ${peak})`);
      return { action: type, ok: errors.length === 0, peak, leftPeak: s.leftPeak, rightPeak: s.rightPeak, speakerOutputMuted: s.allSessionsMuted, ...(errors.length ? { error: errors.join("; ") } : {}) };
    }
    case "waitForOutput": {
      const want = String(a.text);
      const hit = await waitUntil(async () => ctx.logs().includes(want), t, 100);
      return hit ? { action: type, ok: true, text: want } : { action: type, ok: false, error: `Output never contained '${want}' within ${t}ms` };
    }
    case "waitForFile": case "expectFile": {
      // For what an app writes: exports, saves, reports.
      const file = path.resolve(ctx.cwd || process.cwd(), String(a.path));
      let gone = 0; // nothing will write the file once the app has ended
      const hit = await waitUntil(async () => {
        if (!fs.existsSync(file) && (await host.send("poll")).exited && ++gone > 5) return "ended";
        if (!fs.existsSync(file) || (a.minBytes && fs.statSync(file).size < a.minBytes)) return false;
        return a.contains == null || fs.readFileSync(file, "utf8").includes(String(a.contains));
      }, t, 100);
      if (hit === "ended") return { action: type, ok: false, path: file, error: `The app ended without creating ${file}` };
      return hit ? { action: type, ok: true, path: file, bytes: fs.statSync(file).size } : { action: type, ok: false, path: file, error: fs.existsSync(file) ? `${file} did not have the expected content within ${t}ms` : `${file} was not created within ${t}ms` };
    }
    case "expectExit": {
      const st = await waitUntil(async () => { const x = await host.send("state"); return x.exited ? x : null; }, t, 100);
      if (!st) return { action: type, ok: false, error: `App was still running after ${t}ms` };
      const want = Number(a.code ?? 0);
      ctx.exitExpected = true;
      return { action: type, ok: st.exitCode === want, exitCode: st.exitCode, ...(st.exitCode === want ? {} : { error: `Exit code ${describeExit(st.exitCode)}, expected ${want}` }) };
    }
    case "expectNoDialog": {
      const d = (await host.send("state")).dialogs || [];
      return { action: type, ok: d.length === 0, dialogs: d, ...(d.length ? { error: `Dialog shown: ${d[0].title}: ${d[0].text}` } : {}) };
    }
    default: return { action: type || "unknown", ok: false, error: `Unsupported action type for a native app: ${type}` };
  }
  if (r.ok !== false && Number(a.waitAfterMs ?? 80) > 0) await sleep(Number(a.waitAfterMs ?? 80));
  // Same idea as the browser actions: a click only counts if what it should cause happens.
  if (r.ok !== false && (a.expectText || a.expectWindow || a.expectGone)) {
    const e = Number(a.expectTimeoutMs ?? 5000);
    const check = a.expectWindow ? { type: "waitForWindow", title: a.expectWindow, timeoutMs: e }
      : a.expectGone ? { type: "waitForWindow", title: a.expectGone, gone: true, timeoutMs: e }
        : { type: "expectText", text: a.expectText, timeoutMs: e };
    const c = await runNativeAction(host, check, ctx);
    return out(r, { ok: c.ok, ...(c.ok ? {} : { error: `Post-${type} check failed: ${c.error}` }) });
  }
  return out(r);
}

async function attachWeb(plan, logs, { timeoutMs, ignoreUrls, includeAborted }) {
  let port = null;
  if (plan.cdp === "electron") {
    port = await waitUntil(async () => Number(logs().match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1]) || null, timeoutMs, 60);
  } else {
    port = plan.webviewPort;
  }
  if (!port) return null;
  const wsUrl = await waitForDevToolsPort(port, timeoutMs).catch(() => null);
  if (!wsUrl) return null;
  const cdp = new CdpClient(wsUrl, { defaultTimeoutMs: 15000 });
  await cdp.connect(8000);
  return { cdp, page: await instrumentPage(cdp, { ignoreUrls, includeAborted }) };
}

const FRAME_PARTS = /^(TitleBar|MenuBar|ScrollBar|Thumb|Window)$/;
/** Named elements that belong to the app rather than to the window frame. */
function countNamed(nodes, inFrame = false) {
  let n = 0;
  for (const x of nodes) {
    const frame = inFrame || x.type === "TitleBar" || x.type === "MenuBar";
    if (!frame && !FRAME_PARTS.test(x.type) && x.name) n++;
    n += countNamed(x.children || [], frame);
  }
  return n;
}

/** Controls a user cannot identify by name: both an accessibility bug and something no test can target. */
function findUnnamedControls(roots) {
  const found = [];
  const visit = (n) => {
    if (/^(Button|Edit|CheckBox|ComboBox|RadioButton|Slider|Hyperlink|MenuItem)$/.test(n.type) && !n.name && !n.offscreen) found.push({ type: n.type, automationId: n.automationId, rect: n.rect });
    (n.children || []).forEach(visit);
  };
  roots.forEach(visit);
  return found;
}

/**
 * Tests a native, Electron, WebView or game window. The app runs for real, with real rendering and input,
 * where the user can neither see nor hear it.
 */
export async function runAppTest(options) {
  const first = await runAppSession(options);
  // Some released Electron apps refuse to start with a debugging port. They can still be tested from the outside.
  const refused = [...(first.dialogs || []), ...(first.screenText || []).map((text) => ({ title: "", text }))].some((d) => /remote-debugging|debugger\s+switch/i.test(`${d.title} ${d.text}`));
  if (!refused || options.spec.noDebugPort) return first;
  const again = await runAppSession({ ...options, spec: { ...options.spec, noDebugPort: true } });
  again.warnings.push("This app refuses debugging switches, so CSS selectors and page errors are not available. Use screenText, name or x/y instead.");
  return again;
}

async function runAppSession({
  spec,
  artifactsDir,
  actions = [],
  timeoutMs = 60000,
  settleMs = 1200,
  noWindow = false,
  allowRunning = false,
  keepOpen = false,
  allowBlank = false,
  clipboard = "protect",
  ignoreUrls = [],
  includeAborted = false,
  ignoreLog = [],
  stateGuarded = false,
  onStep = () => {},
}) {
  const support = hostSupport();
  if (!support.available) {
    return { ok: false, skipped: true, adapter: "app", artifacts: [], summary: `Cannot test apps invisibly on this machine: ${support.reason}`, honestLimitation: support.reason };
  }
  ensureDir(artifactsDir);
  const started = Date.now();
  const deadline = timeoutMs > 0 ? started + timeoutMs : Infinity;
  const left = (cap) => Math.max(500, Math.min(cap, deadline - Date.now()));
  const work = createTempDir("ghost-test-app-");
  const stdout = path.join(artifactsDir, "stdout.log");
  const stderr = path.join(artifactsDir, "stderr.log");
  const artifacts = [stdout, stderr];
  const problems = [];
  const warnings = [];
  const results = [];
  let host = null;
  let web = null;
  let end = {};
  let guard = null;

  if (support.verified === false) warnings.push(`The ${process.platform === "darwin" ? "Mac" : "Linux"} engine was written without a machine to try it on. Check the screenshot before trusting a pass or a failure.`);

  try {
    onStep("Starting the isolation engine");
    host = await startHost({ clipboard });
    const plan = await planLaunch({ ...spec, artifactsDir }, work, { displayOff: Boolean(host.info?.displayOff) });
    if (!stateGuarded) {
      repairInterruptedRuns();
      // Running a Unity game windowed would otherwise change how it starts for the user next time.
      const state = plan.kind === "unity-player" ? unityState(spec.command) : null;
      const dirs = [...(state?.dirs || []), ...(spec.saves || [])];
      if (dirs.length || state) {
        guard = new StateGuard({ artifactsDir });
        for (const k of state?.keys || []) guard.protectKey(k);
        try { for (const d of dirs) guard.protectDir(d); } catch (err) { warnings.push(`Saves were not backed up before the test: ${err.message}`); }
      }
    }
    const logs = () => [stdout, stderr, ...(plan.extraLogs || [])].map((f) => readLog(f)).join("\n");
    warnings.push(...plan.notes);
    onStep(`Launching ${path.basename(spec.command)} where it cannot be seen or heard`);
    const launched = await host.send("launch", {
      command: plan.command, args: plan.args,
      commandLine: process.platform === "win32" ? buildWindowsCommandLine(plan.command, plan.args, { shell: /\.(cmd|bat)$/i.test(plan.command) }) : undefined,
      cwd: plan.cwd, env: plan.env, stdout, stderr, mute: true, blockBrowsers: true, uiLimits: plan.uiLimits, terminal: plan.kind === "terminal",
      refuseIfRunning: plan.checkRunning && !allowRunning ? spec.command : undefined,
    });
    if (launched.ok === false) {
      return finish({ ok: false, skipped: Boolean(launched.alreadyRunning), summary: launched.error, problems: [launched.error] });
    }

    const firstWindow = noWindow ? null : await waitUntil(async () => {
      const s = await host.send("state");
      const w = s.windows.find((x) => x.visible && x.rect[2] > 40 && x.rect[3] > 30);
      return w || (s.exited && s.processCount === 0 ? { exited: true, exitCode: s.exitCode } : null);
    }, left(spec.windowTimeoutMs || 30000), 60);
    const windowMs = Date.now() - started;
    if (!noWindow && (!firstWindow || firstWindow.exited)) {
      problems.push(firstWindow?.exited ? `App exited before showing a window (exit code ${describeExit(firstWindow.exitCode)})` : "App never showed a window");
    }
    if (firstWindow && !firstWindow.exited) await host.send("window", { op: "activate" }).catch(() => {});
    if (!problems.length && (plan.cdp || plan.webviewPort)) {
      const st = await host.send("state");
      const usesWebView = (st.childProcesses || []).some((c) => /msedgewebview2/i.test(c));
      if (plan.cdp || usesWebView) web = await attachWeb(plan, logs, { timeoutMs: left(8000), ignoreUrls, includeAborted }).catch(() => null);
      if (plan.cdp && !web) warnings.push("Could not attach to the app's web contents, so page errors were not captured; native checks still ran.");
      if (usesWebView && plan.kind === "native") plan.kind = "webview2";
    }
    await sleep(Math.min(settleMs, left(settleMs)));
    const baseline = await host.send("state");

    const ctx = { artifactsDir, stepTimeoutMs: plan.slow ? 24000 : 8000, logs, step: 0, exitExpected: false, cwd: plan.cwd };
    const webCtx = { heldKeys: new Map(), fpsSamples: [], wsTracker: web?.page.wsTracker, dialogs: web?.page.dialogs, vars: new Map() };
    for (const action of problems.length ? [] : actions) {
      const type = action.type || action.action;
      ctx.step++;
      if (Date.now() > deadline) { problems.push(`Ran out of time (${timeoutMs}ms) before step ${ctx.step} (${type})`); break; }
      onStep(`Action: ${type} ${action.name || action.selector || action.automationId || action.key || action.text || ""}`.trim());
      const step = { ...action, type };
      let r;
      try {
        if (isWebAction(step)) {
          r = web ? await runAction(web.cdp, step, artifactsDir, Number(step.timeoutMs ?? ctx.stepTimeoutMs), webCtx)
            : { action: type, ok: false, error: `'${type}' with a CSS selector needs an Electron or WebView app; use name, text or automationId here` };
        } else r = await runNativeAction(host, step, ctx);
      } catch (err) {
        r = { action: type, ok: false, error: err.message };
      }
      if (type === "screenshot") r = await compareWithBaseline(r, step, () => runNativeAction(host, step, ctx));
      results.push(r);
      if (r.path) artifacts.push(r.path);
      if (r.diffPath) artifacts.push(r.diffPath);
      if (!r.ok && action.optional) { r.optional = true; continue; }
      if (!r.ok) { problems.push(`Step ${ctx.step} (${type}) failed: ${r.error}`); break; }
    }

    onStep("Inspecting windows, dialogs, sound and output");
    let st = await host.send("state");
    let shot = null;
    let tree = null;
    if (st.windows.some((w) => w.visible && w.rect[2] > 40)) {
      const file = path.join(artifactsDir, "screenshot.png");
      shot = await host.send("screenshot", { path: file });
      if (shot.ok !== false) artifacts.push(file);
      if (st.windows.filter((w) => w.visible && w.rect[2] > 40).length > 1) {
        const all = path.join(artifactsDir, "all-windows.png");
        if ((await host.send("screenshot", { path: all, all: true })).ok !== false) artifacts.push(all);
      }
      if (!st.notResponding) {
        tree = await host.send("tree", { maxNodes: 800, timeoutMs: 10000 }).catch(() => null);
        if (tree?.windows) {
          const file2 = path.join(artifactsDir, "ui-tree.json");
          fs.writeFileSync(file2, JSON.stringify(tree.windows, null, 2));
          artifacts.push(file2);
        }
      }
      if (shot.blank && web) {
        const s = await web.cdp.send("Page.captureScreenshot", { format: "png" }).catch(() => null);
        if (s) { fs.writeFileSync(file, Buffer.from(s.data, "base64")); shot = { ...shot, blank: false, method: "devtools" }; }
      }
      if (shot.blank) {
        // With readable controls the window clearly works, and only its picture is missing.
        const readable = tree?.windows && countNamed(tree.windows) > 0;
        (allowBlank || readable ? warnings : problems).push("The window's content came out as one flat colour. Either the app really drew nothing, or it uses an old Direct3D 9 / blit-model Direct3D 11 swap chain, which Windows discards for windows that are not displayed. The picture proves nothing here: rely on the UI tree, the log, or the engine's own screenshot function. If an empty window is intended, pass --allow-blank.");
      }
    }

    // Text drawn by the app itself: lets an agent read a game's screen, and spots in-game error consoles.
    const screenText = shot && shot.ok !== false && !shot.blank ? (await host.send("look", { text: true }).catch(() => null))?.lines?.map((l) => l.text) : undefined;
    const onScreen = (screenText || []).filter((t) => /\b(exception|unhandled|fatal|script error|traceback|error:|has crashed)\b/i.test(t));
    if (onScreen.length) warnings.push(`The app shows what looks like an error on screen: ${onScreen.slice(0, 3).join(" / ").slice(0, 300)}`);

    st = await host.send("state");
    for (const d of st.dialogs || []) {
      (ERROR_DIALOG.test(`${d.title} ${d.text}`) ? problems : warnings).push(`Dialog shown: "${d.title}": ${scrubSensitiveText(d.text)}`);
    }
    if (st.notResponding || st.maxNotRespondingMs > 0) problems.push(`Window stopped responding (about ${Math.round((st.maxNotRespondingMs || 5000) / 1000)}s)`);
    if (st.exited && !ctx.exitExpected && firstWindow && !firstWindow.exited && !(st.exitCode === 0 && (st.processCount > 0 || results.some((r) => r.action === "closeWindow")))) {
      problems.push(`App exited on its own during the test (exit code ${describeExit(st.exitCode)})`);
    }
    if (noWindow && !st.exited) {
      const done = await waitUntil(async () => { const x = await host.send("state"); return x.exited ? x : null; }, left(timeoutMs || 3_600_000), 100);
      if (!done) problems.push(`Still running after ${timeoutMs}ms`);
      else if (done.exitCode !== 0) problems.push(`Exit code ${describeExit(done.exitCode)}`);
    }

    // Closing is part of using an app: a hang or crash on exit is a bug people hit every day.
    let close = null;
    if (!st.exited && !noWindow && !keepOpen && !problems.length) {
      onStep("Closing the app the way a user would");
      const t0 = Date.now();
      await host.send("window", { op: "close" }).catch(() => {});
      const done = await waitUntil(async () => { const x = await host.send("state"); return x.exited ? x : null; }, left(5000), 80);
      close = { closed: Boolean(done), exitCode: done?.exitCode ?? null, ms: Date.now() - t0 };
      if (done && done.exitCode !== 0) problems.push(`App closed with an error (exit code ${describeExit(done.exitCode)})`);
      if (!done) warnings.push("The app did not exit within 5s of its window being closed. It may be asking a question, or staying in the tray by design.");
    }

    const issues = findLogIssues(logs(), ignoreLog);
    for (const i of issues.slice(0, 20)) problems.push(`Output: ${scrubSensitiveText(i)}`);
    if (web) {
      for (const e of web.page.exceptions.slice(0, 10)) problems.push(`Page exception: ${e.text}`);
      for (const e of web.page.consoleErrors.slice(0, 10)) problems.push(`Console error: ${e.text}`);
      for (const n of web.page.networkFailures.slice(0, 10)) problems.push(`Request failed: ${n.status || n.errorText} ${n.url}`);
    }
    for (const b of st.blockedLaunches || []) warnings.push(`The app opened a web link; it was not allowed to pop up your browser: ${scrubSensitiveText(b.commandLine || b.image)}`);
    const unnamed = tree?.windows ? findUnnamedControls(tree.windows) : [];
    if (unnamed.length) warnings.push(`${unnamed.length} control(s) have no accessible name (screen readers and tests cannot identify them)`);

    const performance = { firstWindowMs: windowMs, cpuMs: st.cpuMs, privateBytes: st.privateBytes, handles: st.handles, gdiObjects: st.gdiObjects, growth: { privateBytes: st.privateBytes - baseline.privateBytes, handles: st.handles - baseline.handles, gdiObjects: st.gdiObjects - baseline.gdiObjects } };
    return await finish({
      ok: problems.length === 0, kind: plan.kind, windows: st.windows, dialogs: st.dialogs, performance, close, unnamedControls: unnamed, screenText,
      audioTelemetry: st.audio, childProcesses: st.childProcesses, linksIntercepted: st.blockedLaunches, exitCode: st.exitCode,
      ...(shot?.ok !== false && shot ? { screenshotPath: path.join(artifactsDir, "screenshot.png"), screenshot: { width: shot.width, height: shot.height, blank: shot.blank, method: shot.method } } : {}),
      ...(web ? { web: { consoleErrors: web.page.consoleErrors, exceptions: web.page.exceptions, networkFailures: web.page.networkFailures, fps: webCtx.fpsSamples } } : {}),
    });
  } catch (err) {
    return await finish({ ok: false, summary: `Error: ${err.message}`, problems: [err.message] });
  } finally {
    web?.cdp.close();
    host?.kill();
    guard?.restore();
    removeDirSafe(work);
  }

  async function finish(r) {
    web?.cdp.close();
    if (host) end = await host.quit();
    if (guard) {
      const back = guard.restore();
      guard = null;
      if (back.errors.length) warnings.push(`Could not put back every saved file (${back.errors[0]}). Backups are in ${back.backupKeptAt}`);
    }
    const leaked = end.leakedWindows || [];
    if (leaked.length) problems.push(`Isolation broken: window(s) reached the user's desktop: ${leaked.join(", ")}`);
    const isolation = {
      ...(end.isolation || { method: "private-desktop" }),
      leakedWindows: leaked, leakCheckRan: end.leakCheck !== false,
      clipboard: end.clipboard || null, displayModeResets: end.displayModeResets ?? 0, systemSoundsSilenced: end.systemSoundsSilenced ?? null, pointerLocksUndone: end.pointerLocksUndone ?? 0, muteStatesRestored: end.muteStatesRestored ?? 0, remainingProcesses: end.remainingProcesses ?? 0,
    };
    const out = scrubSensitiveText(readLog(stdout));
    const err = scrubSensitiveText(readLog(stderr));
    for (const [file, text] of [[stdout, out], [stderr, err]]) if (fs.existsSync(file)) fs.writeFileSync(file, text);
    const all = r.problems || problems;
    const ok = r.ok && leaked.length === 0;
    return {
      adapter: "app", target: spec.command, muted: isolation.muted ?? true, hidden: isolation.hidden ?? leaked.length === 0, durationMs: Date.now() - started,
      actions: results, warnings, artifacts: artifacts.filter((f) => fs.existsSync(f)), stdout: out.slice(-16000), stderr: err.slice(-16000), isolation,
      ...r, ok, problems: all,
      summary: r.summary || (ok
        ? `App ran cleanly in the background (${results.length} step(s), window in ${r.performance?.firstWindowMs}ms${r.audioTelemetry?.producedAudio ? ", sound played but muted" : ""})${warnings.length ? `, ${warnings.length} warning(s)` : ""}.`
        : `${all.length} problem(s): ${all[0] || "unknown"}`),
    };
  }
}
