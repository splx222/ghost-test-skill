import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ensureDir, killProcessTree, scrubSensitiveText, findExecutableOnPath } from "./utils.mjs";
import { startProcessAudioMuter } from "./audio-mute.mjs";

/**
 * Silent environment variables applied to any child process so engines/frameworks
 * (SDL, Pygame, Qt, Electron, PulseAudio, ALSA) stay quiet and offscreen where supported.
 */
export function buildSilentEnv(baseEnv = process.env) {
  return {
    ...baseEnv,
    GHOST_TEST_ACTIVE: "1",
    // Audio suppression for common cross-platform frameworks
    SDL_AUDIODRIVER: baseEnv.SDL_AUDIODRIVER || "dummy",
    PYGAME_HIDE_SUPPORT_PROMPT: "1",
    ALSA_CONFIG_PATH: baseEnv.ALSA_CONFIG_PATH || "",
    PULSE_SINK: baseEnv.PULSE_SINK || "null",
    // Headless / offscreen GUI hints
    QT_QPA_PLATFORM: baseEnv.QT_QPA_PLATFORM || "offscreen",
    MPLBACKEND: baseEnv.MPLBACKEND || "Agg",
    ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
    CI: baseEnv.CI || "1",
    NO_COLOR: "1",
  };
}

/**
 * Runs a command silently with windowsHide: true, captured stdout/stderr, and timeout.
 */
export function runSilentCommand({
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
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell,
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
    const REPORT_TEXT_LIMIT = 16_000;
    let stdoutTruncated = false;
    let stderrTruncated = false;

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

      // Parse structured GHOST_EVENT: {...} milestone lines emitted by custom test scripts
      const customEvents = [];
      for (const line of safeStdout.split(/\r?\n/)) {
        const idx = line.indexOf("GHOST_EVENT:");
        if (idx === -1) continue;
        const jsonStr = line.slice(idx + "GHOST_EVENT:".length).trim();
        if (!jsonStr) continue;
        try {
          customEvents.push(JSON.parse(jsonStr));
        } catch {
          // ignore malformed event line
        }
      }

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
    case "electron-app":
      return {
        type: detection.type,
        available: true,
        binary: "node",
        checkCommand:
          detection.type === "node-script"
            ? ["node", detection.target]
            : ["npm", "test"],
        testCommandNote:
          detection.type === "electron-app"
            ? "For Electron UI checks, pass --mute-audio and drive via Playwright/CDP against a hidden window."
            : "Runs hidden with stdio captured and GHOST_TEST_ACTIVE=1.",
        honestLimitation: "Console output and exit codes are captured silently with no popups.",
      };

    default:
      return {
        type: detection.type,
        available: detection.type !== "missing",
        binary: null,
        checkCommand: null,
        testCommandNote: "Use `ghost-test exec -- <command>` to run any build/test tool silently.",
        honestLimitation:
          "Arbitrary GUI executables on Windows/macOS may create windows or emit audio unless launched with their own headless/mute flags.",
      };
  }
}
