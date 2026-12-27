# Testing web pages, web apps and browser extensions

`ghost-test test <file | folder | url>` runs the page in its own invisible Chrome, Edge or Chromium with a fresh profile. The user's browser, clipboard, Downloads folder, printer, mail program, camera and microphone are never touched.

| Option | Use |
|---|---|
| `--serve "npm run dev"` | Start the project's server first, test its page, stop it, and report errors it printed. Add `--url http://localhost:3000` if it does not print its address, `--page /shop` for another page. Used by itself when a web project has no tests. |
| `--viewport 1280x720`, `--device-scale 2`, `--mobile` | Screen size, pixel density, phone layout with touch |
| `--spa`, `--coop-coep` | Serve index.html for unknown paths; headers for WASM threads |
| `--measure-fps 2000`, `--gpu-mode auto\|igpu\|swiftshader` | Frame rate; which graphics chip to use |
| `--ignore-url <text>`, `--include-aborted` | Which failed requests count |
| `--page <url>` (extensions) | Try an extension's content script on this page instead of opening its popup |

An uncaught error, a `console.error`, a failed request or a failed step fails the test. Errors in iframes, web workers and tabs the page opened count too.

## Steps (`--actions steps.json`, a JSON array)

```json
[
  { "type": "fill", "selector": "#car", "value": "McLaren" },
  { "type": "click", "selector": "#start", "expectSelector": "#race" },
  { "type": "holdKey", "keys": ["w", "d"], "durationMs": 800 },
  { "type": "screenshot", "name": "race", "baseline": "tests/approved/race.png" }
]
```

Any step takes `"frame": "<part of the iframe's address or name>"` to act inside an iframe, and `timeoutMs`.

### Outside the page itself
- `onDialog` — how to answer the next `alert`, `confirm` or `prompt` (`accept`, `promptText`). Without it they are accepted, so they never freeze the test. `expectDialog` (`text`) checks that one appeared.
- `switchTab` (`url` or `title`, or `"to": "main"`), `closeTab` — use a window or tab the page opened.
- `waitForDownload` (`name`, `contains`, `minBytes`) — downloads land in the run's own `downloads` folder.
- `upload` (`selector`, `files`) — fills a file field.
- `expectClipboard` (`text`, `exact`), `setClipboard` (`text`) — the page's private clipboard. Copy buttons, Ctrl+C and Ctrl+V all use it.
- `emulate` — `colorScheme`, `reducedMotion`, `contrast`, `forcedColors`, `media` (`print`), `timezone`, `locale`, `geolocation`, `permissions`, `cpuThrottle`, `userAgent`.

### Touch and controllers
- `tap`, `longPress`, `swipe` (`fromX`/`fromY`, `toX`/`toY` or `dx`/`dy`, `toSelector`), `pinch` (`scale`) — real touch events.
- `gamepad` — a virtual controller (`axes`, `buttons: { "A": 1 }`, `durationMs`, `index`, `disconnect`).
- `drag` also delivers HTML5 drag-and-drop data.

### Pictures
- `screenshot` with `baseline` saves the picture the first time, then fails when more than `maxDiff` (0.001 = 0.1%) of it changed, and writes a copy with the changes in red. `ignore: [[x, y, w, h]]` skips areas. Approve new pictures with `GHOST_TEST_UPDATE_BASELINES=1`.

### Everything else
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
- `navigate` — opens another address in the same tab (`url`; `extension:page.html` for an extension's own page).
- `include` — composes reusable action modules (`{ "type": "include", "file": "./sub-actions.json" }`) with cycle and max-depth protection (max 10 levels).
- `sync`, `signal`, `waitForSignal` (alias `waitForClient`) — cross-client coordination inside `ghost-test multi` with optional JSON `payload` and `saveAs`.
- `eval` — supports `saveAs` to capture dynamic values for `{{varName}}` interpolation in subsequent actions and expectations.
- `resize`, `screenshot` — honor `--timeout` and optional per-action `timeoutMs`.

## Several players or clients at once (`multi`)
```bash
ghost-test multi ./examples/multi-sample.json --summary
```
Each client gets its own isolated Chrome profile (separate cookies/localStorage/WebSockets), optional `startDelayMs`, per-client `actions` and `viewport`, per-client screenshots/`report.json`, and a combined `multi-report.json`. CLI flags (`--timeout`, `--gpu-mode`, `--viewport`, `--device-scale`, `--mobile`, `--spa`, `--coop-coep`, `--ignore-url`, `--include-aborted`) override config-file defaults.

Use built-in cross-client sync primitives inside `actions` instead of guessing `startDelayMs`:
- `{ "type": "sync", "name": "lights-out", "count": 2, "timeoutMs": 30000 }` — wave-safe barrier until `count` clients arrive.
- `{ "type": "signal", "name": "host-ready", "payload": { "roomCode": "{{roomCode}}" } }` — non-blocking signal with optional JSON payload to wake waiting clients.
- `{ "type": "waitForSignal", "name": "host-ready", "saveAs": "hostData", "timeoutMs": 30000 }` (alias `waitForClient`) — receives the signal payload and stores it for `{{hostData.roomCode}}` interpolation in later actions.
- If any client fails or throws, `multi` fails fast by aborting pending barriers/waits on siblings (override with `"failFast": false`).

## Compact output
- Pass `--summary` on `test` or `multi` for compact, high-signal JSON (pass/fail, WebGL renderer, FPS summary, lifetime WebSocket counts & `maxGapMs`, error/ignored counts, `consoleLogsTruncated`, artifact paths) without dumping verbose logs/arrays.
- When your `actions` already capture named screenshots, the trailing `screenshot.png` is skipped automatically (override with `--force-final-screenshot`, or disable always with `--no-final-screenshot`).
- When your `actions` already run an explicit `measureFps` step, `--measure-fps` / `measureFpsMs` does not append an extra idle sample at the end (override with `"autoMeasureFps": true`).
- `net::ERR_ABORTED` cancellations are ignored by default and counted in `ignoredNetworkFailuresCount` (pass `--include-aborted` to treat them as failures). Sensitive tokens/query params in URLs, logs, WS previews, and status files are automatically redacted.

- Add `"exclusive": true` to `measureFps` in `multi`: the other clients stop drawing while one measures, so the number is not distorted. `--bg-gpu-mode swiftshader` is only for light 2D clients.

## Good to know
- A page that asks for the camera gets a made-up picture. The browser can need several seconds to start it, so wait for it with `timeoutMs: 20000`.
- Sound is measured before it is muted: `audioStats` reports loudness, clipping and direction although nothing is heard.
- A sound started before the first click is refused by real browsers as well. The report warns about it.
- Only Chromium-based browsers are used. Safari- or Firefox-only bugs are not found.
