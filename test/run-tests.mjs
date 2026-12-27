import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { detectProject } from "../src/detect.mjs";
import { StatusManager, readStatus, formatStatusBanner } from "../src/status.mjs";
import { buildEnginePlan, buildGodotScreenshotScript, buildUnityScreenshotScript, runSilentCommand } from "../src/engines.mjs";
import { appFeatureTests } from "./app-features.mjs";
import { browserFeatureTests } from "./browser-features.mjs";
import { scrubSensitiveText, startStaticServer } from "../src/utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin", "ghost-test.mjs");
const FIXTURES = path.join(ROOT, "examples", "fixtures");
const TMP_STATE = fs.mkdtempSync(path.join(os.tmpdir(), "ghost-test-suite-"));

// "npm test" runs everything. "npm test -- web" runs one group, so the groups can also run side by side.
const only = process.argv[2];
if (only && !["core", "web", "apps"].includes(only)) { console.error(`Unknown group "${only}". Use core, web or apps.`); process.exit(2); }
const runs = (group) => !only || only === group;

let passed = 0;
let failed = 0;

async function test(name, fn, group = "core") {
  if (!runs(group)) return;
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

function runCli(args, { expectExit = 0, stateDir = TMP_STATE } = {}) {
  try {
    const out = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      env: { ...process.env, GHOST_TEST_STATE_DIR: stateDir },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    assert.equal(0, expectExit, `Expected exit ${expectExit}, got 0\nstdout: ${out}`);
    return { status: 0, stdout: out, stderr: "" };
  } catch (err) {
    const status = err.status ?? 1;
    const stdout = String(err.stdout || "");
    const stderr = String(err.stderr || "");
    assert.equal(status, expectExit, `Expected exit ${expectExit}, got ${status}\nstdout: ${stdout}\nstderr: ${stderr}`);
    return { status, stdout, stderr };
  }
}

console.log("\nRunning ghost-test verification suite...\n");

try {
  // 1. Detection tests
  await test("detects HTML file", () => {
    const d = detectProject(path.join(FIXTURES, "noisy-page.html"));
    assert.equal(d.type, "html-file");
    assert.equal(d.adapter, "browser");
  });

  await test("detects static web directory", () => {
    const d = detectProject(path.join(FIXTURES, "clean-app"));
    assert.equal(d.type, "web-static");
    assert.equal(d.adapter, "browser");
  });

  await test("detects live HTTP URL", () => {
    const d = detectProject("http://localhost:5173");
    assert.equal(d.type, "web-url");
    assert.equal(d.adapter, "browser");
  });

  await test("detects mock Godot project with --headless & Dummy audio", () => {
    const d = detectProject(path.join(FIXTURES, "mock-godot"));
    assert.equal(d.type, "godot");
    assert.equal(d.adapter, "godot");
    const plan = buildEnginePlan(d);
    assert.ok(plan.checkCommand.includes("--headless"));
    assert.ok(plan.checkCommand.includes("--audio-driver"));
    assert.ok(plan.checkCommand.includes("Dummy"));
  });

  await test("detects mock Unity project with -batchmode -nographics -noaudio", () => {
    const d = detectProject(path.join(FIXTURES, "mock-unity"));
    assert.equal(d.type, "unity");
    assert.equal(d.unityVersion, "2022.3.40f1");
    const plan = buildEnginePlan(d);
    assert.ok(plan.checkCommand.includes("-batchmode"));
    assert.ok(plan.checkCommand.includes("-nographics"));
    assert.ok(plan.checkCommand.includes("-noaudio"));
  });

  await test("detects mock Unreal project with -nullrhi -nosound -unattended", () => {
    const d = detectProject(path.join(FIXTURES, "mock-unreal"));
    assert.equal(d.type, "unreal");
    const plan = buildEnginePlan(d);
    assert.ok(plan.checkCommand.includes("-nullrhi"));
    assert.ok(plan.checkCommand.includes("-nosound"));
    assert.ok(plan.checkCommand.includes("-unattended"));
  });

  await test("detects Python script", () => {
    const d = detectProject(path.join(FIXTURES, "mock-python", "app.py"));
    assert.equal(d.type, "python-script");
    assert.equal(d.adapter, "python");
  });

  await test("detects missing path cleanly", () => {
    const d = detectProject(path.join(FIXTURES, "does-not-exist-xyz"));
    assert.equal(d.type, "missing");
  });

  // 2. Status manager lifecycle & stale PID detection
  await test("StatusManager ACTIVE -> IDLE lifecycle + lockfile cleanup", () => {
    const dir = path.join(TMP_STATE, "lifecycle");
    const mgr = new StatusManager(dir);

    const active = mgr.activate({ target: "demo.html", mode: "headless-browser", adapter: "browser" });
    assert.equal(active.active, true);
    assert.equal(fs.existsSync(path.join(dir, "ACTIVE")), true);
    const liveRead = readStatus(dir);
    assert.equal(liveRead.active, true);
    assert.match(formatStatusBanner(liveRead), /ACTIVE/);

    const done = mgr.finish({ ok: true, summary: "All good" });
    assert.equal(done.active, false);
    assert.equal(done.lastResult, "PASS");
    assert.equal(fs.existsSync(path.join(dir, "ACTIVE")), false);
    assert.equal(fs.existsSync(path.join(dir, "history.jsonl")), true);
    const idleRead = readStatus(dir);
    assert.equal(idleRead.active, false);
    assert.match(formatStatusBanner(idleRead), /IDLE/);
  });

  await test("readStatus detects stale dead PID and reports IDLE", () => {
    const dir = path.join(TMP_STATE, "stale");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "status.json"),
      JSON.stringify({ active: true, state: "ACTIVE", pid: 999999, target: "crashed.html" }),
      "utf8"
    );
    const s = readStatus(dir);
    assert.equal(s.active, false);
    assert.equal(s.stale, true);
    assert.match(formatStatusBanner(s), /IDLE/);
  });

  // 3. Real headless Chrome test on clean static web app + scripted actions
  await test("real headless browser test: clean app + scripted actions + screenshot", () => {
    const outDir = path.join(TMP_STATE, "run-clean");
    const res = runCli([
      "test",
      path.join(FIXTURES, "clean-app"),
      "--actions",
      path.join(ROOT, "examples", "actions-sample.json"),
      "--out",
      outDir,
      "--no-indicator",
      "--json",
    ]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.muted, true);
    assert.equal(report.hidden, true);
    assert.equal(report.exceptions.length, 0);
    assert.equal(report.consoleErrors.length, 0);
    assert.equal(report.networkFailures.length, 0);
    assert.equal(report.dom.title, "Clean Ghost Test App");
    assert.equal(report.dom.headings[0], "Clean App Ready");

    // Verify actions ran and updated DOM
    const evalAction = report.actions.find((a) => a.action === "eval");
    assert.equal(evalAction?.ok, true);
    assert.equal(evalAction?.value, "Hello, Freecode!");

    // Named screenshot saved; duplicate trailing screenshot.png intentionally skipped
    const afterClick = fs.statSync(path.join(outDir, "after-click.png"));
    assert.ok(afterClick.size > 1000, `after-click.png too small: ${afterClick.size}`);
    assert.equal(fs.existsSync(path.join(outDir, "screenshot.png")), false, "Expected duplicate screenshot.png to be skipped");
  });

  // 4. Real headless Chrome test on noisy/buggy HTML fixture
  await test("real headless browser test: catches errors/404/exception & silences audio", () => {
    const outDir = path.join(TMP_STATE, "run-noisy");
    const res = runCli(
      ["test", path.join(FIXTURES, "noisy-page.html"), "--out", outDir, "--wait", "400", "--no-indicator", "--json"],
      { expectExit: 1 }
    );
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.consoleErrors.length >= 1, "Expected console error to be captured");
    assert.ok(report.exceptions.length >= 1, "Expected uncaught exception to be captured");
    assert.ok(report.networkFailures.length >= 1, "Expected 404 network failure to be captured");
    assert.ok(
      report.audioEventsSilenced.length >= 2,
      `Expected >=2 silenced audio events, got ${JSON.stringify(report.audioEventsSilenced)}`
    );
    const kinds = report.audioEventsSilenced.map((e) => e.kind);
    assert.ok(kinds.includes("audio-context-created"), "Expected AudioContext interception");
    assert.ok(kinds.includes("audio-node-to-destination-muted"), "Expected AudioNode mute interception");
  });

  // 5. Game engine fixtures honestly skip with exit code 2 when engine not installed
  for (const engineDir of ["mock-godot", "mock-unity", "mock-unreal"]) {
    await test(`engine fixture ${engineDir} exits 2 with honest plan (never fakes pass)`, () => {
      const res = runCli(
        ["test", path.join(FIXTURES, engineDir), "--no-indicator", "--json"],
        { expectExit: 2 }
      );
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.skipped, true);
      assert.ok(report.plan?.checkCommand?.length > 0);
    });
  }

  // 6. Python script test passes with silent env vars
  await test("runs Python script silently with GHOST_TEST_ACTIVE & dummy audio env", () => {
    const outDir = path.join(TMP_STATE, "run-python");
    const res = runCli([
      "test",
      path.join(FIXTURES, "mock-python", "app.py"),
      "--out",
      outDir,
      "--no-indicator",
      "--json",
    ]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.match(report.stdout, /GHOST_TEST_ACTIVE=1/);
    assert.match(report.stdout, /SDL_AUDIODRIVER=dummy/);
    // On a private desktop Qt can open real windows out of sight; only the fallback needs its windowless mode.
    if (report.isolation?.method === "hidden-process") assert.match(report.stdout, /QT_QPA_PLATFORM=offscreen/);
    assert.ok(fs.existsSync(path.join(outDir, "output.log")));
  });

  // 7. Arbitrary exec wrapper
  await test("ghost-test exec passes on exit 0 and fails on exit 1", () => {
    const okRes = runCli(["exec", "--no-indicator", "--json", "--", "node", "-e", "console.log('hi-silent')"]);
    const okReport = JSON.parse(okRes.stdout);
    assert.equal(okReport.ok, true);
    assert.match(okReport.stdout, /hi-silent/);

    const failRes = runCli(
      ["exec", "--no-indicator", "--json", "--", "node", "-e", "process.exit(3)"],
      { expectExit: 1 }
    );
    const failReport = JSON.parse(failRes.stdout);
    assert.equal(failReport.ok, false);
    assert.equal(failReport.exitCode, 3);
  });

  // 8. CLI status reports IDLE after suite runs
  await test("ghost-test status reports IDLE with last run info", () => {
    const res = runCli(["status", "--json"]);
    const s = JSON.parse(res.stdout);
    assert.equal(s.active, false);
    assert.equal(s.state, "IDLE");
    assert.equal(s.lastResult, "FAIL");
  });

  // 10. New fixes: waitForFunction, waitForSelector, click expectSelector, <select> fill, holdKey, WebGL info
  await test("game-controls fixture: waitFor*, expectSelector, <select> fill, holdKey, WebGL info", () => {
    const outDir = path.join(TMP_STATE, "run-game-controls");
    const actionsPath = path.join(TMP_STATE, "game-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "waitForFunction", expression: "document.body.dataset.ready === 'yes'", timeoutMs: 10000, pollMs: 50 },
        { type: "click", selector: "#open-garage", expectSelector: "#garage-panel", expectTimeoutMs: 5000 },
        { type: "waitForSelector", selector: "#car", visible: true, timeoutMs: 5000 },
        { type: "fill", selector: "#car", value: "McLaren 720S", expectText: "mclaren", expectTextSelector: "#car-readout", expectTimeoutMs: 3000 },
        { type: "holdKey", keys: ["w", "d"], durationMs: 350, repeatMs: 100 },
        {
          type: "eval",
          expression: "({ car: document.getElementById('car').value, readout: document.getElementById('car-readout').textContent, activeAfter: [...window.__activeKeys], holdW: Math.round(window.__holdAccum.KeyW), holdD: Math.round(window.__holdAccum.KeyD), repeats: window.__keyEvents.filter(e => e.repeat).length })",
        },
      ]),
      "utf8"
    );
    const res = runCli([
      "test",
      path.join(FIXTURES, "game-controls.html"),
      "--actions",
      actionsPath,
      "--wait",
      "0",
      "--timeout",
      "45000",
      "--out",
      outDir,
      "--no-indicator",
      "--json",
    ]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.webgl.available, true, "Expected WebGL probe in report.json");
    assert.ok(report.webgl.renderer, "Expected WebGL renderer string");

    const wf = report.actions.find((a) => a.action === "waitForFunction");
    assert.equal(wf?.ok, true);
    assert.ok(wf.elapsedMs >= 200, `Expected waitForFunction to actually wait, got ${wf.elapsedMs}ms`);

    const click = report.actions.find((a) => a.action === "click");
    assert.equal(click?.ok, true);
    assert.equal(click?.expectation?.ok, true);

    const fill = report.actions.find((a) => a.action === "fill");
    assert.equal(fill?.ok, true);
    assert.equal(fill?.value, "mclaren");
    assert.equal(fill?.selectedText, "McLaren 720S");

    const hold = report.actions.find((a) => a.action === "holdKey");
    assert.equal(hold?.ok, true);
    assert.deepEqual(hold?.keys, ["w", "d"]);

    const evalRes = report.actions.find((a) => a.action === "eval")?.value;
    assert.equal(evalRes.car, "mclaren");
    assert.equal(evalRes.readout, "mclaren");
    assert.deepEqual(evalRes.activeAfter, [], "Expected all held keys to be released");
    assert.ok(evalRes.holdW >= 250, `Expected W held >=250ms, got ${evalRes.holdW}ms`);
    assert.ok(evalRes.holdD >= 250, `Expected D held >=250ms, got ${evalRes.holdD}ms`);
    assert.ok(evalRes.repeats >= 1, "Expected autoRepeat keyDown events");
  });

  // 11. Hardened fill/click must FAIL cleanly on disabled button or invalid <select> option
  await test("hardened click/fill fail cleanly on disabled button & missing <select> option", () => {
    const outDir = path.join(TMP_STATE, "run-hardened-fail");
    const actionsPath = path.join(TMP_STATE, "hardened-fail-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "click", selector: "#locked-btn" },
        { type: "fill", selector: "#car", value: "NonExistentCar" },
      ]),
      "utf8"
    );
    const res = runCli(
      [
        "test",
        path.join(FIXTURES, "game-controls.html"),
        "--actions",
        actionsPath,
        "--out",
        outDir,
        "--no-indicator",
        "--json",
      ],
      { expectExit: 1 }
    );
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    const click = report.actions.find((a) => a.action === "click");
    assert.equal(click?.ok, false);
    assert.match(click?.error || "", /element-disabled/);

    const fill = report.actions.find((a) => a.action === "fill");
    assert.equal(fill?.ok, false);
    assert.match(fill?.error || "", /option-not-found/);
    assert.ok(Array.isArray(fill?.availableOptions) && fill.availableOptions.length === 3);
  });

  // 12. FPS measurement, holdKey release:false, and keySequence continuous driving
  await test("measureFps + holdKey(release:false) + keySequence ergonomics", () => {
    const outDir = path.join(TMP_STATE, "run-fps-seq");
    const actionsPath = path.join(TMP_STATE, "fps-seq-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "waitForFunction", expression: "document.body.dataset.ready === 'yes'", timeoutMs: 10000 },
        { type: "holdKey", key: "w", durationMs: 150, release: false },
        {
          type: "eval",
          expression: "({ heldAfterHoldNoRelease: [...window.__activeKeys] })",
        },
        {
          type: "keySequence",
          steps: [
            { tap: "d", tapMs: 120, ms: 100 },
            { up: "w" },
          ],
        },
        { type: "measureFps", durationMs: 500, label: "driving" },
        {
          type: "eval",
          expression: "({ activeFinal: [...window.__activeKeys], holdW: Math.round(window.__holdAccum.KeyW), holdD: Math.round(window.__holdAccum.KeyD) })",
        },
      ]),
      "utf8"
    );
    const res = runCli([
      "test",
      path.join(FIXTURES, "game-controls.html"),
      "--actions",
      actionsPath,
      "--measure-fps",
      "400",
      "--wait",
      "0",
      "--out",
      outDir,
      "--no-indicator",
      "--json",
    ]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);

    const evals = report.actions.filter((a) => a.action === "eval");
    assert.deepEqual(evals[0].value.heldAfterHoldNoRelease, ["KeyW"], "Expected W to remain held when release:false");
    assert.deepEqual(evals[1].value.activeFinal, [], "Expected all keys released after sequence");
    assert.ok(evals[1].value.holdW >= 250, `Expected W held continuously across steps, got ${evals[1].value.holdW}ms`);
    assert.ok(evals[1].value.holdD >= 80, `Expected D tapped during sequence, got ${evals[1].value.holdD}ms`);

    assert.equal(report.performance.fpsSamples.length, 1, "Expected --measure-fps auto sample to be skipped when explicit measureFps already ran");
    const drivingSample = report.performance.fpsSamples.find((s) => s.label === "driving");
    assert.ok(drivingSample.frames > 0, "Expected positive frame count");
    assert.ok(drivingSample.avgFps > 0, "Expected positive avgFps");
    assert.equal(typeof drivingSample.p95FrameMs, "number");
    assert.equal(typeof drivingSample.droppedFrames, "number");
    assert.ok(drivingSample.attribution?.likelyCause, "Expected FPS spike attribution heuristic");
    assert.equal(typeof drivingSample.attribution.longTaskCount, "number");
    assert.ok(report.performance.summary.avgFps > 0);
  });

  // 13. Multi-client parallel headless runner
  await test("ghost-test multi runs 2 isolated clients in parallel with combined report", () => {
    const outDir = path.join(TMP_STATE, "run-multi");
    const cfgPath = path.join(TMP_STATE, "multi-cfg.json");
    const target = path.join(FIXTURES, "game-controls.html");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        timeoutMs: 30000,
        clients: [
          {
            name: "p1",
            target,
            measureFpsMs: 300,
            actions: [
              { type: "keySequence", steps: [{ down: "w", ms: 150 }, { up: "w" }] },
              { type: "eval", expression: "(() => { localStorage.setItem('who', 'p1'); return localStorage.getItem('who'); })()" },
            ],
          },
          {
            name: "p2",
            target,
            startDelayMs: 250,
            measureFpsMs: 300,
            actions: [
              { type: "eval", expression: "({ existingWho: localStorage.getItem('who') })" },
            ],
          },
        ],
      }),
      "utf8"
    );
    const res = runCli(["multi", cfgPath, "--out", outDir, "--no-indicator", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.clientCount, 2);
    assert.equal(report.passedCount, 2);

    const p1 = report.clients.find((c) => c.name === "p1");
    const p2 = report.clients.find((c) => c.name === "p2");
    assert.equal(p1?.ok, true);
    assert.equal(p2?.ok, true);
    // Verify complete isolation between players' localStorage
    const p2Eval = p2.actions.find((a) => a.action === "eval")?.value;
    assert.equal(p2Eval.existingWho, null, "Expected p2 localStorage to be completely isolated from p1");
    assert.ok(fs.existsSync(path.join(outDir, "multi-report.json")));
    assert.ok(fs.existsSync(path.join(outDir, "p1", "screenshot.png")));
    assert.ok(fs.existsSync(path.join(outDir, "p2", "screenshot.png")));
  });

  // 14. Cross-client sync barrier + signal/waitForSignal + --summary + skip duplicate screenshot.png
  await test("multi sync barrier, signal/waitForSignal, --summary, and no duplicate screenshot.png", () => {
    const outDir = path.join(TMP_STATE, "run-multi-sync");
    const cfgPath = path.join(TMP_STATE, "multi-sync.json");
    const target = path.join(FIXTURES, "game-controls.html");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        timeoutMs: 30000,
        measureFpsMs: 300,
        clients: [
          {
            name: "host",
            target,
            actions: [
              { type: "signal", name: "host-ready" },
              { type: "sync", name: "lights-out", count: 2, timeoutMs: 15000 },
              { type: "measureFps", durationMs: 300, label: "racing" },
              { type: "screenshot", name: "host-custom.png" },
            ],
          },
          {
            name: "guest",
            target,
            startDelayMs: 250,
            actions: [
              { type: "waitForSignal", name: "host-ready", timeoutMs: 15000 },
              { type: "sync", name: "lights-out", count: 2, timeoutMs: 15000 },
              { type: "screenshot", name: "guest-custom.png" },
            ],
          },
        ],
      }),
      "utf8"
    );
    const res = runCli(["multi", cfgPath, "--out", outDir, "--no-indicator", "--summary"]);
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.passedCount, 2);
    // Compact --summary should NOT dump raw actions/consoleLogs arrays
    assert.equal(summary.clients[0].actions, undefined);
    assert.equal(summary.clients[0].consoleLogs, undefined);
    // Duplicate trailing screenshot.png must be skipped because named screenshots were taken
    assert.equal(fs.existsSync(path.join(outDir, "host", "host-custom.png")), true);
    assert.equal(fs.existsSync(path.join(outDir, "host", "screenshot.png")), false);
    assert.equal(fs.existsSync(path.join(outDir, "guest", "guest-custom.png")), true);
    assert.equal(fs.existsSync(path.join(outDir, "guest", "screenshot.png")), false);

    // Verify full host report skipped auto trailing FPS since explicit measureFps ran
    const hostReport = JSON.parse(fs.readFileSync(path.join(outDir, "host", "report.json"), "utf8"));
    assert.equal(hostReport.performance.fpsSamples.length, 1);
    assert.equal(hostReport.performance.fpsSamples[0].label, "racing");
    const syncAct = hostReport.actions.find((a) => a.action === "sync");
    assert.equal(syncAct?.ok, true);
  });

  // 15. Native CDP WebSocket frame tracking (webSocketStats + report.websockets)
  await test("native CDP WebSocket tracking captures frames & Hz", async () => {
    const http = await import("node:http");
    const crypto = await import("node:crypto");
    const { spawn } = await import("node:child_process");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!doctype html><html><body><script>
        const ws = new WebSocket("ws://" + location.host + "/ws");
        window.__wsDone = false;
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "ping", n: 1 }));
          ws.send(JSON.stringify({ type: "ping", n: 2 }));
        });
        ws.addEventListener("message", () => { window.__wsDone = true; });
      </script></body></html>`);
    });
    server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      const reply = Buffer.from(JSON.stringify({ type: "pong" }));
      const frame = Buffer.concat([Buffer.from([0x81, reply.length]), reply]);
      socket.write(frame);
      socket.on("error", () => {});
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      const outDir = path.join(TMP_STATE, "run-ws");
      const actionsPath = path.join(TMP_STATE, "ws-actions.json");
      fs.writeFileSync(
        actionsPath,
        JSON.stringify([
          { type: "waitForFunction", expression: "window.__wsDone === true", timeoutMs: 8000 },
          { type: "webSocketStats", urlIncludes: "/ws" },
        ]),
        "utf8"
      );
      // Spawn async so the local HTTP/WS server in this process can respond freely
      const { status, stdout, stderr } = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [BIN, "test", `http://127.0.0.1:${port}/`, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"],
          { cwd: ROOT, env: { ...process.env, GHOST_TEST_STATE_DIR: TMP_STATE }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => (out += c.toString("utf8")));
        child.stderr.on("data", (c) => (err += c.toString("utf8")));
        child.on("close", (code) => resolve({ status: code, stdout: out, stderr: err }));
      });
      assert.equal(status, 0, `Expected exit 0, got ${status}\nstdout: ${stdout}\nstderr: ${stderr}`);
      const report = JSON.parse(stdout);
      assert.equal(report.ok, true);
      assert.ok(report.websockets.socketCount >= 1);
      assert.ok(report.websockets.totalFramesSent >= 2);
      assert.ok(report.websockets.totalFramesReceived >= 1);
      const wsAct = report.actions.find((a) => a.action === "webSocketStats");
      assert.equal(wsAct?.ok, true);
      assert.ok(wsAct.connections[0].sentHz > 0);
      assert.ok(wsAct.connections[0].receivedHz > 0);
    } finally {
      server.close();
    }
  });

  // 16. scrubSensitiveText redacts query tokens and Bearer tokens
  await test("scrubSensitiveText redacts tokens, passwords, and Bearer headers", () => {
    const raw = "https://example.com/ws?token=supersecret123&room=alpha Authorization: Bearer abc.def.ghi api_key=xyz999";
    const scrubbed = scrubSensitiveText(raw);
    assert.ok(!scrubbed.includes("supersecret123"), `Leaked token: ${scrubbed}`);
    assert.ok(!scrubbed.includes("abc.def.ghi"), `Leaked Bearer: ${scrubbed}`);
    assert.ok(!scrubbed.includes("xyz999"), `Leaked api_key: ${scrubbed}`);
    assert.ok(scrubbed.includes("room=alpha"), `Over-redacted benign param: ${scrubbed}`);
  });

  // 17. startStaticServer COOP/COEP headers & SPA fallback
  await test("startStaticServer supports coopCoep headers and spaFallback", async () => {
    const spaDir = fs.mkdtempSync(path.join(TMP_STATE, "spa-"));
    fs.writeFileSync(path.join(spaDir, "index.html"), "<!doctype html><html><body>SPA_OK</body></html>", "utf8");
    const srv = await startStaticServer(spaDir, { spaFallback: true, coopCoep: true });
    try {
      const res = await fetch(`${srv.url}/nested/route/123`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cross-origin-opener-policy"), "same-origin");
      assert.equal(res.headers.get("cross-origin-embedder-policy"), "require-corp");
      const text = await res.text();
      assert.match(text, /SPA_OK/);
    } finally {
      srv.close();
    }
  });

  // 18. Concurrent StatusManager runs keep ACTIVE until all finish & scrub secrets
  await test("concurrent StatusManager runs stay ACTIVE until last run finishes", () => {
    const stDir = fs.mkdtempSync(path.join(TMP_STATE, "concurrent-"));
    const mgrA = new StatusManager(stDir);
    const mgrB = new StatusManager(stDir);
    mgrA.activate({ target: "https://app.test/?token=secretA", adapter: "browser", message: "run A" });
    mgrB.activate({ target: "https://app.test/?access_token=secretB", adapter: "exec", message: "run B" });
    let s = readStatus(stDir);
    assert.equal(s.active, true);
    assert.ok(!JSON.stringify(s).includes("secretA"));
    assert.ok(!JSON.stringify(s).includes("secretB"));
    mgrA.finish({ ok: true, summary: "A done" });
    s = readStatus(stDir);
    assert.equal(s.active, true, "Should remain active while mgrB is still running");
    mgrB.finish({ ok: true, summary: "B done" });
    s = readStatus(stDir);
    assert.equal(s.active, false, "Should become IDLE after both runs finish");
  });

  // 19. AudioNode.prototype.connect returns dest & OfflineAudioContext wrapped
  await test("audio shim preserves connect() return value and wraps OfflineAudioContext", () => {
    const htmlPath = path.join(TMP_STATE, "audio-shim.html");
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><script>
        window.__check = {};
        try {
          const ctx = new (window.AudioContext || window.webkitAudioContext)();
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          const ret = osc.connect(gain);
          window.__check.connectReturnsDest = (ret === gain);
          const retDest = gain.connect(ctx.destination);
          window.__check.connectDestReturnsDest = (retDest === ctx.destination);
        } catch (e) { window.__check.err = String(e); }
        try {
          const off = new OfflineAudioContext(1, 128, 44100);
          window.__check.offlineExists = !!off;
        } catch (e) { window.__check.offErr = String(e); }
      </script></body></html>`,
      "utf8"
    );
    const outDir = path.join(TMP_STATE, "run-audio-shim");
    const actionsPath = path.join(TMP_STATE, "audio-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([{ type: "eval", expression: "JSON.stringify(window.__check)" }]),
      "utf8"
    );
    const res = runCli(["test", htmlPath, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const check = JSON.parse(report.actions[0].value);
    assert.equal(check.connectReturnsDest, true);
    assert.equal(check.connectDestReturnsDest, true);
    assert.equal(check.offlineExists, true);
  });

  // 20. click detects covering overlay & respects force:true
  await test("click detects covering overlay and succeeds with force:true", () => {
    const htmlPath = path.join(TMP_STATE, "overlay.html");
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body style="margin:0">
        <button id="target" style="position:absolute;left:20px;top:20px;width:120px;height:40px;" onclick="window.__clicked=true">Go</button>
        <div id="cover" style="position:absolute;left:0;top:0;width:200px;height:100px;z-index:10;background:rgba(0,0,0,0.5);"></div>
      </body></html>`,
      "utf8"
    );
    const outDir = path.join(TMP_STATE, "run-overlay");
    const actionsPath = path.join(TMP_STATE, "overlay-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "click", selector: "#target" },
        { type: "click", selector: "#target", force: true },
      ]),
      "utf8"
    );
    const res = runCli(["test", htmlPath, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"], { expectExit: 1 });
    const report = JSON.parse(res.stdout);
    assert.equal(report.actions[0].ok, false);
    assert.match(report.actions[0].error || "", /covered-by-overlay/i);
    assert.equal(report.actions[1].ok, true);
  });

  // 21. WebSocket reset window vs lifetime report + binary frame bytes + assertions
  await test("webSocketStats tracks lifetime vs reset window, binary frames, and assertions", async () => {
    const http = await import("node:http");
    const crypto = await import("node:crypto");
    const { spawn } = await import("node:child_process");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!doctype html><html><body><script>
        const ws = new WebSocket("ws://" + location.host + "/ws2");
        ws.binaryType = "arraybuffer";
        window.__wsReady = false;
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "hello" }));
          ws.send(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
          window.__ws = ws;
          window.__wsReady = true;
        });
      </script></body></html>`);
    });
    server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      const reply = Buffer.from(JSON.stringify({ type: "ack" }));
      socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
      socket.on("error", () => {});
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      const outDir = path.join(TMP_STATE, "run-ws2");
      const actionsPath = path.join(TMP_STATE, "ws2-actions.json");
      fs.writeFileSync(
        actionsPath,
        JSON.stringify([
          { type: "waitForFunction", expression: "window.__wsReady === true", timeoutMs: 8000 },
          { type: "wait", ms: 200 },
          { type: "webSocketStats", urlIncludes: "/ws2", reset: true, expectMinSent: 2, expectMessageType: "hello" },
          { type: "eval", expression: "window.__ws.send(JSON.stringify({ type: 'after' })); true" },
          { type: "wait", ms: 150 },
          { type: "webSocketStats", urlIncludes: "/ws2", expectMinSent: 1, expectMessageType: "after" },
        ]),
        "utf8"
      );
      const { status, stdout, stderr } = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [BIN, "test", `http://127.0.0.1:${port}/`, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"],
          { cwd: ROOT, env: { ...process.env, GHOST_TEST_STATE_DIR: TMP_STATE }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => (out += c.toString("utf8")));
        child.stderr.on("data", (c) => (err += c.toString("utf8")));
        child.on("close", (code) => resolve({ status: code, stdout: out, stderr: err }));
      });
      assert.equal(status, 0, `Expected exit 0, got ${status}\nstdout: ${stdout}\nstderr: ${stderr}`);
      const report = JSON.parse(stdout);
      assert.equal(report.ok, true);
      // Root report.websockets must keep LIFETIME totals (>= 3 sent, including binary frame bytes >= 8)
      assert.equal(report.websockets.window, "lifetime");
      assert.ok(report.websockets.totalFramesSent >= 3, `Expected >=3 lifetime sent, got ${report.websockets.totalFramesSent}`);
      // Second wsStats action should see window = "since-reset" with 1 sent frame
      const wsActs = report.actions.filter((a) => a.action === "webSocketStats");
      assert.equal(wsActs.length, 2);
      assert.equal(wsActs[0].ok, true);
      assert.equal(wsActs[1].ok, true);
      assert.equal(wsActs[1].window, "since-reset");
      assert.equal(wsActs[1].totalFramesSent, 1);
    } finally {
      server.close();
    }
  });

  // 22. multi fail-fast when one client fails before barrier
  await test("multi fails fast when sibling fails before reaching sync barrier", () => {
    const htmlPath = path.join(TMP_STATE, "failfast.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body>OK</body></html>", "utf8");
    const outDir = path.join(TMP_STATE, "run-failfast");
    const cfgPath = path.join(TMP_STATE, "failfast-multi.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        clients: [
          {
            name: "breaker",
            target: htmlPath,
            actions: [{ type: "click", selector: "#does-not-exist" }],
          },
          {
            name: "waiter",
            target: htmlPath,
            actions: [{ type: "sync", name: "never-reached", count: 2, timeoutMs: 25000 }],
          },
        ],
      }),
      "utf8"
    );
    const t0 = Date.now();
    const res = runCli(["multi", cfgPath, "--out", outDir, "--no-indicator", "--summary"], { expectExit: 1 });
    const elapsed = Date.now() - t0;
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.ok, false);
    assert.ok(elapsed < 12000, `Expected fail-fast well under 25s timeout, took ${elapsed}ms`);
    const waiter = summary.clients.find((c) => c.name === "waiter");
    assert.equal(waiter.ok, false);
    assert.match(waiter.errors.failedActions[0]?.error || "", /aborted|failed/i);
  });

  // 23. multi dynamic signal payload + saveAs + {{var}} interpolation
  await test("multi passes dynamic signal payload via saveAs and {{var}} interpolation", () => {
    const htmlPath = path.join(TMP_STATE, "payload.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body><input id='code' /><div id='out'></div></body></html>", "utf8");
    const outDir = path.join(TMP_STATE, "run-payload");
    const cfgPath = path.join(TMP_STATE, "payload-multi.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        clients: [
          {
            name: "host",
            target: htmlPath,
            actions: [
              { type: "eval", expression: "'ROOM-42'", saveAs: "roomCode" },
              { type: "signal", name: "room-created", payload: { code: "{{roomCode}}" } },
              { type: "sync", name: "joined", count: 2, timeoutMs: 15000 },
            ],
          },
          {
            name: "guest",
            target: htmlPath,
            actions: [
              { type: "waitForSignal", name: "room-created", saveAs: "room", timeoutMs: 15000 },
              { type: "fill", selector: "#code", value: "{{room.code}}", expectValue: "ROOM-42" },
              { type: "sync", name: "joined", count: 2, timeoutMs: 15000 },
            ],
          },
        ],
      }),
      "utf8"
    );
    const res = runCli(["multi", cfgPath, "--out", outDir, "--no-indicator", "--summary"]);
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.passedCount, 2);
  });

  // 24. FPS profiler reports histogram, percentiles, low1PctFps, and expectMinAvgFps assertion
  await test("measureFps reports histogram/percentiles and enforces expectMinAvgFps", () => {
    const htmlPath = path.join(TMP_STATE, "fps.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body><canvas width='64' height='64'></canvas></body></html>", "utf8");
    const outDir = path.join(TMP_STATE, "run-fps");
    const actionsPath = path.join(TMP_STATE, "fps-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "measureFps", durationMs: 300, label: "check", expectMinAvgFps: 9999 },
      ]),
      "utf8"
    );
    const res = runCli(["test", htmlPath, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"], { expectExit: 1 });
    const report = JSON.parse(res.stdout);
    const sample = report.performance.fpsSamples[0];
    assert.ok(sample, "Expected fps sample");
    assert.ok(typeof sample.p50FrameMs === "number");
    assert.ok(typeof sample.p99FrameMs === "number");
    assert.ok(typeof sample.low1PctFps === "number");
    assert.ok(sample.histogram && typeof sample.histogram === "object");
    assert.equal(report.actions[0].ok, false);
    assert.match(report.actions[0].error || "", /avgFps/i);
  });

  // 25. Engine offscreen screenshot plans & generated capture scripts
  await test("engine plans include offscreenScreenshotCommand & capture scripts", () => {
    const godotPlan = buildEnginePlan(detectProject(path.join(FIXTURES, "mock-godot")));
    assert.ok(Array.isArray(godotPlan.offscreenScreenshotCommand));
    assert.ok(godotPlan.offscreenScreenshotCommand.includes("--position"));
    assert.match(buildGodotScreenshotScript("out.png", 4), /save_png\("out\.png"\)/);

    const unityPlan = buildEnginePlan(detectProject(path.join(FIXTURES, "mock-unity")));
    assert.ok(Array.isArray(unityPlan.offscreenScreenshotCommand));
    assert.ok(unityPlan.offscreenScreenshotCommand.includes("-executeMethod"));
    assert.match(buildUnityScreenshotScript("out.png"), /EncodeToPNG/);

    const unrealPlan = buildEnginePlan(detectProject(path.join(FIXTURES, "mock-unreal")));
    assert.ok(Array.isArray(unrealPlan.offscreenScreenshotCommand));
    assert.ok(unrealPlan.offscreenScreenshotCommand.includes("-RenderOffScreen"));
  });

  // 26. Per-PID audio muter activates on Windows/Linux during ghost-test exec
  await test("ghost-test exec activates per-PID OS audio muter", () => {
    const res = runCli(["exec", "--json", "--", "node", "-e", "console.log('muted-ok')"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    if (process.platform === "win32") {
      assert.equal(report.audioMuteMode, "windows-session-mute-from-launch");
      assert.equal(report.audioMuterActive, true);
    } else if (process.platform === "linux") {
      assert.equal(report.audioMuteMode, "linux-pactl-per-pid-mute");
    }
  });

  // 27. measureFps MessageChannel probe + CDP Tracing.start sub-ms breakdown
  await test("measureFps includes MessageChannel probe and CDP Tracing breakdown", () => {
    const htmlPath = path.join(TMP_STATE, "trace-fps.html");
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><canvas width='64' height='64'></canvas><script>
        const c = document.querySelector('canvas').getContext('2d');
        function loop() { c.fillRect(0, 0, 10, 10); requestAnimationFrame(loop); }
        requestAnimationFrame(loop);
      </script></body></html>`,
      "utf8"
    );
    const outDir = path.join(TMP_STATE, "run-trace-fps");
    const actionsPath = path.join(TMP_STATE, "trace-fps-actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([{ type: "measureFps", durationMs: 300, label: "traced", trace: true }]),
      "utf8"
    );
    const res = runCli(["test", htmlPath, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    const sample = report.performance.fpsSamples[0];
    assert.equal(typeof sample.attribution.maxMainThreadLagMs, "number");
    assert.equal(typeof sample.attribution.sub50JsStalls, "number");
    assert.equal(sample.attribution.source, "cdp-tracing+messagechannel+longtask");
    assert.equal(typeof sample.attribution.trace.jsExecuteMs, "number");
    assert.equal(typeof sample.attribution.trace.gcMs, "number");
    assert.equal(typeof sample.attribution.trace.layoutMs, "number");
    assert.equal(typeof sample.attribution.trace.paintMs, "number");
  });

  // 28. multi --bg-gpu-mode swiftshader routes background client & reports gpuContention
  await test("multi supports --bg-gpu-mode swiftshader and reports gpuContention", () => {
    const htmlPath = path.join(TMP_STATE, "hybrid.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body><canvas width='32' height='32'></canvas></body></html>", "utf8");
    const outDir = path.join(TMP_STATE, "run-hybrid");
    const cfgPath = path.join(TMP_STATE, "hybrid-multi.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        clients: [
          { name: "primary", target: htmlPath, actions: [{ type: "measureFps", durationMs: 250, label: "p" }] },
          { name: "bot", target: htmlPath, actions: [{ type: "wait", ms: 200 }] },
        ],
      }),
      "utf8"
    );
    const res = runCli(["multi", cfgPath, "--bg-gpu-mode", "swiftshader", "--out", outDir, "--no-indicator", "--json"]);
    const multi = JSON.parse(res.stdout);
    assert.equal(multi.ok, true);
    assert.equal(multi.gpuContention.contended, false);
    const primary = multi.clients.find((c) => c.name === "primary");
    const bot = multi.clients.find((c) => c.name === "bot");
    assert.equal(primary.webgl.gpuMode, "auto");
    assert.equal(bot.webgl.gpuMode, "swiftshader");
    assert.equal(bot.webgl.isSoftware, true);
  });

  // 29. webSocketStats snapshot immutability (messageTypes must match framesSent/framesReceived even when later frames arrive)
  await test("webSocketStats messageTypes snapshot does not leak later or pre-reset frames", async () => {
    const http = await import("node:http");
    const crypto = await import("node:crypto");
    const { spawn } = await import("node:child_process");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!doctype html><html><body><script>
        const ws = new WebSocket("ws://" + location.host + "/ws-immut");
        window.__wsReady = false;
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "pre" }));
          ws.send(JSON.stringify({ type: "pre" }));
          window.__ws = ws;
          window.__wsReady = true;
        });
      </script></body></html>`);
    });
    server.on("upgrade", (req, socket) => {
      const key = req.headers["sec-websocket-key"];
      const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      socket.on("error", () => {});
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    try {
      const outDir = path.join(TMP_STATE, "run-ws-immut");
      const actionsPath = path.join(TMP_STATE, "ws-immut-actions.json");
      fs.writeFileSync(
        actionsPath,
        JSON.stringify([
          { type: "waitForFunction", expression: "window.__wsReady === true", timeoutMs: 8000 },
          { type: "wait", ms: 150 },
          { type: "webSocketStats", urlIncludes: "/ws-immut", reset: true },
          { type: "eval", expression: "window.__ws.send(JSON.stringify({ type: 'post' })); true" },
          { type: "wait", ms: 100 },
          { type: "webSocketStats", urlIncludes: "/ws-immut" },
          { type: "eval", expression: "window.__ws.send(JSON.stringify({ type: 'later' })); window.__ws.send(JSON.stringify({ type: 'later' })); true" },
          { type: "wait", ms: 100 },
        ]),
        "utf8"
      );
      const { status, stdout, stderr } = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [BIN, "test", `http://127.0.0.1:${port}/`, "--actions", actionsPath, "--out", outDir, "--no-indicator", "--json"],
          { cwd: ROOT, env: { ...process.env, GHOST_TEST_STATE_DIR: TMP_STATE }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (c) => (out += c.toString("utf8")));
        child.stderr.on("data", (c) => (err += c.toString("utf8")));
        child.on("close", (code) => resolve({ status: code, stdout: out, stderr: err }));
      });
      assert.equal(status, 0, `Expected exit 0, got ${status}\nstdout: ${stdout}\nstderr: ${stderr}`);
      const report = JSON.parse(stdout);
      const wsActs = report.actions.filter((a) => a.action === "webSocketStats");
      assert.equal(wsActs.length, 2);
      const post = wsActs[1].connections[0];
      assert.equal(post.framesSent, 1);
      assert.deepEqual(post.messageTypes, { "sent:post": 1 });
      // Lifetime root report must have all 5 sent frames (2 pre + 1 post + 2 later)
      assert.equal(report.websockets.totalFramesSent, 5);
    } finally {
      server.close();
    }
  });

  // 30. multi aborts waiting sibling IMMEDIATELY when guest fails an early waitForFunction (even with later actions)
  await test("multi aborts sync barrier immediately on early waitForFunction failure", () => {
    const htmlPath = path.join(TMP_STATE, "early-fail.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body>OK</body></html>", "utf8");
    const outDir = path.join(TMP_STATE, "run-early-fail");
    const cfgPath = path.join(TMP_STATE, "early-fail-multi.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        clients: [
          {
            name: "host",
            target: htmlPath,
            actions: [{ type: "sync", name: "start", count: 2, timeoutMs: 25000 }],
          },
          {
            name: "guest",
            target: htmlPath,
            actions: [
              { type: "waitForFunction", expression: "false", timeoutMs: 600 },
              { type: "wait", ms: 10000 },
              { type: "sync", name: "start", count: 2, timeoutMs: 25000 },
            ],
          },
        ],
      }),
      "utf8"
    );
    const t0 = Date.now();
    const res = runCli(["multi", cfgPath, "--out", outDir, "--no-indicator", "--summary"], { expectExit: 1 });
    const elapsed = Date.now() - t0;
    const summary = JSON.parse(res.stdout);
    assert.equal(summary.ok, false);
    assert.ok(elapsed < 12000, `Host should have aborted immediately instead of waiting for guest's 10s sleep / 25s barrier, took ${elapsed}ms`);
    const host = summary.clients.find((c) => c.name === "host");
    assert.equal(host.ok, false);
    assert.match(host.errors.failedActions[0]?.error || "", /guest.*failed/i);
  });

  // 31. ghost-test exec emits NO DEP0190 deprecation warning on Windows
  await test("ghost-test exec emits no DEP0190 warning on Windows", () => {
    const res = runCli(["exec", "--json", "--", "node", "-e", "console.log('clean')"]);
    assert.equal(res.stderr.includes("DEP0190"), false, `Unexpected DEP0190 warning: ${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
  });

  // 9. Latest 5-issue upgrade tests (dGPU/iGPU, silent audio analyzer, virtual pointerLock/mouseDelta, timeout/idle/GHOST_EVENT, include)
  await test("discrete GPU (dgpu/auto) selects NVIDIA RTX vs igpu Intel UHD", () => {
    const htmlDir = fs.mkdtempSync(path.join(TMP_STATE, "gpu-test-"));
    const htmlPath = path.join(htmlDir, "index.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body><canvas id='c' width='64' height='64'></canvas></body></html>");

    const dgpuRes = runCli(["test", htmlPath, "--gpu-mode", "dgpu", "--no-indicator", "--no-final-screenshot", "--json"]);
    const dgpuReport = JSON.parse(dgpuRes.stdout);
    assert.equal(dgpuReport.ok, true);
    assert.equal(dgpuReport.webgl.available, true);
    assert.equal(dgpuReport.webgl.isDiscrete, true, `Expected discrete GPU, got: ${dgpuReport.webgl.renderer}`);
    assert.equal(dgpuReport.webgl.gpuTier, "discrete");
    assert.match(dgpuReport.webgl.renderer, /NVIDIA|RTX/i);

    const igpuRes = runCli(["test", htmlPath, "--gpu-mode", "igpu", "--no-indicator", "--no-final-screenshot", "--json"]);
    const igpuReport = JSON.parse(igpuRes.stdout);
    assert.equal(igpuReport.ok, true);
    assert.equal(igpuReport.webgl.available, true);
    assert.equal(igpuReport.webgl.isDiscrete, false, `Expected integrated GPU on igpu mode, got: ${igpuReport.webgl.renderer}`);
    assert.equal(igpuReport.webgl.gpuTier, "integrated");
  });

  await test("silent audioStats measures oscillator peak/RMS/pan and 3D PannerNode with speaker muted", () => {
    const audioDir = fs.mkdtempSync(path.join(TMP_STATE, "audio-test-"));
    const htmlPath = path.join(audioDir, "index.html");
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><script>
        window.__startTone = () => {
          const ctx = new (window.AudioContext || window.webkitAudioContext)();
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          const pan = ctx.createStereoPanner();
          const p3d = ctx.createPanner();
          p3d.setPosition(3, 0, -4);
          ctx.listener.setPosition(0, 0, 0);
          ctx.listener.setOrientation(0, 0, -1, 0, 1, 0);
          osc.frequency.value = 440;
          gain.gain.value = 0.25;
          pan.pan.value = 1; // hard right
          osc.connect(gain);
          gain.connect(pan);
          pan.connect(p3d);
          p3d.connect(ctx.destination);
          osc.start();
          try { ctx.resume().catch(() => {}); } catch {}
          return "started";
        };
      </script></body></html>`
    );
    const actionsPath = path.join(audioDir, "actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "eval", expression: "window.__startTone()" },
        { type: "wait", ms: 200 },
        {
          type: "audioStats",
          sampleMs: 250,
          expectMinSources: 1,
          expectNoClipping: true,
        },
      ])
    );

    const res = runCli(["test", htmlPath, "--actions", actionsPath, "--no-indicator", "--no-final-screenshot", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true, JSON.stringify(report.actions, null, 2));
    const audioAct = report.actions.find((a) => a.action === "audioStats");
    assert.ok(audioAct, "Missing audioStats action result");
    assert.equal(audioAct.speakerOutputMuted, true);
    assert.equal(audioAct.connectedSources >= 1, true);
    assert.equal(audioAct.spatialNodeCount >= 1, true);
    assert.equal(audioAct.spatialSample[0].distance, 5);
    assert.equal(audioAct.spatialSample[0].horizontal, "right");
    assert.equal(audioAct.spatialSample[0].depth, "front");
    assert.equal(audioAct.clipped, false);
  });

  await test("virtual pointerLock and mouseDelta dispatch exact movementX/movementY", () => {
    const plDir = fs.mkdtempSync(path.join(TMP_STATE, "pl-test-"));
    const htmlPath = path.join(plDir, "index.html");
    fs.writeFileSync(
      htmlPath,
      `<!doctype html><html><body><canvas id="game" width="300" height="200"></canvas><script>
        window.__deltas = { mx: 0, my: 0, count: 0, lockedAtMove: false };
        document.addEventListener("mousemove", (e) => {
          window.__deltas.mx += e.movementX;
          window.__deltas.my += e.movementY;
          window.__deltas.count++;
          if (document.pointerLockElement === document.getElementById("game")) {
            window.__deltas.lockedAtMove = true;
          }
        });
      </script></body></html>`
    );
    const actionsPath = path.join(plDir, "actions.json");
    fs.writeFileSync(
      actionsPath,
      JSON.stringify([
        { type: "pointerLock", state: "lock", selector: "#game" },
        { type: "mouseDelta", dx: 120, dy: -40, steps: 4 },
        { type: "eval", expression: "window.__deltas" },
        { type: "pointerLock", state: "unlock" },
      ])
    );

    const res = runCli(["test", htmlPath, "--actions", actionsPath, "--no-indicator", "--no-final-screenshot", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true, JSON.stringify(report.actions, null, 2));
    const evalAct = report.actions.find((a) => a.action === "eval");
    assert.equal(evalAct.value.count, 4);
    assert.equal(evalAct.value.mx, 120);
    assert.equal(evalAct.value.my, -40);
    assert.equal(evalAct.value.lockedAtMove, true);
  });

  await test("runSilentCommand parses GHOST_EVENT, supports idleTimeoutMs & timeoutMs=0", async () => {
    const evRes = await runSilentCommand({
      command: process.execPath,
      args: [
        "-e",
        'console.log("GHOST_EVENT: " + JSON.stringify({ phase: "ending", ok: true })); console.log("done");',
      ],
      timeoutMs: 0,
      idleTimeoutMs: 5000,
    });
    assert.equal(evRes.ok, true);
    assert.equal(evRes.customEvents.length, 1);
    assert.deepEqual(evRes.customEvents[0], { phase: "ending", ok: true });

    const idleRes = await runSilentCommand({
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 5000)"],
      timeoutMs: 0,
      idleTimeoutMs: 250,
    });
    assert.equal(idleRes.ok, false);
    assert.equal(idleRes.idleTimedOut, true);
    assert.equal(idleRes.timedOut, true);
  });

  await test("include action expands reusable sub-action JSON files", () => {
    const incDir = fs.mkdtempSync(path.join(TMP_STATE, "inc-test-"));
    const htmlPath = path.join(incDir, "index.html");
    fs.writeFileSync(htmlPath, "<!doctype html><html><body><div id='msg'>initial</div></body></html>");
    const subPath = path.join(incDir, "sub.json");
    fs.writeFileSync(
      subPath,
      JSON.stringify([
        { type: "eval", expression: "document.getElementById('msg').textContent = 'updated-by-include'" },
      ])
    );
    const mainPath = path.join(incDir, "main.json");
    fs.writeFileSync(
      mainPath,
      JSON.stringify([
        { type: "include", file: "./sub.json" },
        { type: "waitForText", selector: "#msg", text: "updated-by-include", timeoutMs: 3000 },
      ])
    );

    const res = runCli(["test", htmlPath, "--actions", mainPath, "--no-indicator", "--no-final-screenshot", "--json"]);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true, JSON.stringify(report.actions, null, 2));
    assert.equal(report.actions.length, 2);
  });

  await browserFeatureTests((name, fn) => test(name, fn, "web"), TMP_STATE);

  await test("multi: exclusive FPS measuring pauses the other clients instead of competing with them", () => {
    const page = path.join(TMP_STATE, "spin.html");
    fs.writeFileSync(page, "<!doctype html><link rel=icon href='data:,'><p>x</p><script>window.k=0;(function f(){k++;requestAnimationFrame(f)})()</script>");
    const cfg = path.join(TMP_STATE, "exclusive.json");
    const actions = [{ type: "barrier", name: "go" }, { type: "measureFps", durationMs: 600, exclusive: true }, { type: "eval", expression: "window.k0=k;1" }, { type: "wait", ms: 300 }, { type: "waitForFunction", expression: "k>k0+5", timeoutMs: 3000 }];
    fs.writeFileSync(cfg, JSON.stringify({ target: page, clients: [{ name: "a", actions }, { name: "b", actions }] }));
    const r = JSON.parse(runCli(["multi", cfg, "--out", path.join(TMP_STATE, "exclusive"), "--no-indicator", "--json"]).stdout);
    const fps = r.clients.map((c) => c.actions.find((x) => x.action === "measureFps"));
    assert.ok(r.ok && fps.every((f) => f.gpuContention.exclusive && !f.gpuContention.contended && f.avgFps > 20), JSON.stringify(fps));
  });

  if (process.platform === "win32" && runs("apps")) await appFeatureTests((name, fn) => test(name, fn, "apps"), fs.mkdtempSync(path.join(TMP_STATE, "apps-")));

  // 10. Windows corner indicator smoke test (brief 500ms non-focus-stealing badge)
  if (process.platform === "win32") {
    await test("Windows corner indicator spawns and stops cleanly", () => {
      const res = runCli(["indicator-test", "--ms", "500"]);
      assert.match(res.stdout, /Showing click-through, non-focus-stealing badge/);
      assert.match(res.stdout, /Badge closed/);
    });
  }
} finally {
  // Keep TMP_STATE cleanup safe
  try {
    fs.rmSync(TMP_STATE, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
