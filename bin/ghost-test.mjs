#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { StatusManager, readStatus, formatStatusBanner, getStateDir } from "../src/status.mjs";
import { startCornerIndicator } from "../src/indicator.mjs";
import { detectProject } from "../src/detect.mjs";
import { runBrowserTest } from "../src/browser.mjs";
import { runSilentCommand, buildEnginePlan } from "../src/engines.mjs";
import { runAppTest } from "../src/app.mjs";
import { runModTest, detectMod } from "../src/mods.mjs";
import { checkSkill, checkEditorExtension } from "../src/skill-check.mjs";
import { startDevServer } from "../src/dev-server.mjs";
import { findLogIssues } from "../src/log-issues.mjs";
import { runEditorExtension } from "../src/editor-extension.mjs";
import { runEngineProject } from "../src/run-target.mjs";
import { hostSupport } from "../src/native/index.mjs";
import { ensureDir, sleep, timestampId, findExecutableOnPath } from "../src/utils.mjs";

function parseIgnoreUrls(val) {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.flatMap((v) => String(v).split(",")).map((s) => s.trim()).filter(Boolean);
  }
  return String(val).split(",").map((s) => s.trim()).filter(Boolean);
}

const LIST_FLAGS = new Set(["ignore-url", "ignore-log", "install", "log", "saves"]); // may be repeated
const VALUE_FLAGS = new Set(["actions", "game", "ms", "out", "page", "timeout", "viewport", "wait", "bg-gpu-mode", "device-scale", "gpu-mode", "idle-timeout", "loaded-text", "measure-fps", "run-command", "serve", "url", "stdin", "input"]);

function parseArgs(argv) {
  const dashDashIdx = argv.indexOf("--");
  const mainArgs = dashDashIdx === -1 ? argv : argv.slice(0, dashDashIdx);
  const execArgs = dashDashIdx === -1 ? [] : argv.slice(dashDashIdx + 1);

  const positional = [];
  const flags = {};
  const boolFlags = new Set([
    "json",
    "summary",
    "global",
    "full-page",
    "no-indicator",
    "no-final-screenshot",
    "force-final-screenshot",
    "mobile",
    "spa",
    "coop-coep",
    "include-aborted",
    "help",
    "play",
    "headless-only",
    "allow-running",
    "allow-blank",
    "allow-clipboard",
    "keep-open",
    "no-build",
    "no-play",
    "no-baseline",
    "no-save-guard",
    "allow-anticheat",
    "terminal",
  ]);
  for (let i = 0; i < mainArgs.length; i++) {
    const token = mainArgs[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const eqIdx = key.indexOf("=");
      if (eqIdx !== -1) {
        const name = key.slice(0, eqIdx);
        const value = key.slice(eqIdx + 1);
        if (LIST_FLAGS.has(name)) {
          flags[name] = [...parseIgnoreUrls(flags[name]), ...parseIgnoreUrls(value)];
        } else {
          flags[name] = boolFlags.has(name) ? !/^(0|false|no|off)$/i.test(value) : value;
        }
      } else if (boolFlags.has(key)) {
        flags[key] = true;
      } else {
        const next = mainArgs[i + 1];
        if (next && !next.startsWith("--")) {
          if (LIST_FLAGS.has(key)) {
            flags[key] = [...parseIgnoreUrls(flags[key]), ...parseIgnoreUrls(next)];
          } else {
            flags[key] = next;
          }
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-h") {
      flags.help = true;
    } else {
      positional.push(token);
    }
  }
  // A mistyped option must not be ignored: the test would quietly check something else than was asked.
  const wrong = Object.keys(flags).filter((k) => !boolFlags.has(k) && !LIST_FLAGS.has(k) && !VALUE_FLAGS.has(k));
  return { positional, flags, execArgs, wrong, known: [...boolFlags, ...LIST_FLAGS, ...VALUE_FLAGS] };
}

function closest(word, options) {
  const d = (a, b) => { let row = [...Array(b.length + 1).keys()]; for (let i = 1; i <= a.length; i++) { const next = [i]; for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); row = next; } return row[b.length]; };
  const best = options.map((o) => [d(word, o), o]).sort((a, b) => a[0] - b[0])[0];
  return best[0] <= 3 ? best[1] : null;
}

function parseViewport(raw) {
  if (!raw || typeof raw !== "string") return { width: 1280, height: 720 };
  const m = raw.match(/^(\d+)x(\d+)$/i);
  if (!m) return { width: 1280, height: 720 };
  return { width: Number(m[1]), height: Number(m[2]) };
}

function expandActions(actions, baseDir, depth = 0, seen = new Set()) {
  if (!Array.isArray(actions)) return [];
  if (depth > 10) {
    throw new Error("Action include nesting exceeded maximum depth (10)");
  }
  const out = [];
  for (const act of actions) {
    if (act && typeof act === "object" && act.type === "include" && act.file) {
      const resolved = path.resolve(baseDir, String(act.file));
      if (seen.has(resolved)) {
        throw new Error(`Circular action include detected: ${resolved}`);
      }
      if (!fs.existsSync(resolved)) {
        throw new Error(`Included actions file not found: ${resolved}`);
      }
      const nested = JSON.parse(fs.readFileSync(resolved, "utf8"));
      if (!Array.isArray(nested)) {
        throw new Error(`Included actions file must contain a JSON array: ${resolved}`);
      }
      const nextSeen = new Set(seen);
      nextSeen.add(resolved);
      out.push(...expandActions(nested, path.dirname(resolved), depth + 1, nextSeen));
    } else {
      out.push(act);
    }
  }
  return out;
}

function resolveTimeoutMs(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function loadActions(file) {
  if (!file) return [];
  const actionsPath = path.resolve(file);
  const raw = JSON.parse(fs.readFileSync(actionsPath, "utf8").replace(/^\uFEFF/, ""));
  if (!Array.isArray(raw)) throw new Error(`Actions file must contain a JSON array: ${actionsPath}`);
  return expandActions(raw, path.dirname(actionsPath), 0, new Set([actionsPath]));
}

function appOptions(flags) {
  return {
    settleMs: Number(flags.wait ?? 1200),
    allowRunning: Boolean(flags["allow-running"]),
    allowBlank: Boolean(flags["allow-blank"]),
    keepOpen: Boolean(flags["keep-open"]),
    clipboard: flags["allow-clipboard"] ? "allow" : "protect",
    ignoreUrls: parseIgnoreUrls(flags["ignore-url"]),
    includeAborted: Boolean(flags["include-aborted"]),
    ignoreLog: parseIgnoreUrls(flags["ignore-log"]),
  };
}

function printHelp() {
  console.log(`ghost-test — Silent, non-disruptive testing runner for AI coding agents

Usage:
  ghost-test status [--json] [--global]
      Show whether ghost-test is currently ACTIVE or IDLE, plus last run info.

  ghost-test detect [path-or-url] [--json]
      Detect project type (HTML, web app, Godot, Unity, Unreal, Python, Node, etc.)
      and print the exact silent/headless testing strategy.

  ghost-test test [path-or-url] [options]
      Run a silent, muted, non-disruptive test pass against any supported target.
      Options:
        --viewport 1280x720   Browser viewport size
        --device-scale <n>    Device pixel ratio / DPR (default: 1)
        --mobile              Emulate mobile viewport & touch
        --full-page           Capture full-page screenshot (browser)
        --spa                 Enable SPA fallback (serve index.html for extensionless 404s)
        --coop-coep           Send COOP/COEP headers (SharedArrayBuffer / WASM threads)
        --ignore-url <pat>    Ignore matching failed network URLs (repeatable or comma-separated)
        --include-aborted     Count net::ERR_ABORTED cancellations as network failures
        --serve "<command>"   Start the project's own server first, test its page, then stop it
        --url <address>       The server's address, if it does not print it
        --page <url>          Another page of the server, or a page to try a browser extension on
        --run-command <a,b>   VS Code extensions: commands to run
        --actions <file.json> Run scripted browser actions (click, fill, wait, eval, screenshot)
        --wait <ms>           Extra settle wait after load (default: 600)
        --timeout <ms>        Timeout in ms (default: 30000 browser, 60000 exec; 0 disables for long runs)
        --idle-timeout <ms>   Kill exec/engine runs only if silent (no stdout/stderr) for N ms
        --gpu-mode <mode>     auto | dgpu | igpu | hardware | swiftshader (default: auto → prefers dGPU)
        --measure-fps <ms>    Sample avg/min/max FPS & dropped frames via rAF (skipped if actions already call measureFps)
        --no-final-screenshot Skip automatic trailing screenshot.png
        --force-final-screenshot Always capture trailing screenshot.png even if actions took named screenshots
        --out <dir>           Custom artifacts directory
        --no-indicator        Disable the click-through corner status pill on Windows
        --summary             Emit compact high-signal JSON summary (implies compact output)
        --json                Output structured JSON report

  ghost-test multi <config.json> [options]
      Run multiple isolated headless browser clients in parallel (e.g. multiplayer
      players joining the same room) and write a combined multi-report.json.
      Extra option:
        --bg-gpu-mode <mode>  Route non-primary clients (idx > 0) to another GPU mode (e.g. swiftshader) to avoid iGPU contention

  ghost-test test <app> [options] [-- app args]
      <app> is a Windows .exe / .lnk, a Mac .app, a Linux AppImage, a .jar, an Electron, Tauri,
      Flutter, WPF or WinForms project folder, or a built Unity / Unreal game. The real app runs with
      real rendering and input where the user cannot see or hear it. Extra options:
        --actions <file.json> Click, fill, press, drag, screenshot, expectText, audioStats...
        --play                Unity / Unreal projects: also build or start the game and play it
        --headless-only       Godot projects: only run the check without graphics
        --ignore-log <text>   Do not fail on log errors containing this text
        --allow-blank         Do not fail when the window shows nothing
        --allow-running       Start the app even though the user already has it open
        --allow-clipboard     Let the app change the user's clipboard

  ghost-test test <mod folder> [--game <folder or program>] [options] [-- game args]
      Mods for Minecraft, Stardew Valley, Factorio, RimWorld, Garry's Mod, BepInEx, MelonLoader and any
      other game. Checks and builds the mod, plays the real game with it out of sight, and puts saves,
      settings and game files back exactly as they were.
        --game <path>         The game's folder or program (found by itself for known Steam games)
        --install <a>=<b>     Copy a (in the mod) to b (inside the game folder) for the test
        --log <file>          The game's or mod loader's log file
        --saves <folder>      Extra folder to protect
        --loaded-text <text>  Text in the log that proves the mod was loaded
        --no-build --no-play --no-baseline --no-save-guard --allow-anticheat

  ghost-test app [options] -- <command> [args...]
      Same as above for any command that opens a window, e.g. ghost-test app -- python game.py
        --terminal            Run an interactive terminal program (menus, prompts, arrow keys)

  ghost-test doctor [--json]
      Show what this machine can test invisibly, and prove that isolation works.

  ghost-test exec [options] -- <command> [args...]
      Run ANY command silently with hidden window, dummy audio env vars, captured logs,
      and active status tracking.
        --input "yes\\n42"    Answers for a command that asks questions
        --stdin <file>        The same, from a file

  Browser extensions, VS Code extensions and agent skills: ghost-test test <folder>
  Details: references/browser.md, references/apps.md, references/mods.md
  Exit codes: 0 passed, 1 problems found, 2 NOT tested

  ghost-test indicator-test [--ms 2000]
      Briefly show the non-focus-stealing, click-through corner pill (Windows).
`);
}

function writeReport(artifactsDir, report) {
  ensureDir(artifactsDir);
  const reportPath = path.join(artifactsDir, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  return reportPath;
}

function createSyncCoordinator(totalClients) {
  const barriers = new Map();
  const signals = new Map(); // name -> { payload }
  const signalWaiters = new Map();
  let failedReason = null;
  let activeGpuSamples = 0;
  let maxConcurrentGpuSamples = 0;
  const renderGates = new Map();
  let gpuQueue = Promise.resolve();

  function failAllPending(reason) {
    for (const b of barriers.values()) {
      const toFail = b.waiters.splice(0);
      for (const w of toFail) w.reject(reason);
    }
    for (const [, list] of signalWaiters) {
      const toFail = list.splice(0);
      for (const w of toFail) w.reject(reason);
    }
    signalWaiters.clear();
  }

  return {
    totalClients,
    beginGpuSample() {
      activeGpuSamples++;
      const peakAtStart = activeGpuSamples;
      if (activeGpuSamples > maxConcurrentGpuSamples) {
        maxConcurrentGpuSamples = activeGpuSamples;
      }
      let peakSeen = peakAtStart;
      const ticket = {
        ended: false,
        end() {
          if (ticket.ended) return peakSeen;
          ticket.ended = true;
          peakSeen = Math.max(peakSeen, activeGpuSamples);
          activeGpuSamples = Math.max(0, activeGpuSamples - 1);
          return peakSeen;
        },
      };
      return ticket;
    },
    registerRenderGate(client, setPaused) {
      renderGates.set(client, setPaused);
    },
    /** Waits its turn, then stops every other client from drawing until the returned function is called. */
    async acquireGpu(client) {
      let release;
      const turn = gpuQueue;
      gpuQueue = new Promise((r) => { release = r; });
      await turn;
      const others = [...renderGates].filter(([name]) => name !== client).map(([, gate]) => gate);
      await Promise.all(others.map((gate) => gate(true)));
      return async () => {
        await Promise.all(others.map((gate) => gate(false)));
        release();
      };
    },
    getGpuContentionSummary() {
      return {
        peakConcurrentGpuSamples: maxConcurrentGpuSamples,
        contended: maxConcurrentGpuSamples > 1,
      };
    },
    markFailed(clientName, err) {
      if (failedReason) return;
      const msg = err?.message || String(err || "unknown error");
      failedReason = new Error(`Sync aborted because client '${clientName}' failed: ${msg}`);
      failAllPending(failedReason);
    },
    waitBarrier(name, count, timeoutMs = 30000) {
      if (failedReason) return Promise.reject(failedReason);
      const target = Math.max(1, Number(count) || totalClients || 1);
      if (!barriers.has(name)) {
        barriers.set(name, { arrived: 0, gen: 0, waiters: [] });
      }
      const b = barriers.get(name);
      const myGen = b.gen;
      b.arrived++;
      if (b.arrived >= target) {
        const toWake = b.waiters.splice(0);
        b.arrived = 0;
        b.gen++;
        for (const w of toWake) w.resolve();
        return Promise.resolve();
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (b.gen !== myGen) return;
          b.waiters = b.waiters.filter((x) => x !== entry);
          reject(new Error(`Sync barrier '${name}' timed out waiting for ${target} client(s) (arrived: ${b.arrived})`));
        }, Math.max(500, timeoutMs));
        const entry = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        b.waiters.push(entry);
      });
    },
    signal(name, payload = undefined) {
      signals.set(name, { payload });
      const waiters = signalWaiters.get(name);
      if (waiters) {
        signalWaiters.delete(name);
        for (const w of waiters) w.resolve(payload);
      }
    },
    waitSignal(name, timeoutMs = 30000) {
      if (failedReason) return Promise.reject(failedReason);
      if (signals.has(name)) return Promise.resolve(signals.get(name).payload);
      if (!signalWaiters.has(name)) {
        signalWaiters.set(name, []);
      }
      return new Promise((resolve, reject) => {
        const list = signalWaiters.get(name);
        const timer = setTimeout(() => {
          const idx = list.indexOf(entry);
          if (idx !== -1) list.splice(idx, 1);
          reject(new Error(`waitForSignal '${name}' timed out after ${timeoutMs}ms`));
        }, Math.max(500, timeoutMs));
        const entry = {
          resolve: (payload) => {
            clearTimeout(timer);
            resolve(payload);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        list.push(entry);
      });
    },
  };
}

function toCompactClientSummary(r) {
  const failedActions = (r.actions || []).filter((a) => !a.ok).map((a) => ({ action: a.action, error: a.error }));
  return {
    ...(r.name ? { name: r.name } : {}),
    ok: Boolean(r.ok),
    target: r.target || r.url || null,
    summary: r.summary || r.error || "",
    webgl: r.webgl?.available
      ? {
          renderer: r.webgl.renderer,
          isSoftware: r.webgl.isSoftware,
          isDiscrete: Boolean(r.webgl.isDiscrete),
          gpuTier: r.webgl.gpuTier || (r.webgl.isSoftware ? "software" : r.webgl.isDiscrete ? "discrete" : "integrated"),
        }
      : null,
    fps: r.performance?.summary || null,
    audio: r.audioTelemetry?.connectedSources
      ? {
          speakerOutputMuted: true,
          peak: r.audioTelemetry.peak,
          rms: r.audioTelemetry.rms,
          panDirection: r.audioTelemetry.panDirection,
          clipped: r.audioTelemetry.clipped,
          spatialNodes: r.audioTelemetry.spatialNodeCount,
        }
      : null,
    websockets: r.websockets?.socketCount
      ? {
          window: r.websockets.window || "lifetime",
          socketCount: r.websockets.socketCount,
          sent: r.websockets.totalFramesSent,
          received: r.websockets.totalFramesReceived,
          maxGapMs: r.websockets.maxGapMs ?? 0,
        }
      : null,
    errors: {
      exceptions: r.exceptions?.length || 0,
      consoleErrors: r.consoleErrors?.length || 0,
      consoleLogsTruncated: Boolean(r.consoleLogsTruncated),
      networkFailures: r.networkFailures?.length || 0,
      ignoredNetworkFailuresCount: r.ignoredNetworkFailuresCount || 0,
      failedActions,
    },
    ...(r.problems ? { problems: r.problems } : {}),
    ...(r.warnings?.length ? { warnings: r.warnings } : {}),
    ...(r.isolation ? { isolation: r.isolation } : {}),
    ...(r.phases ? { phases: Object.fromEntries(Object.entries(r.phases).map(([k, v]) => [k, v.ok])) } : {}),
    ...(r.adapter === "app" || r.audioTelemetry?.producedAudio != null ? { appAudio: r.audioTelemetry ? { produced: r.audioTelemetry.producedAudio, peak: r.audioTelemetry.peak, muted: r.audioTelemetry.allSessionsMuted } : null } : {}),
    ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
    audioSilenced: r.audioEventsSilenced?.length || 0,
    screenshotPath: r.screenshotPath || null,
    reportPath: r.reportPath || null,
  };
}

function emitOutput(result, { asJson, asSummary, statusAfter }) {
  if (asSummary) {
    console.log(JSON.stringify(toCompactClientSummary(result), null, 2));
    return;
  }
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log("");
  console.log(formatStatusBanner(statusAfter));
  if (result.reportPath) {
    console.log(`  Artifacts: ${path.dirname(result.reportPath)}`);
  }
  if (result.screenshotPath) {
    console.log(`  Screenshot: ${result.screenshotPath}`);
  }
  if (result.webgl?.available) {
    const tag = result.webgl.isSoftware ? "SOFTWARE" : result.webgl.isDiscrete ? "DISCRETE" : "INTEGRATED";
    console.log(`  WebGL: ${tag} (${result.webgl.renderer || "unknown"})`);
  }
  if (result.performance?.summary) {
    const p = result.performance.summary;
    console.log(`  FPS: avg ${p.avgFps} | min ${p.minFps} | dropped ${p.totalDroppedFrames} (${p.samples} sample(s))`);
  }
  if (result.websockets?.socketCount) {
    console.log(`  WebSockets: ${result.websockets.socketCount} socket(s), ${result.websockets.totalFramesSent} sent / ${result.websockets.totalFramesReceived} recv`);
  }
  if (result.audioTelemetry?.connectedSources) {
    const a = result.audioTelemetry;
    console.log(`  Audio analyzer (speaker muted): peak ${a.peak} | rms ${a.rms} | pan ${a.panDirection} | clipped ${a.clipped} | 3D nodes ${a.spatialNodeCount}`);
  }
  if (result.audioEventsSilenced?.length) {
    console.log(`  Audio silenced: ${result.audioEventsSilenced.length} event(s) intercepted`);
  }
  if (result.customEvents?.length) {
    console.log(`  Custom events: ${result.customEvents.length} milestone(s) captured`);
  }
  if (result.consoleErrors?.length) {
    console.log(`  Console errors (${result.consoleErrors.length}):`);
    for (const e of result.consoleErrors.slice(0, 5)) {
      console.log(`    - ${e.text}`);
    }
  }
  if (result.exceptions?.length) {
    console.log(`  Exceptions (${result.exceptions.length}):`);
    for (const e of result.exceptions.slice(0, 5)) {
      console.log(`    - ${e.text}`);
    }
  }
  if (result.networkFailures?.length) {
    console.log(`  Network failures (${result.networkFailures.length}):`);
    for (const n of result.networkFailures.slice(0, 5)) {
      console.log(`    - ${n.status || n.errorText} ${n.url}`);
    }
  }
  if (result.isolation) {
    const i = result.isolation;
    console.log(`  Isolation: ${i.method}${i.leakedWindows?.length ? ` | LEAKED: ${i.leakedWindows.join(", ")}` : ""}${i.clipboard ? ` | clipboard ${i.clipboard.intact === false ? "CHANGED" : "untouched"}` : ""}`);
  }
  if (result.audioTelemetry?.producedAudio) console.log(`  Sound: the app played audio (peak ${result.audioTelemetry.peak}); the speakers stayed muted`);
  if (result.problems?.length) {
    console.log(`  Problems (${result.problems.length}):`);
    for (const p of result.problems.slice(0, 10)) console.log(`    - ${p.split("\n")[0]}`);
  }
  if (result.warnings?.length) {
    console.log(`  Warnings (${result.warnings.length}):`);
    for (const w of result.warnings.slice(0, 10)) console.log(`    - ${w}`);
  }
  if (result.honestLimitation) {
    console.log(`  Note: ${result.honestLimitation}`);
  }
}

async function main() {
  const { positional, flags, execArgs, wrong, known } = parseArgs(process.argv.slice(2));
  if (wrong.length) {
    const near = closest(wrong[0], known);
    console.error(`Error: unknown option --${wrong[0]}${near ? `. Did you mean --${near}?` : ""}`);
    process.exitCode = 2;
    return;
  }
  const command = positional[0] || "help";

  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  if (command === "status") {
    const status = readStatus(getStateDir(), { useGlobal: Boolean(flags.global) });
    if (flags.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(formatStatusBanner(status));
    }
    return;
  }

  if (command === "detect") {
    const target = positional[1] || ".";
    const detection = detectProject(target);
    const plan = buildEnginePlan(detection);
    const output = { detection, plan };
    if (flags.json) {
      console.log(JSON.stringify(output, null, 2));
    } else {
      console.log(`Detected: ${detection.type} (${detection.adapter})`);
      console.log(`Target:   ${detection.target}`);
      console.log(`Notes:    ${detection.notes}`);
      if (detection.silentFlags?.length) {
        console.log(`Flags:    ${detection.silentFlags.join(" ")}`);
      }
      if (plan.checkCommand) {
        console.log(`Command:  ${plan.checkCommand.join(" ")}`);
      }
      if (plan.honestLimitation) {
        console.log(`Limit:    ${plan.honestLimitation}`);
      }
    }
    return;
  }

  if (command === "indicator-test") {
    const ms = Number(flags.ms || 2000);
    const indicator = startCornerIndicator({
      label: "GHOST-TEST ACTIVE · preview",
      enabled: true,
    });
    if (!indicator.active) {
      console.log(`Corner indicator is not active on platform '${process.platform}'. Use 'ghost-test status' instead.`);
      return;
    }
    console.log(`● Showing click-through, non-focus-stealing badge for ${ms}ms (PID ${indicator.pid})...`);
    await sleep(ms);
    indicator.stop();
    console.log("○ Badge closed.");
    return;
  }

  if (command === "exec") {
    if (!execArgs.length) {
      console.error("Error: provide a command after '--'. Example: ghost-test exec -- npm test");
      process.exitCode = 2;
      return;
    }
    const stateDir = getStateDir();
    const artifactsDir = flags.out
      ? path.resolve(flags.out)
      : path.join(stateDir, "runs", `${timestampId()}-exec`);
    const statusMgr = new StatusManager(stateDir);
    const indicator = startCornerIndicator({
      label: "GHOST-TEST ACTIVE · muted",
      enabled: !flags["no-indicator"],
    });

    const cleanup = () => {
      indicator.stop();
    };
    const onSignal = (sig) => {
      statusMgr.finish({ ok: false, summary: `Interrupted by ${sig}` });
      cleanup();
      process.exit(130);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const activeState = statusMgr.activate({
      target: execArgs.join(" "),
      mode: "hidden-process",
      adapter: "exec",
      muted: true,
      hidden: true,
      message: `Running: ${execArgs[0]}`,
    });
    if (!flags.json && !flags.summary) {
      console.log(formatStatusBanner(activeState));
    }

    try {
      const result = await runSilentCommand({
        command: execArgs[0],
        args: execArgs.slice(1),
        cwd: process.cwd(),
        timeoutMs: resolveTimeoutMs(flags.timeout, 60000),
        idleTimeoutMs: resolveTimeoutMs(flags["idle-timeout"], 0),
        artifactsDir,
        shell: process.platform === "win32",
        adapter: "exec",
        input: flags.stdin ? fs.readFileSync(path.resolve(String(flags.stdin))) : flags.input != null ? `${String(flags.input).replaceAll("\\n", "\n")}\n` : undefined,
      });
      const reportPath = writeReport(artifactsDir, result);
      result.reportPath = reportPath;

      const statusAfter = statusMgr.finish({
        ok: result.ok,
        summary: result.summary,
        artifacts: result.artifacts,
        reportPath,
      });
      emitOutput(result, { asJson: Boolean(flags.json), asSummary: Boolean(flags.summary), statusAfter });
      if (!result.ok) process.exitCode = 1;
    } finally {
      cleanup();
    }
    return;
  }

  if (command === "doctor") {
    const { runDoctor } = await import("../src/doctor.mjs");
    const report = await runDoctor();
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else for (const c of report.checks) console.log(`${c.ok ? "OK  " : c.ok === null ? "--  " : "FAIL"} ${c.name}: ${c.detail}`);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (command === "test" || command === "app") {
    if (command === "app" && !execArgs.length) {
      console.error("Error: provide a command after '--'. Example: ghost-test app -- python game.py");
      process.exitCode = 2;
      return;
    }
    let detection;
    if (flags.serve) {
      const dir = path.resolve(positional[1] || ".");
      detection = { type: "web-server", adapter: "browser", target: dir, name: path.basename(dir), silentFlags: ["--headless=new", "--mute-audio"], notes: "The project's own server runs out of sight and its page is tested." };
    } else if (command === "app") {
      const program = [path.resolve(execArgs[0])].find((f) => fs.existsSync(f) && fs.statSync(f).isFile()) || findExecutableOnPath([execArgs[0]]);
      detection = program
        ? { type: "desktop-app", adapter: "app", framework: "command", target: program, name: path.basename(program), app: { command: program, args: execArgs.slice(1), cwd: process.cwd(), terminal: Boolean(flags.terminal) } }
        : { type: "missing", target: execArgs[0] };
    } else {
      detection = detectProject(positional[1] || ".");
      if ((flags.game || flags.install) && detection.adapter !== "mod" && detection.type !== "missing" && fs.statSync(detection.target).isDirectory()) {
        detection = { ...detection, type: "game-mod", adapter: "mod", mod: detectMod(detection.target) || { loader: "custom", dir: detection.target, id: path.basename(detection.target), problems: [] } };
      }
      if (detection.app && execArgs.length) detection.app.args = [...detection.app.args, ...execArgs];
    }
    if (!flags.serve && detection.adapter === "node" && detection.type !== "node-script" && !detection.hasTestScript) {
      // A web project without tests is still testable: its own dev server shows the page.
      let scripts = {};
      try { scripts = JSON.parse(fs.readFileSync(path.join(detection.target, "package.json"), "utf8")).scripts || {}; } catch { /* reported below */ }
      const name = ["dev", "start", "serve"].find((n) => /\b(vite|next|webpack|astro|nuxt|react-scripts|parcel|svelte-kit|remix|ng serve|vue-cli-service|http-server|serve)\b/.test(scripts[n] || ""));
      if (name) { flags.serve = `npm run ${name}`; detection = { ...detection, type: "web-server", adapter: "browser", notes: `No tests in package.json, so its own server is started with 'npm run ${name}' and the page is tested.` }; }
    }
    const plan = buildEnginePlan(detection);

    if (detection.type === "missing") {
      console.error(`Error: target not found: ${detection.target}`);
      process.exitCode = 2;
      return;
    }

    const stateDir = getStateDir();
    const artifactsDir = flags.out
      ? path.resolve(flags.out)
      : path.join(stateDir, "runs", `${timestampId()}-${detection.adapter}`);
    const statusMgr = new StatusManager(stateDir);
    const indicator = startCornerIndicator({
      label: `GHOST-TEST ACTIVE · ${detection.adapter}`,
      enabled: !flags["no-indicator"],
    });

    const cleanup = () => {
      indicator.stop();
    };
    const onSignal = (sig) => {
      statusMgr.finish({ ok: false, summary: `Interrupted by ${sig}` });
      cleanup();
      process.exit(130);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const activeState = statusMgr.activate({
      target: detection.target,
      mode: detection.adapter === "browser" ? "headless-browser" : hostSupport().available ? "private-desktop" : "hidden-process",
      adapter: detection.adapter,
      muted: true,
      hidden: true,
      message: `Detected ${detection.type}`,
    });
    if (!flags.json && !flags.summary) {
      console.log(formatStatusBanner(activeState));
    }

    try {
      let result;
      const actions = loadActions(flags.actions);
      const onStep = (msg) => {
        statusMgr.update(msg);
        if (!flags.json && !flags.summary) console.log(`  · ${msg}`);
      };

      // Many games are console programs that also open a window. Only running them shows which kind it is, and with
      // steps to carry out it has to be treated as an app from the start.
      const runCommandOrApp = async (options) => {
        const asApp = () => runAppTest({ spec: { command: options.command, args: options.args, cwd: options.cwd, gpuMode: flags["gpu-mode"] }, artifactsDir, actions, timeoutMs: resolveTimeoutMs(flags.timeout, 90000), ...appOptions(flags), onStep });
        if (options.shell || !hostSupport().available) return runSilentCommand(options);
        if (actions.length) return asApp();
        const r = await runSilentCommand({ ...options, stopOnWindow: true });
        if (!r.openedWindow) return r;
        onStep("It opened a window, so it is tested as an app");
        return asApp();
      };

      if (detection.adapter === "app") {
        result = detection.app
          ? await runAppTest({ spec: { ...detection.app, gpuMode: flags["gpu-mode"] }, artifactsDir, actions, timeoutMs: resolveTimeoutMs(flags.timeout, 90000), ...appOptions(flags), onStep })
          : { ok: false, skipped: true, adapter: "app", detection, artifacts: [], summary: detection.notes };
        result.framework = detection.framework;
      } else if (detection.adapter === "mod") {
        result = await runModTest({
          dir: detection.target, mod: detection.mod, actions, artifactsDir, onStep,
          options: {
            overrides: Object.fromEntries(Object.entries({
              game: flags.game && path.resolve(flags.game), install: flags.install, logs: flags.log, saves: flags.saves, loadedText: flags["loaded-text"],
            }).filter(([, v]) => v !== undefined)),
            launchArgs: execArgs, timeoutMs: resolveTimeoutMs(flags.timeout, 900000), settleMs: flags.wait != null ? Number(flags.wait) : undefined,
            ignoreLog: parseIgnoreUrls(flags["ignore-log"]), app: appOptions(flags), noBuild: flags["no-build"], noPlay: flags["no-play"],
            noBaseline: flags["no-baseline"], noSaveGuard: flags["no-save-guard"], allowAnticheat: flags["allow-anticheat"],
          },
        });
      } else if (detection.adapter === "unsupported") {
        result = { ok: false, skipped: true, adapter: "unsupported", target: detection.target, artifacts: [], summary: `Not tested. ${detection.notes}` };
      } else if (detection.adapter === "skill") {
        result = checkSkill(detection.target);
      } else if (detection.adapter === "editor-extension") {
        const files = checkEditorExtension(detection.target);
        if (files.problems.length || !detection.editor) {
          result = { ok: false, skipped: files.problems.length === 0, adapter: "editor-extension", problems: files.problems, artifacts: [], summary: files.problems.length ? `${files.problems.length} problem(s): ${files.problems[0]}` : "The files are fine, but no VS Code compatible editor is installed to try the extension in. Set GHOST_TEST_EDITOR." };
        } else {
          result = await runEditorExtension({
            detection, files, args: execArgs, artifactsDir, actions, commands: String(flags["run-command"] || "").split(",").filter(Boolean),
            timeoutMs: resolveTimeoutMs(flags.timeout, 120000), appOptions: appOptions(flags), onStep,
          });
        }
      } else if (detection.adapter === "command") {
        result = await runCommandOrApp({
          command: detection.target, args: execArgs, cwd: path.dirname(detection.target), artifactsDir, adapter: "command",
          timeoutMs: resolveTimeoutMs(flags.timeout, 60000), idleTimeoutMs: resolveTimeoutMs(flags["idle-timeout"], 0),
          shell: process.platform === "win32" && /\.(bat|cmd)$/i.test(detection.target),
        });
      } else if (detection.adapter === "browser") {
        const popup = detection.manifest && (detection.manifest.action?.default_popup || detection.manifest.browser_action?.default_popup || detection.manifest.options_ui?.page || detection.manifest.options_page);
        const browserTarget = detection.extension ? flags.page || (popup ? `extension:${popup}` : "about:blank") : detection.staticRoot || detection.target;
        const server = flags.serve ? await startDevServer({ command: String(flags.serve), url: flags.url, cwd: detection.target, timeoutMs: resolveTimeoutMs(flags.timeout, 120000), onStep }) : null;
        const serverPage = server && (flags.page ? new URL(flags.page, server.url).href : server.url);
        try {
        result = await runBrowserTest({
          target: serverPage || browserTarget,
          extension: detection.extension || null,
          artifactsDir,
          viewport: parseViewport(flags.viewport),
          deviceScaleFactor: Number(flags["device-scale"] ?? 1),
          mobile: Boolean(flags.mobile),
          fullPage: Boolean(flags["full-page"]),
          waitMs: Number(flags.wait ?? 600),
          timeoutMs: Number(flags.timeout ?? 30000),
          gpuMode: String(flags["gpu-mode"] || "auto"),
          measureFpsMs: Number(flags["measure-fps"] || 0),
          noFinalScreenshot: Boolean(flags["no-final-screenshot"]),
          forceFinalScreenshot: Boolean(flags["force-final-screenshot"]),
          spaFallback: Boolean(flags.spa),
          coopCoep: Boolean(flags["coop-coep"]),
          ignoreUrls: parseIgnoreUrls(flags["ignore-url"]),
          includeAborted: Boolean(flags["include-aborted"]),
          actions,
          onStep,
        });
        } finally {
          if (server) {
            const text = server.logs();
            await server.stop();
            fs.mkdirSync(artifactsDir, { recursive: true });
            fs.writeFileSync(path.join(artifactsDir, "server.log"), text);
          }
        }
        if (server) {
          const errors = findLogIssues(fs.readFileSync(path.join(artifactsDir, "server.log"), "utf8"), [].concat(flags["ignore-log"] || []));
          result.artifacts.push(path.join(artifactsDir, "server.log"));
          result.server = { url: serverPage, errors };
          if (errors.length) { result.summary = `${result.ok ? "The page loaded, but the server reported" : `${result.summary} The server also reported`} ${errors.length} error(s): ${errors[0]}`; result.ok = false; }
        }
      } else if (detection.type === "godot" || detection.type === "unity" || detection.type === "unreal") {
        if (!plan.available) {
          result = {
            ok: false,
            skipped: true,
            adapter: detection.adapter,
            detection,
            plan,
            honestLimitation: plan.honestLimitation,
            artifacts: [],
            summary: `${detection.type} executable is not installed on this machine. Generated silent test command plan instead.`,
          };
        } else {
          result = await runEngineProject({
            detection,
            plan,
            artifactsDir,
            actions,
            onStep,
            options: {
              timeoutMs: resolveTimeoutMs(flags.timeout, detection.type === "godot" ? 120000 : 1_800_000),
              idleTimeoutMs: resolveTimeoutMs(flags["idle-timeout"], 0),
              play: Boolean(flags.play),
              headlessOnly: Boolean(flags["headless-only"]),
              launchArgs: execArgs,
              ignoreLog: parseIgnoreUrls(flags["ignore-log"]),
              app: appOptions(flags),
            },
          });
        }
      } else if (detection.adapter === "python") {
        const py = process.platform === "win32" ? "python" : "python3";
        const isFile = detection.type === "python-script";
        const args = isFile ? [detection.target, ...execArgs] : ["-m", "pytest", ...execArgs];
        const cwd = isFile ? path.dirname(detection.target) : detection.target;
        result = await (isFile ? runCommandOrApp : runSilentCommand)({
          command: py,
          args,
          cwd,
          timeoutMs: resolveTimeoutMs(flags.timeout, 60000),
          idleTimeoutMs: resolveTimeoutMs(flags["idle-timeout"], 0),
          artifactsDir,
          adapter: "python",
        });
        result.honestLimitation = plan.honestLimitation;
      } else if (detection.adapter === "node") {
        const isFile = detection.type === "node-script";
        const cmd = isFile ? "node" : "npm";
        const args = isFile ? [detection.target] : ["test"];
        const cwd = isFile ? path.dirname(detection.target) : detection.target;
        if (!isFile && !detection.hasTestScript) {
          result = {
            ok: false,
            skipped: true,
            adapter: "node",
            detection,
            artifacts: [],
            summary: "No 'test' script found in package.json. Use 'ghost-test exec -- <cmd>' instead.",
          };
        } else {
          result = await runSilentCommand({
            command: cmd,
            args,
            cwd,
            timeoutMs: resolveTimeoutMs(flags.timeout, 60000),
            idleTimeoutMs: resolveTimeoutMs(flags["idle-timeout"], 0),
            artifactsDir,
            shell: process.platform === "win32" && !isFile,
            adapter: "node",
          });
        }
      } else {
        result = {
          ok: false,
          skipped: true,
          adapter: detection.adapter,
          detection,
          plan,
          artifacts: [],
          summary: `No automatic test runner for '${detection.type}'. Use 'ghost-test exec -- <command>' to run silently.`,
        };
      }

      const reportPath = writeReport(artifactsDir, result);
      result.reportPath = reportPath;

      const statusAfter = statusMgr.finish({
        ok: result.ok,
        summary: result.summary,
        artifacts: result.artifacts || [],
        reportPath,
      });

      emitOutput(result, { asJson: Boolean(flags.json), asSummary: Boolean(flags.summary), statusAfter });
      if (!result.ok && !result.skipped) {
        process.exitCode = 1;
      } else if (result.skipped) {
        process.exitCode = 2;
      }
    } catch (err) {
      const statusAfter = statusMgr.finish({
        ok: false,
        error: err.message || String(err),
        summary: `Error: ${err.message || err}`,
      });
      if (flags.json) {
        console.log(JSON.stringify({ ok: false, error: String(err.message || err), status: statusAfter }, null, 2));
      } else {
        console.error(`Error: ${err.message || err}`);
        console.log(formatStatusBanner(statusAfter));
      }
      process.exitCode = 1;
    } finally {
      cleanup();
    }
    return;
  }

  if (command === "multi") {
    const configArg = positional[1];
    if (!configArg) {
      console.error("Error: provide a multi-client config JSON file. Example: ghost-test multi ./multi.json");
      process.exitCode = 2;
      return;
    }
    const configPath = path.resolve(configArg);
    if (!fs.existsSync(configPath)) {
      console.error(`Error: config file not found: ${configPath}`);
      process.exitCode = 2;
      return;
    }
    const rawConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const clients = Array.isArray(rawConfig) ? rawConfig : rawConfig.clients;
    if (!Array.isArray(clients) || clients.length === 0) {
      console.error("Error: multi config must contain a non-empty 'clients' array");
      process.exitCode = 2;
      return;
    }

    const baseTimeout = Number(flags.timeout ?? rawConfig.timeoutMs ?? 45000);
    const baseGpuMode = String(flags["gpu-mode"] || rawConfig.gpuMode || "auto");
    const bgGpuMode = flags["bg-gpu-mode"] || rawConfig.bgGpuMode || null;
    const baseViewport = parseViewport(flags.viewport || rawConfig.viewport);
    const baseDeviceScale = Number(flags["device-scale"] ?? rawConfig.deviceScaleFactor ?? 1);
    const baseMobile = Boolean(flags.mobile ?? rawConfig.mobile);
    const baseSpa = Boolean(flags.spa ?? rawConfig.spaFallback);
    const baseCoopCoep = Boolean(flags["coop-coep"] ?? rawConfig.coopCoep);
    const baseIgnoreUrls = [
      ...parseIgnoreUrls(rawConfig.ignoreUrls),
      ...parseIgnoreUrls(flags["ignore-url"]),
    ];
    const baseIncludeAborted = Boolean(flags["include-aborted"] ?? rawConfig.includeAborted);
    const baseMeasureFpsMs = Number(flags["measure-fps"] ?? rawConfig.measureFpsMs ?? 0);
    const configDir = path.dirname(configPath);

    const stateDir = getStateDir();
    const artifactsDir = flags.out
      ? path.resolve(flags.out)
      : path.join(stateDir, "runs", `${timestampId()}-multi`);
    ensureDir(artifactsDir);

    const statusMgr = new StatusManager(stateDir);
    const indicator = startCornerIndicator({
      label: `GHOST-TEST ACTIVE · ${clients.length} clients`,
      enabled: !flags["no-indicator"],
    });
    const cleanup = () => indicator.stop();
    const onSignal = (sig) => {
      statusMgr.finish({ ok: false, summary: `Interrupted by ${sig}` });
      cleanup();
      process.exit(130);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const activeState = statusMgr.activate({
      target: `${clients.length} clients (${configArg})`,
      mode: "headless-browser-multi",
      adapter: "browser-multi",
      muted: true,
      hidden: true,
      message: `Launching ${clients.length} isolated clients`,
    });
    if (!flags.json && !flags.summary) {
      console.log(formatStatusBanner(activeState));
    }

    try {
      const sync = createSyncCoordinator(clients.length);
      const results = await Promise.all(
        clients.map(async (client, idx) => {
          const name = String(client.name || `client-${idx + 1}`).replace(/[^a-zA-Z0-9._-]/g, "_");
          const clientDir = path.join(artifactsDir, name);
          ensureDir(clientDir);

          const delay = Number(client.startDelayMs || 0);
          if (delay > 0) await sleep(delay);

          const rawTarget = client.url || client.target || rawConfig.url || rawConfig.target;
          if (!rawTarget) {
            const errMsg = "Missing 'url' or 'target' for client";
            if (rawConfig.failFast !== false && client.failFast !== false) {
              sync.markFailed(name, new Error(errMsg));
            }
            return { name, ok: false, error: errMsg };
          }
          const resolvedTarget = /^https?:\/\//i.test(rawTarget) || /^file:\/\//i.test(rawTarget)
            ? rawTarget
            : path.resolve(configDir, rawTarget);

          let actions = client.actions || [];
          if (typeof actions === "string") {
            const actFile = path.resolve(configDir, actions);
            const rawActs = JSON.parse(fs.readFileSync(actFile, "utf8"));
            actions = expandActions(rawActs, path.dirname(actFile), 0, new Set([actFile]));
          } else {
            actions = expandActions(actions, configDir, 0, new Set());
          }

          try {
            const clientIgnoreUrls = [
              ...baseIgnoreUrls,
              ...parseIgnoreUrls(client.ignoreUrls),
            ];
            const clientReport = await runBrowserTest({
              target: resolvedTarget,
              artifactsDir: clientDir,
              viewport: flags.viewport ? baseViewport : client.viewport ? parseViewport(client.viewport) : baseViewport,
              deviceScaleFactor: Number(flags["device-scale"] ?? client.deviceScaleFactor ?? baseDeviceScale),
              mobile: Boolean(flags.mobile ?? client.mobile ?? baseMobile),
              fullPage: Boolean(flags["full-page"] ?? client.fullPage),
              waitMs: Number(flags.wait ?? client.waitMs ?? 300),
              timeoutMs: Number(flags.timeout ?? client.timeoutMs ?? baseTimeout),
              gpuMode: String(
                client.gpuMode ||
                (idx > 0 && bgGpuMode ? bgGpuMode : flags["gpu-mode"] || baseGpuMode)
              ),
              measureFpsMs: Number(flags["measure-fps"] ?? client.measureFpsMs ?? baseMeasureFpsMs),
              autoMeasureFps: Boolean(client.autoMeasureFps ?? rawConfig.autoMeasureFps),
              noFinalScreenshot: Boolean(flags["no-final-screenshot"] ?? client.noFinalScreenshot),
              forceFinalScreenshot: Boolean(flags["force-final-screenshot"] ?? client.forceFinalScreenshot),
              spaFallback: Boolean(flags.spa ?? client.spaFallback ?? baseSpa),
              coopCoep: Boolean(flags["coop-coep"] ?? client.coopCoep ?? baseCoopCoep),
              ignoreUrls: clientIgnoreUrls,
              includeAborted: Boolean(flags["include-aborted"] ?? client.includeAborted ?? baseIncludeAborted),
              sync,
              clientName: name,
              failFast: rawConfig.failFast !== false && client.failFast !== false,
              actions,
              onStep: (msg) => {
                if (!flags.json && !flags.summary) console.log(`  [${name}] ${msg}`);
              },
            });
            const reportPath = writeReport(clientDir, clientReport);
            clientReport.reportPath = reportPath;
            if (!clientReport.ok && rawConfig.failFast !== false && client.failFast !== false) {
              sync.markFailed(name, new Error(clientReport.summary || clientReport.error || "Client failed"));
            }
            return { name, ...clientReport };
          } catch (err) {
            if (rawConfig.failFast !== false && client.failFast !== false) {
              sync.markFailed(name, err);
            }
            return {
              name,
              ok: false,
              error: err.message || String(err),
              artifacts: [],
            };
          }
        })
      );

      const allOk = results.every((r) => r.ok);
      const passedCount = results.filter((r) => r.ok).length;
      const summary = `${passedCount}/${results.length} client(s) passed silently.`;
      const multiReport = {
        ok: allOk,
        adapter: "browser-multi",
        clientCount: results.length,
        passedCount,
        muted: true,
        hidden: true,
        gpuContention: sync.getGpuContentionSummary(),
        summary,
        clients: results,
      };
      const reportPath = path.join(artifactsDir, "multi-report.json");
      fs.writeFileSync(reportPath, JSON.stringify(multiReport, null, 2) + "\n", "utf8");
      multiReport.reportPath = reportPath;

      const statusAfter = statusMgr.finish({
        ok: allOk,
        summary,
        artifacts: results.flatMap((r) => r.artifacts || []),
        reportPath,
      });

      if (flags.summary) {
        console.log(
          JSON.stringify(
            {
              ok: allOk,
              clientCount: results.length,
              passedCount,
              summary,
              reportPath,
              clients: results.map(toCompactClientSummary),
            },
            null,
            2
          )
        );
      } else if (flags.json) {
        console.log(JSON.stringify(multiReport, null, 2));
      } else {
        console.log("");
        console.log(formatStatusBanner(statusAfter));
        for (const r of results) {
          const fpsInfo = r.performance?.summary ? ` | ${r.performance.summary.avgFps} FPS` : "";
          const wsInfo = r.websockets?.socketCount ? ` | WS ${r.websockets.totalFramesSent}/${r.websockets.totalFramesReceived}` : "";
          console.log(`  [${r.name}] ${r.ok ? "PASS" : "FAIL"}${fpsInfo}${wsInfo} — ${r.summary || r.error || ""}`);
        }
        console.log(`  Report: ${reportPath}`);
      }
      if (!allOk) process.exitCode = 1;
    } finally {
      cleanup();
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 2;
}

main();
