import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureDir, killProcessTree, scrubSensitiveText, findExecutableOnPath, createTempDir, removeDirSafe, sleep } from "./utils.mjs";
import { startProcessAudioMuter } from "./audio-mute.mjs";
import { hostSupport, startHost } from "./native/index.mjs";
import { buildWindowsCommandLine } from "./native/windows.mjs";

const ALSA_NULL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "linux", "alsa-null.conf");

/**
 * Silent environment variables applied to any child process so engines/frameworks
 * (SDL, Pygame, Qt, Electron, PulseAudio, ALSA) stay quiet and offscreen where supported.
 */
export function buildSilentEnv(baseEnv = process.env, { isolated = false } = {}) {
  const env = {
    ...baseEnv,
    GHOST_TEST_ACTIVE: "1",
    // Audio suppression for common cross-platform frameworks
    SDL_AUDIODRIVER: baseEnv.SDL_AUDIODRIVER || "dummy", // SDL2, pygame
    SDL_AUDIO_DRIVER: baseEnv.SDL_AUDIO_DRIVER || "dummy", // SDL3
    ALSOFT_DRIVERS: baseEnv.ALSOFT_DRIVERS || "null", // OpenAL Soft
    PYGAME_HIDE_SUPPORT_PROMPT: "1",
    MPLBACKEND: baseEnv.MPLBACKEND || "Agg",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
    CI: baseEnv.CI || "1",
    NO_COLOR: "1",
  };
  if (process.platform === "linux") env.ALSA_CONFIG_PATH = baseEnv.ALSA_CONFIG_PATH || ALSA_NULL;
  // With a private desktop, Qt can use its real renderer because its windows are already out of sight.
  if (!isolated && !baseEnv.QT_QPA_PLATFORM) env.QT_QPA_PLATFORM = "offscreen";
  return env;
}

const MAX_LOG_BYTES = 2_000_000;

/**
 * Runs a command on the private desktop, so even a program that opens windows, dialogs or sound stays
 * out of the user's way. Also records any dialog and, on failure, a picture of what was on that desktop.
 */
async function runIsolated({ command, args, cwd, timeoutMs, idleTimeoutMs, artifactsDir, shell, env, input, stopOnWindow }) {
  const work = createTempDir("ghost-test-exec-");
  const files = [path.join(work, "out"), path.join(work, "err")];
  const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
  const tail = (f) => {
    const n = size(f);
    if (!n) return { text: "", cut: false };
    const len = Math.min(n, MAX_LOG_BYTES);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(f, "r");
    try { fs.readSync(fd, buf, 0, len, n - len); } finally { fs.closeSync(fd); }
    return { text: buf.toString("utf8"), cut: n > len };
  };
  let host = null;
  let launchedOk = false;
  try {
    const stdin = input == null ? undefined : path.join(work, "in");
    if (stdin) fs.writeFileSync(stdin, input);
    host = await startHost({ clipboard: "protect" });
    const start = Date.now();
    const launched = await host.send("launch", {
      command, args, commandLine: process.platform === "win32" ? buildWindowsCommandLine(command, args, { shell }) : undefined,
      cwd, env, stdin, stdout: files[0], stderr: files[1], mute: true, blockBrowsers: true, uiLimits: 0,
    });
    if (launched.ok === false) return { startError: launched.error };
    launchedOk = true;
    let timedOut = false;
    let idleTimedOut = false;
    let seen = 0;
    let quietSince = Date.now();
    let st;
    for (;;) {
      st = await host.send("poll");
      if (st.exited) break;
      const now = Date.now();
      // Dialogs are small and belong to a command's result; a real window means this is an app.
      if (stopOnWindow && (await host.send("windows")).windows?.some((w) => w.visible && !w.minimized && w.class !== "#32770" && w.rect[2] >= 200 && w.rect[3] >= 120)) { await host.quit(); return { openedWindow: true }; }
      const bytes = size(files[0]) + size(files[1]);
      if (bytes !== seen) { seen = bytes; quietSince = now; }
      if (idleTimeoutMs > 0 && now - quietSince >= idleTimeoutMs) { timedOut = true; idleTimedOut = true; break; }
      if (timeoutMs > 0 && now - start >= timeoutMs) { timedOut = true; break; }
      await sleep(now - start < 2000 ? 30 : 100);
    }
    const durationMs = Date.now() - start;
    const full = await host.send("state").catch(() => ({}));
    const artifacts = [];
    if (artifactsDir && (timedOut || st.exitCode !== 0) && (full.windows || []).some((w) => w.visible && w.rect[2] > 40)) {
      ensureDir(artifactsDir);
      const shot = path.join(artifactsDir, "windows-at-failure.png");
      if ((await host.send("screenshot", { all: true, path: shot }).catch(() => ({ ok: false }))).ok !== false) artifacts.push(shot);
    }
    const end = await host.quit();
    const [out, err] = files.map(tail);
    return {
      code: st.exited ? st.exitCode : null, timedOut, idleTimedOut, durationMs, artifacts,
      stdout: out.text, stderr: err.text, stdoutTruncated: out.cut, stderrTruncated: err.cut,
      dialogs: full.dialogs || [], audio: full.audio || null, linksIntercepted: full.blockedLaunches || [],
      isolation: { method: "private-desktop", ...(end.isolation || {}), leakedWindows: end.leakedWindows || [], clipboard: end.clipboard || null, systemSoundsSilenced: end.systemSoundsSilenced ?? null, pointerLocksUndone: end.pointerLocksUndone ?? 0, remainingProcesses: end.remainingProcesses ?? 0 },
    };
  } catch (err) {
    err.beforeLaunch = !launchedOk;
    throw err;
  } finally {
    host?.kill();
    removeDirSafe(work);
  }
}

/** Finds "GHOST_EVENT: {...}" milestone lines printed by custom test scripts. */
function parseGhostEvents(text) {
  const events = [];
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf("GHOST_EVENT:");
    if (idx === -1) continue;
    try { events.push(JSON.parse(line.slice(idx + "GHOST_EVENT:".length).trim())); } catch { /* malformed event line */ }
  }
  return events;
}

const REPORT_TEXT_LIMIT = 16_000;

/**
 * Runs a command silently. On Windows and Linux it runs on a private desktop; elsewhere, or if that is
 * not possible, as a hidden process with muting. The report's `isolation` field says which one happened.
 */
export async function runSilentCommand(options) {
  const { command, args = [], cwd = process.cwd(), timeoutMs = 60000, idleTimeoutMs = 0, artifactsDir, shell = false, adapter = "exec", input, stopOnWindow = false } = options;
  const support = process.platform === "darwin" ? { available: false, reason: "commands run as hidden processes on macOS" } : hostSupport();
  if (!support.available) return { ...(await runHiddenProcess(options)), isolation: { method: "hidden-process", reason: support.reason } };

  const env = buildSilentEnv(process.env, { isolated: true });
  if (artifactsDir) env.GHOST_TEST_ARTIFACTS_DIR = artifactsDir;
  let r;
  try {
    r = await runIsolated({ command, args, cwd, timeoutMs: Number(timeoutMs) || 0, idleTimeoutMs: Number(idleTimeoutMs) || 0, artifactsDir, shell, env, input, stopOnWindow });
  } catch (err) {
    // Nothing ran yet, so the plain method can still do the job.
    if (support.verified === false && err.beforeLaunch) return { ...(await runHiddenProcess(options)), isolation: { method: "hidden-process", reason: err.message } };
    r = { startError: `Isolation engine error: ${err.message}` };
  }
  const base = { adapter, command, args, muted: true, hidden: true, audioMuterActive: true, audioMuteMode: process.platform === "win32" ? "windows-session-mute-from-launch" : "private-null-sink" };
  if (r.openedWindow) return { ok: false, openedWindow: true, adapter, artifacts: [], summary: "The program opened a window" };
  if (r.startError) {
    return { ...base, ok: false, exitCode: null, timedOut: false, durationMs: 0, stdout: "", stderr: r.startError, artifacts: [], customEvents: [], summary: `Process error: ${r.startError}` };
  }
  const stdout = scrubSensitiveText(r.stdout);
  const stderr = scrubSensitiveText(r.stderr);
  const customEvents = parseGhostEvents(stdout);
  const artifacts = [...r.artifacts];
  if (artifactsDir) {
    ensureDir(artifactsDir);
    const logPath = path.join(artifactsDir, "output.log");
    fs.writeFileSync(logPath, `COMMAND: ${scrubSensitiveText(`${command} ${args.join(" ")}`)}\nCWD: ${cwd}\nEXIT: ${r.code}\nTIMEOUT: ${r.timedOut}\nIDLE_TIMEOUT: ${r.idleTimedOut}\nDURATION_MS: ${r.durationMs}\nTRUNCATED_LOG: ${r.stdoutTruncated || r.stderrTruncated}\n\n--- STDOUT ---\n${stdout}\n\n--- STDERR ---\n${stderr}\n`, "utf8");
    artifacts.unshift(logPath);
  }
  const ok = r.code === 0;
  const dialogNote = r.dialogs.length ? `, dialog shown: "${r.dialogs[0].title}: ${scrubSensitiveText(r.dialogs[0].text)}"` : "";
  return {
    ...base, ok, exitCode: r.code, timedOut: r.timedOut, timedOutGracefully: r.timedOut && ok, idleTimedOut: r.idleTimedOut, durationMs: r.durationMs,
    // The end of a log is where failures are, so that is the part kept when it is long.
    stdout: stdout.slice(-REPORT_TEXT_LIMIT), stderr: stderr.slice(-REPORT_TEXT_LIMIT),
    stdoutTruncated: r.stdoutTruncated || stdout.length > REPORT_TEXT_LIMIT, stderrTruncated: r.stderrTruncated || stderr.length > REPORT_TEXT_LIMIT,
    artifacts, customEvents, dialogs: r.dialogs, linksIntercepted: r.linksIntercepted, audioTelemetry: r.audio, isolation: r.isolation,
    ...(r.artifacts[0] ? { screenshotPath: r.artifacts[0] } : {}),
    summary: r.timedOut
      ? (r.idleTimedOut ? `Idle-timed out after ${idleTimeoutMs}ms without output (process tree terminated)` : `Timed out after ${timeoutMs}ms (process tree terminated)`) + dialogNote
      : ok ? `Exited 0 in ${r.durationMs}ms (invisible & muted)${customEvents.length ? `, ${customEvents.length} event(s)` : ""}` : `Exited with code ${r.code} in ${r.durationMs}ms${dialogNote}`,
  };
}

/**
 * Runs a command silently with windowsHide: true, captured stdout/stderr, and timeout.
 */
function runHiddenProcess({
  input,
  command,
  args = [],
  cwd = process.cwd(),
  timeoutMs = 60000,
  idleTimeoutMs = 0,
  artifactsDir,
  shell = false,
  adapter = "exec",
}) {
  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let idleTimedOut = false;
    let settled = false;

    const childEnv = buildSilentEnv();
    if (artifactsDir) {
      childEnv.GHOST_TEST_ARTIFACTS_DIR = artifactsDir;
    }

    let child;
    try {
      const spawnOpts = {
        cwd,
        env: childEnv,
        stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"],
        windowsHide: true,
        shell,
        detached: process.platform !== "win32", // own process group, so a timeout ends children too
      };
      if (shell && args.length > 0) {
        // Avoid Node DEP0190 warning (passing args array with shell: true)
        const quoteArg = (a) => {
          const s = String(a);
          if (!/[\s"&|<>^()%]/.test(s)) return s;
          return `"${s.replace(/"/g, process.platform === "win32" ? '""' : '\\"')}"`;
        };
        const cmdLine = [quoteArg(command), ...args.map(quoteArg)].join(" ");
        child = spawn(cmdLine, spawnOpts);
      } else {
        child = spawn(command, args, spawnOpts);
      }
    } catch (err) {
      resolve({
        ok: false,
        adapter,
        command,
        args,
        exitCode: null,
        timedOut: false,
        durationMs: Date.now() - start,
        stdout: "",
        stderr: String(err.message || err),
        muted: true,
        hidden: true,
        artifacts: [],
        summary: `Failed to start command: ${err.message || err}`,
      });
      return;
    }

    if (process.platform !== "win32") child.ghostGroup = true;
    let audioMuter = { active: false, mode: "env-only", stop: () => {} };
    if (child?.pid) {
      audioMuter = startProcessAudioMuter(child.pid, { enabled: true });
    }

    const safeTimeoutMs = Number(timeoutMs);
    const safeIdleMs = Math.max(0, Number(idleTimeoutMs) || 0);
    let timer = null;
    let idleTimer = null;

    const clearAllTimers = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };

    if (Number.isFinite(safeTimeoutMs) && safeTimeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTree(child, 1500).catch(() => {});
      }, safeTimeoutMs);
    }

    const resetIdleTimer = () => {
      if (safeIdleMs <= 0 || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled) return;
        idleTimedOut = true;
        timedOut = true;
        killProcessTree(child, 1500).catch(() => {});
      }, safeIdleMs);
    };
    resetIdleTimer();

    const MAX_LOG_CHARS = 2_000_000;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    if (input != null) { child.stdin?.on("error", () => {}); child.stdin?.end(input); }
    child.stdout?.on("data", (chunk) => {
      resetIdleTimer();
      stdout += chunk.toString("utf8");
      if (stdout.length > MAX_LOG_CHARS) {
        stdout = stdout.slice(-MAX_LOG_CHARS);
        stdoutTruncated = true;
      }
    });
    child.stderr?.on("data", (chunk) => {
      resetIdleTimer();
      stderr += chunk.toString("utf8");
      if (stderr.length > MAX_LOG_CHARS) {
        stderr = stderr.slice(-MAX_LOG_CHARS);
        stderrTruncated = true;
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      audioMuter.stop();
      resolve({
        ok: false,
        adapter,
        command,
        args,
        exitCode: null,
        timedOut,
        idleTimedOut,
        durationMs: Date.now() - start,
        stdout: scrubSensitiveText(stdout.slice(0, REPORT_TEXT_LIMIT)),
        stderr: scrubSensitiveText(`${stderr}\n${err.message || err}`.trim().slice(0, REPORT_TEXT_LIMIT)),
        muted: true,
        hidden: true,
        artifacts: [],
        customEvents: [],
        summary: `Process error: ${err.message || err}`,
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      audioMuter.stop();
      const durationMs = Date.now() - start;
      const safeStdout = scrubSensitiveText(stdout);
      const safeStderr = scrubSensitiveText(stderr);

      const customEvents = parseGhostEvents(safeStdout);

      const artifacts = [];
      if (artifactsDir) {
        ensureDir(artifactsDir);
        const logPath = path.join(artifactsDir, "output.log");
        fs.writeFileSync(
          logPath,
          `COMMAND: ${scrubSensitiveText(`${command} ${args.join(" ")}`)}\nCWD: ${cwd}\nEXIT: ${code}\nTIMEOUT: ${timedOut}\nIDLE_TIMEOUT: ${idleTimedOut}\nDURATION_MS: ${durationMs}\nTRUNCATED_LOG: ${stdoutTruncated || stderrTruncated}\n\n--- STDOUT ---\n${safeStdout}\n\n--- STDERR ---\n${safeStderr}\n`,
          "utf8"
        );
        artifacts.push(logPath);
      }

      // Fix Windows timeout exit-race: if the process finished cleanly with exitCode 0
      // before being killed, treat it as a pass and record timedOutGracefully honestly.
      const timedOutGracefully = timedOut && code === 0;
      const ok = code === 0;
      resolve({
        ok,
        adapter,
        command,
        args,
        exitCode: code,
        timedOut,
        timedOutGracefully,
        idleTimedOut,
        durationMs,
        stdout: safeStdout.slice(0, REPORT_TEXT_LIMIT),
        stderr: safeStderr.slice(0, REPORT_TEXT_LIMIT),
        stdoutTruncated: stdoutTruncated || safeStdout.length > REPORT_TEXT_LIMIT,
        stderrTruncated: stderrTruncated || safeStderr.length > REPORT_TEXT_LIMIT,
        muted: true,
        audioMuteMode: audioMuter.mode,
        audioMuterActive: audioMuter.active,
        hidden: true,
        artifacts,
        customEvents,
        summary: timedOutGracefully
          ? `Exited 0 in ${durationMs}ms (finished during timeout grace period)`
          : timedOut
            ? idleTimedOut
              ? `Idle-timed out after ${safeIdleMs}ms without output (process tree terminated)`
              : `Timed out after ${safeTimeoutMs}ms (process tree terminated)`
            : ok
              ? `Exited 0 in ${durationMs}ms (hidden & silent env)` +
                (customEvents.length ? `, ${customEvents.length} event(s)` : "")
              : `Exited with code ${code} in ${durationMs}ms`,
      });
    });
  });
}

/**
 * Generates an offscreen screenshot capture script for Godot 4 (SceneTree script).
 */
export function buildGodotScreenshotScript(outputPngPath = "ghost-screenshot.png", waitFrames = 5) {
  const safeOut = String(outputPngPath).replace(/\\/g, "/").replace(/"/g, '\\"');
  return `extends SceneTree
var _frames := 0
func _process(_delta):
\t_frames += 1
\tif _frames >= ${Math.max(1, Number(waitFrames) || 5)}:
\t\tvar img = root.get_viewport().get_texture().get_image()
\t\tif img != null:
\t\t\timg.save_png("${safeOut}")
\t\tquit(0)
`;
}

/**
 * Generates an offscreen camera -> RenderTexture -> Texture2D PNG capture snippet for Unity.
 */
export function buildUnityScreenshotScript(outputPngPath = "ghost-screenshot.png") {
  const safeOut = String(outputPngPath).replace(/\\/g, "/").replace(/"/g, '\\"');
  return `using System.IO;
using UnityEngine;
using UnityEditor;

public static class GhostTestCapture {
    public static void Capture() {
        var cam = Camera.main ?? Object.FindObjectOfType<Camera>();
        if (cam == null) { Debug.LogError("No Camera found"); EditorApplication.Exit(2); return; }
        int w = 1280, h = 720;
        var rt = new RenderTexture(w, h, 24);
        var prev = cam.targetTexture;
        cam.targetTexture = rt;
        cam.Render();
        RenderTexture.active = rt;
        var tex = new Texture2D(w, h, TextureFormat.RGB24, false);
        tex.ReadPixels(new Rect(0, 0, w, h), 0, 0);
        tex.Apply();
        cam.targetTexture = prev;
        RenderTexture.active = null;
        File.WriteAllBytes("${safeOut}", tex.EncodeToPNG());
        Object.DestroyImmediate(rt);
        Object.DestroyImmediate(tex);
        EditorApplication.Exit(0);
    }
}
`;
}

/**
 * Generates exact, copy-pasteable silent test plans for game engines and other stacks.
 */
export function buildEnginePlan(detection) {
  const xvfb = process.platform === "linux" ? findExecutableOnPath(["xvfb-run"]) : null;
  const wrapXvfb = (cmd) => (xvfb ? ["xvfb-run", "-a", ...cmd] : cmd);

  switch (detection.type) {
    case "godot":
      return {
        type: "godot",
        available: detection.engineFound,
        binary: detection.enginePath || process.env.GHOST_TEST_GODOT || "godot",
        xvfbAvailable: Boolean(xvfb),
        checkCommand: [
          detection.enginePath || "godot",
          "--headless",
          "--audio-driver",
          "Dummy",
          "--path",
          detection.target,
          "--quit",
        ],
        offscreenScreenshotCommand: wrapXvfb([
          detection.enginePath || "godot",
          "--audio-driver",
          "Dummy",
          "--position",
          "-32000,-32000",
          "--path",
          detection.target,
          "--script",
          "res://.ghost-test-capture.gd",
        ]),
        testCommandNote:
          "For logic tests use --headless (add -s addons/gut/gut_cmdln.gd -gexit for GUT). For rendered screenshots drop --headless, move offscreen (--position -32000,-32000), and run buildGodotScreenshotScript().",
        honestLimitation:
          "Godot --headless skips creating a framebuffer. Use offscreenScreenshotCommand (plus xvfb-run on Linux) to capture real PNG screenshots without popping a window over the user.",
      };

    case "unity":
      return {
        type: "unity",
        available: detection.engineFound,
        binary: detection.enginePath || process.env.GHOST_TEST_UNITY || "Unity",
        xvfbAvailable: Boolean(xvfb),
        checkCommand: [
          detection.enginePath || "Unity",
          "-batchmode",
          "-nographics",
          "-noaudio",
          "-quit",
          "-projectPath",
          detection.target,
          "-logFile",
          "-",
        ],
        offscreenScreenshotCommand: wrapXvfb([
          detection.enginePath || "Unity",
          "-batchmode",
          "-noaudio",
          "-projectPath",
          detection.target,
          "-executeMethod",
          "GhostTestCapture.Capture",
          "-logFile",
          "-",
        ]),
        testCommandNote:
          "For Unity Test Framework: add -runTests -testPlatform EditMode (or PlayMode) -testResults results.xml. For PNG screenshots drop -nographics and invoke GhostTestCapture.Capture (buildUnityScreenshotScript()).",
        honestLimitation:
          "-nographics disables GPU rendering completely. Use offscreenScreenshotCommand (RenderTexture -> ReadPixels -> PNG) with xvfb-run on Linux to capture rendered screenshots.",
      };

    case "unreal":
      return {
        type: "unreal",
        available: detection.engineFound,
        binary: detection.enginePath || process.env.GHOST_TEST_UNREAL || "UnrealEditor-Cmd",
        xvfbAvailable: Boolean(xvfb),
        checkCommand: [
          detection.enginePath || "UnrealEditor-Cmd",
          detection.target,
          "-nullrhi",
          "-nosound",
          "-unattended",
          "-nop4",
          "-stdout",
          "-FullStdOutLogOutput",
          "-ExecCmds=Automation RunTests Project; Quit",
        ],
        offscreenScreenshotCommand: wrapXvfb([
          detection.enginePath || "UnrealEditor-Cmd",
          detection.target,
          "-RenderOffScreen",
          "-nosound",
          "-unattended",
          "-nop4",
          "-stdout",
          "-FullStdOutLogOutput",
          "-ExecCmds=HighResShot 1280x720; Quit",
        ]),
        testCommandNote:
          "Use -nullrhi for fast logic/automation runs, or offscreenScreenshotCommand (-RenderOffScreen) to render frames offscreen with GPU drivers.",
        honestLimitation:
          "-nullrhi skips rendering. -RenderOffScreen initializes the GPU without showing a window on top of the user's screen, though it still requires GPU drivers.",
      };

    case "python-script":
    case "python-project": {
      const py = process.platform === "win32" ? "python" : "python3";
      return {
        type: detection.type,
        available: detection.engineFound !== false,
        binary: py,
        checkCommand:
          detection.type === "python-script"
            ? [py, detection.target]
            : [py, "-m", "pytest"],
        testCommandNote:
          "Uses SDL_AUDIODRIVER=dummy, QT_QPA_PLATFORM=offscreen, MPLBACKEND=Agg, and windowsHide: true.",
        honestLimitation:
          "Pygame/Tkinter/Qt windows stay hidden/offscreen via env vars where the library honors them. Native Win32/Cocoa audio APIs called directly may still need OS-level muting.",
      };
    }

    case "node-script":
    case "node-project":
      return {
        type: detection.type,
        available: true,
        binary: "node",
        checkCommand:
          detection.type === "node-script"
            ? ["node", detection.target]
            : ["npm", "test"],
        testCommandNote: "Runs hidden with stdio captured and GHOST_TEST_ACTIVE=1.",
        honestLimitation: "Console output and exit codes are captured silently with no popups.",
      };

    case "unsupported":
    case "web-server":
    case "agent-skill":
    case "browser-extension":
    case "editor-extension":
      return { type: detection.type, available: true, binary: detection.editor || null, checkCommand: null, testCommandNote: detection.notes, honestLimitation: null };

    case "game-mod":
      return {
        type: detection.type, available: true, binary: null, checkCommand: null,
        testCommandNote: `ghost-test test "${detection.target}"${detection.mod?.appId || detection.mod?.run ? "" : " --game <folder or program>"} --actions steps.json`,
        honestLimitation: detection.mod?.staticOnly || null,
      };

    case "desktop-app":
      return {
        type: detection.type,
        available: Boolean(detection.app),
        binary: detection.app?.command || null,
        checkCommand: detection.app ? [detection.app.command, ...detection.app.args] : null,
        buildCommand: detection.buildCommand,
        testCommandNote: "Runs the real app out of sight. Drive it with --actions (click, fill, press, drag, screenshot, expectText, audioStats...).",
        honestLimitation: null,
      };

    default:
      return {
        type: detection.type,
        available: detection.type !== "missing",
        binary: null,
        checkCommand: null,
        testCommandNote: "Use `ghost-test exec -- <command>` to run any build/test tool silently.",
        honestLimitation:
          "On macOS, exec runs as a normal hidden process: a program that opens its own windows would show them. Use 'ghost-test app -- <command>' for those.",
      };
  }
}
