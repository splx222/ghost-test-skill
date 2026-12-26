---
name: ghost-test
description: Test any product (HTML files, web apps, Godot, Unity, Unreal Engine, Python, Node/CLI, or arbitrary commands) silently with zero audio and zero screen disruption, while clearly reporting whether ghost-test is ACTIVE or IDLE. Use whenever verifying a build, UI, game, or script without stealing the user's screen focus or playing sounds.
---

# Ghost Test — Silent, Non-Disruptive Verification Skill

You are testing a product **while the user may be actively working on the same machine**.
Never open visible browser windows, never steal focus, never maximize a game window, and never play sound out of the user's speakers.

## Golden Rules

1. **Always run through `ghost-test`** (or its exact silent flags below) when checking UIs, HTML files, web apps, games, or scripts.
2. **Always expose status clearly**:
   - Before/during long runs, `.ghost-test/status.json` and `.ghost-test/ACTIVE` mark the skill `ACTIVE`.
   - On Windows, a tiny click-through, non-focus-stealing corner pill (`GHOST-TEST ACTIVE · muted`) shows while running and closes automatically when finished. Use `--no-indicator` only if the user asks to hide it.
   - Check current state anytime with: `node "<path-to-ghost-test>/bin/ghost-test.mjs" status`.
3. **Never fake a pass**:
   - If a game engine (`godot`, `unity`, `unreal`) isn't installed on the machine, `ghost-test test` exits with code `2` and prints the exact silent command plan. Tell the user honestly what could and could not run.
4. **Inspect artifacts after browser tests**:
   - Read `report.json` (console errors, exceptions, network failures, silenced audio events, DOM summary).
   - Open `screenshot.png` if your environment supports viewing images to visually check layout and rendering.
5. **Always disclose when `ghost-test` could not be used fully or correctly**:
   - In your final reply, explicitly state if **any** part of the run was skipped, downgraded, worked around, blocked, flaky, or only partially verified — even if the command exited `0`.
   - Never hide a limitation behind a summary like "all tests passed". Call out plainly:
     - **What could not run or was skipped** (e.g., missing engine/browser, no screenshots, untested flow, omitted audio/visual check).
     - **Any fallback or workaround used** (e.g., SwiftShader instead of hardware GPU, blind `wait` instead of condition wait, skipping a failing/unsupported action, falling back outside `ghost-test`).
     - **Any reliability/accuracy caveat** (e.g., timeouts, GPU contention in `multi`, truncated logs/previews, unattached iframe/Worker errors, or macOS/OS audio muting limits).
     - **How the user can verify the uncovered part** manually or with an adjusted command.
   - If the skill ran completely and accurately with no caveats, a single short line confirming that is enough.

## Quick Commands

Replace `GHOST` with `node "<path-to-ghost-test>/bin/ghost-test.mjs"` (or `ghost-test` if installed globally via `npm link`).

### 1. Check if the skill is active right now
```bash
ghost-test status
ghost-test status --json
ghost-test status --global   # Checks ~/.ghost-test/status.json across projects
```

### 2. Detect project type and silent flags
```bash
ghost-test detect .
ghost-test detect ./index.html
ghost-test detect ./path/to/game --json
```

### 3. Run a silent test on any HTML file, web folder, or live URL
```bash
ghost-test test ./index.html
ghost-test test ./dist --viewport 1280x720 --device-scale 2 --full-page
ghost-test test ./spa-dist --spa --coop-coep
ghost-test test http://localhost:5173 --timeout 90000 --gpu-mode auto --measure-fps 2000 --ignore-url analytics.example --summary
ghost-test test ./index.html --actions ./examples/actions-sample.json
```

### 3b. Run multiple isolated multiplayer clients in parallel
```bash
ghost-test multi ./examples/multi-sample.json --summary
```
Each client gets its own isolated Chrome profile (separate cookies/localStorage/WebSockets), optional `startDelayMs`, per-client `actions` and `viewport`, per-client screenshots/`report.json`, and a combined `multi-report.json`. CLI flags (`--timeout`, `--gpu-mode`, `--viewport`, `--device-scale`, `--mobile`, `--spa`, `--coop-coep`, `--ignore-url`, `--include-aborted`) override config-file defaults.

Use built-in cross-client sync primitives inside `actions` instead of guessing `startDelayMs`:
- `{ "type": "sync", "name": "lights-out", "count": 2, "timeoutMs": 30000 }` — wave-safe barrier until `count` clients arrive.
- `{ "type": "signal", "name": "host-ready", "payload": { "roomCode": "{{roomCode}}" } }` — non-blocking signal with optional JSON payload to wake waiting clients.
- `{ "type": "waitForSignal", "name": "host-ready", "saveAs": "hostData", "timeoutMs": 30000 }` (alias `waitForClient`) — receives the signal payload and stores it for `{{hostData.roomCode}}` interpolation in later actions.
- If any client fails or throws, `multi` fails fast by aborting pending barriers/waits on siblings (override with `"failFast": false`).

### 3c. Compact output & avoiding duplicate screenshots
- Pass `--summary` on `test` or `multi` for compact, high-signal JSON (pass/fail, WebGL renderer, FPS summary, lifetime WebSocket counts & `maxGapMs`, error/ignored counts, `consoleLogsTruncated`, artifact paths) without dumping verbose logs/arrays.
- When your `actions` already capture named screenshots, the trailing `screenshot.png` is skipped automatically (override with `--force-final-screenshot`, or disable always with `--no-final-screenshot`).
- When your `actions` already run an explicit `measureFps` step, `--measure-fps` / `measureFpsMs` does not append an extra idle sample at the end (override with `"autoMeasureFps": true`).
- `net::ERR_ABORTED` cancellations are ignored by default and counted in `ignoredNetworkFailuresCount` (pass `--include-aborted` to treat them as failures). Sensitive tokens/query params in URLs, logs, WS previews, and status files are automatically redacted.
What this does silently:
- Launches an isolated headless Chrome/Edge instance (`--headless=new --mute-audio --disable-audio-output --window-size=...`).
- Respects `--timeout` across **all** CDP commands (page load, `Runtime.evaluate`, waits, screenshots) — pass `--timeout 0` to disable the hard cap for long playthroughs, or `--idle-timeout <ms>` on `exec`/engine runs to kill only truly stalled processes.
- Targets the **discrete GPU** (e.g. NVIDIA RTX 3050 Ti) on hybrid laptops by default (`--gpu-mode auto|dgpu` using `--force_high_performance_gpu` + `SHIM_MCCOMPAT=0x800000001`). Use `--gpu-mode igpu` for integrated graphics or `--gpu-mode swiftshader` for software rendering. Reports `webgl: { available, vendor, renderer, isSoftware, isDiscrete, gpuTier, gpuMode }` in `report.json`.
- Never touches the user's open Chrome tabs or steals focus.
- Injects a pre-load **silent audio analyzer** that keeps speaker output at `0.00%` while tapping `AudioNode.connect(destination)` through an in-memory `ChannelSplitterNode(2)` + L/R `AnalyserNode`s + `GainNode(0)`. Tracks peak, RMS, dB, stereo pan direction, clipping, and 3D `PannerNode`/`AudioListener` spatial coordinates under `audioTelemetry` and the `audioStats` action.
- Injects a **virtual pointer-lock shim** so `pointerLock` and `mouseDelta` (`look`) dispatch real `PointerEvent("pointermove")` + `MouseEvent("mousemove")` with exact `movementX`/`movementY` deltas inside the page without touching the user's OS cursor.
- Captures `console.error`, uncaught exceptions, HTTP `>= 400` / failed network requests, DOM summary, and `screenshot.png`.

### 4. Run ANY other project or command silently
```bash
ghost-test exec -- npm test
ghost-test exec --idle-timeout 30000 --timeout 0 -- node ./my-long-playthrough.mjs
ghost-test exec -- python -m pytest
ghost-test exec -- cargo test
```
What this does silently:
- Spawns with `windowsHide: true` (no flashing console windows on Windows).
- Sets silent/offscreen env vars: `SDL_AUDIODRIVER=dummy`, `PYGAME_HIDE_SUPPORT_PROMPT=1`, `PULSE_SINK=null`, `QT_QPA_PLATFORM=offscreen`, `MPLBACKEND=Agg`, `GHOST_TEST_ACTIVE=1`, and `GHOST_TEST_ARTIFACTS_DIR`.
- Parses `GHOST_EVENT: {...}` JSON lines emitted on stdout by custom test scripts into `report.customEvents`.
- Fixes the Windows timeout exit-race: if a process exits `0` during the kill grace period, it is reported as `ok: true` with `timedOutGracefully: true` instead of falsely failing.
- Captures stdout/stderr into `.ghost-test/runs/<timestamp>-exec/output.log`.

## Engine-Specific Silent Flags (Honest Guide)

| Target | Silent Verification Command | Visual Screenshots? |
|---|---|---|
| **HTML / Static Web / URL** | `ghost-test test <file\|dir\|url>` | Yes — headless Chrome PNG |
| **Godot 4** | `godot --headless --audio-driver Dummy --path <dir> --quit` (add `-s addons/gut/gut_cmdln.gd -gexit` for GUT tests) | Not with `--headless`; requires Xvfb / virtual display or offscreen viewport capture |
| **Unity** | `Unity -batchmode -nographics -noaudio -quit -projectPath <dir> -logFile -` (add `-runTests -testPlatform EditMode -testResults results.xml`) | Not with `-nographics`; requires Xvfb or an offscreen camera rendering to `Texture2D` → PNG |
| **Unreal Engine** | `UnrealEditor-Cmd <Game.uproject> -nullrhi -nosound -unattended -nop4 -stdout -FullStdOutLogOutput -ExecCmds="Automation RunTests Project; Quit"` | Swap `-nullrhi` for `-RenderOffScreen` (still requires GPU drivers) |
| **Python / Pygame / Qt** | `ghost-test test <script.py>` or `ghost-test exec -- python -m pytest` | Headless via `QT_QPA_PLATFORM=offscreen` / `MPLBACKEND=Agg` where supported |
| **Electron / Tauri** | Test web frontend with `ghost-test test <url-or-dist>`, backend with `ghost-test exec -- ...` | Yes for web frontend; pass `--mute-audio` for Electron E2E |
| **Any CLI / Build** | `ghost-test exec -- <command>` | Logs only (`output.log`) |

## Scripted Browser Actions Format (`--actions`)

Pass a JSON array to interact with a page or 3D WebGL game silently:
```json
[
  { "type": "waitForFunction", "expression": "document.body.dataset.ready === 'yes'", "timeoutMs": 60000 },
  { "type": "waitForSelector", "selector": "#garage", "visible": true },
  { "type": "fill", "selector": "#car", "value": "McLaren", "expectValue": "mclaren" },
  { "type": "click", "selector": "#setup", "expectSelector": "#garage-panel", "expectTimeoutMs": 5000 },
  { "type": "holdKey", "keys": ["w", "d"], "durationMs": 800, "repeatMs": 100 },
  { "type": "eval", "expression": "document.querySelector('#status')?.innerText" },
  { "type": "screenshot", "name": "after-drive.png", "fullPage": false }
]
```
Supported actions:
- `wait` — fixed sleep (`ms`).
- `waitForSelector` (or `waitFor` with `selector`) — polls until present (`visible`, `hidden`, `text`, `timeoutMs`, `pollMs`).
- `waitForFunction` (or `waitFor` with `expression`/`fn`) — polls until truthy; **tolerates main-thread stalls** during Three.js shader warmup.
- `waitForText` — polls until `selector` (default `body`) contains/equals `text` (`exact`, `timeoutMs`, `pollMs`).
- `click` — checks disabled/hidden/`pointer-events: none` and covering overlays via `elementFromPoint` (unless `force: true`), supports `button`, `dblClick`, `modifiers`, fires pointer + mouse + click events, and supports post-action assertions (`expectSelector`, `expectHidden`, `expectText`, `expectValue`, `expectExpression`, `expectTimeoutMs`).
- `hover`, `mouseMove`, `drag`, `scroll`, `wheel` — mouse, pointer, drag-and-drop, and scroll interactions.
- `fill` (alias `type`) — for `<select>`, matches option by `value` or visible text (fails with `availableOptions` if missing); checks `disabled`; verifies value stuck; supports checkboxes/radios and React/Vue controlled inputs; supports `expect*` checks.
- `press` — discrete key press (`key`, `holdMs`, chord shorthand like `"Control+a"`, `modifiers`) with expanded `SPECIAL_KEYS` (`F1`–`F12`, `Home`, `End`, `PageUp`, `PageDown`, `Delete`, `Insert`, `Meta`, punctuation).
- `keyDown` / `keyUp` — low-level continuous key state control.
- `holdKey` (alias `holdKeys`) — holds one `key` or simultaneous `keys: ["w", "d"]` for `durationMs` (optional drift-corrected `repeatMs`). Pass `release: false` to keep key(s) held across subsequent steps; leftover keys are still auto-released when the run ends.
- `keySequence` — continuous driving timeline with `{ "steps": [{ "down": "w", "ms": 300 }, { "tap": "d", "tapMs": 150, "ms": 200 }, { "up": "w" }] }`. Guarantees all still-held keys are released in `finally` (`releaseAtEnd: true` by default).
- `setOffline` / `setNetworkConditions` — emulate offline mode or throttled network latency/throughput.
- `measureFps` (alias `fps`) — samples `requestAnimationFrame` for `durationMs` (100–120000ms, optional `label`, `trace: true`) and records `avgFps`, `minFps`, `maxFps` (outlier-safe from `p05FrameMs`), `low1PctFps`, `avgFrameMs`, `p50FrameMs`, `p95FrameMs`, `p99FrameMs`, `minFrameMs`, `maxFrameMs`, `droppedFrames`, `droppedOver5s`, `longFrames`, `histogram`, `MessageChannel`-based sub-50ms JS stall attribution (`maxMainThreadLagMs`, `p95MainThreadLagMs`, `sub50JsStalls`), optional **CDP `Tracing.start`** (`trace: true`) sub-ms breakdown (`jsExecuteMs`, `gcMs`, `layoutMs`, `paintMs`), `gpuContention` telemetry in `multi`, and assertions (`expectMinAvgFps`, `expectMaxP95FrameMs`, `expectMaxDroppedFrames`).
- `webSocketStats` (alias `wsStats`) — inspects captured CDP WebSocket traffic with separate `lifetime` and resettable `window` counters (`urlIncludes`, `reset`, `direction`, `includeSamples`), binary frame byte counts, gap/jitter stats (`avg`/`p95`/`max`), `messageTypes`, separate `recentSent`/`recentReceived` buffers, and assertions (`expectMinSent`, `expectMinReceived`, `expectMinSentHz`, `expectMinReceivedHz`, `expectMaxGapMs`, `expectMessageType`). Root `report.websockets` always reports `lifetime` totals.
- `audioStats` (alias `measureAudio`) — reads the silent in-memory L/R `AnalyserNode` tap and 3D `PannerNode`/`AudioListener` tracker with `speakerOutputMuted: true` (`sampleMs`, `expectMinPeak`, `expectMaxPeak`, `expectNoClipping`, `expectPanDirection`, `expectMinSources`).
- `pointerLock` — enters/exits/inspects virtual pointer lock (`state: "lock" | "unlock" | "status"`, optional `selector`) without grabbing the OS cursor.
- `mouseDelta` (aliases `look`, `moveMouseRelative`) — dispatches real `pointermove` + `mousemove` events with exact relative `movementX`/`movementY` deltas (`dx`, `dy`, `steps`, `durationMs`, `button`, `buttons`) for authentic FPS/3D camera look tests.
- `include` — composes reusable action modules (`{ "type": "include", "file": "./sub-actions.json" }`) with cycle and max-depth protection (max 10 levels).
- `sync`, `signal`, `waitForSignal` (alias `waitForClient`) — cross-client coordination inside `ghost-test multi` with optional JSON `payload` and `saveAs`.
- `eval` — supports `saveAs` to capture dynamic values for `{{varName}}` interpolation in subsequent actions and expectations.
- `resize`, `screenshot` — honor `--timeout` and optional per-action `timeoutMs`.

## Cross-Platform Protections & Remaining Platform Physics

- **Corner status pill**: Windows uses WinForms (`WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_TRANSPARENT`), macOS uses JXA (`osascript -l JavaScript`) native Cocoa click-through `NSPanel`, and Linux uses Python 3 + Tkinter override-redirect topmost pill when `DISPLAY`/`WAYLAND_DISPLAY` is set.
- **Per-PID OS audio muting**: `ghost-test exec` / non-browser runs set dummy-audio env vars AND spawn a zero-dependency per-PID audio session muter — Windows Core Audio COM (`ISimpleAudioVolume.SetMute` across the child PID tree, silencing WASAPI/DirectSound/XAudio2 without affecting other apps) and Linux `pactl` sink-input muting. On macOS, unprivileged scripts cannot mute another app's Core Audio stream without a virtual audio driver or AudioTap permission.
- **iGPU contention**: parallel hardware-accelerated headless Chrome clients still share one physical GPU die, so `ghost-test multi` tracks `gpuContention` (`peakConcurrentGpuSamples`, `contended`). For lightweight/2D bots you can pass `--bg-gpu-mode swiftshader` to keep the primary client (`idx === 0`) uncontested, **but do not use `--bg-gpu-mode swiftshader` for heavy 3D WebGL apps** (CPU rendering can drop to <1 FPS and cause `waitFor*`/click timeouts).
- **WebSocket `maxGapMs` on failed/stalled runs**: `maxGapMs` measures wall-clock time between frames, so if a client sits waiting on a `sync` barrier or stalls during a failed run, `maxGapMs` reflects that test-harness pause as well as network gaps.
- **Unverified edge features**: gamepad/touch gestures, `drag`, cross-origin iframe/Worker errors, and macOS/Linux corner pill & OS audio muting have not yet been runtime-verified on macOS/Linux hardware. Physical speaker acoustics cannot be measured directly while muted; `audioStats` measures the digital Web Audio output bus (RMS/peak/clipping/stereo pan) and 3D `PannerNode` coordinates before the zero-gain mute node.
- **Offscreen engine screenshots**: Godot `--headless` and Unity `-nographics` skip rendering by design; `buildEnginePlan` now provides `offscreenScreenshotCommand` (plus `buildGodotScreenshotScript()` / `buildUnityScreenshotScript()` and automatic `xvfb-run` wrapping on Linux) and Unreal `-RenderOffScreen`.
- **Sub-50ms JS stalls**: `measureFps` now runs a zero-overhead `MessageChannel` probe on every frame to catch `<50ms` main-thread JS stalls that `longtask` misses, and supports `trace: true` for exact sub-millisecond CDP `Tracing.start` breakdowns (`jsExecuteMs`, `gcMs`, `layoutMs`, `paintMs`).

## Exit Codes

- `0` — Test passed with 0 errors.
- `1` — Test ran and failed (exceptions, console errors, network failures, failed actions, or non-zero exit code).
- `2` — Skipped / invalid input (e.g. engine executable not installed, missing target path, no test script).
