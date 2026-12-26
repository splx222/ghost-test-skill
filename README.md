# ghost-test

A **zero-dependency** skill and CLI runner that lets AI coding agents (Claude Code, Codex, Freecode, Cursor, OpenCode, etc.) test products **without making sounds** and **without disrupting your screen**, while clearly showing whether the skill is **ACTIVE** or **IDLE**.

Requires Node.js `>= 22` (uses built-in `WebSocket`, `fetch`, and `http`). No `npm install` needed.

---

## Install the Skill

### Claude Code
Copy `SKILL.md` into your Claude Code skills folder (and keep this folder somewhere permanent):
```powershell
mkdir "$HOME\.claude\skills\ghost-test" -Force
copy "SKILL.md" "$HOME\.claude\skills\ghost-test\SKILL.md"
```
Optionally add the contents of `templates/CLAUDE.md.snippet` to your project's `CLAUDE.md`.

### Codex / Shared Agents
Copy `SKILL.md` to `.agents/skills/ghost-test/SKILL.md` (or `~/.codex/skills/ghost-test/SKILL.md`), and add `templates/AGENTS.md.snippet` to `AGENTS.md`.

### Optional global command
From this directory:
```powershell
npm link
```
Then `ghost-test` works from any folder on your machine. (Without `npm link`, run `node "C:\Coding\skill to view and test\bin\ghost-test.mjs" ...`.)

---

## How Status Visibility Works (Without Disrupting You)

1. **Terminal Banner**: Every run prints `● [GHOST-TEST: ACTIVE]` at start and `○ [GHOST-TEST: IDLE]` on completion.
2. **State Files**: Writes `.ghost-test/status.json` (and `~/.ghost-test/status.json` globally) plus a `.ghost-test/ACTIVE` lockfile while running. The lockfile is removed cleanly on exit or Ctrl+C. Stale PIDs are automatically detected so a crashed run won't falsely claim to be `ACTIVE`.
3. **Click-Through Corner Pill (Windows)**: While a test is running, a small dark badge (`● GHOST-TEST ACTIVE · muted`) appears in the top-right corner using WinForms with `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_TRANSPARENT`. It **cannot steal focus**, **passes clicks right through it**, **stays out of Alt+Tab/taskbar**, and disappears automatically when the run finishes. Disable anytime with `--no-indicator`.
   - Preview it: `node bin/ghost-test.mjs indicator-test --ms 2500`

---

## Quick Usage

```powershell
# Is ghost-test running right now?
node bin/ghost-test.mjs status

# Auto-detect project type & silent strategy
node bin/ghost-test.mjs detect ./examples/fixtures/noisy-page.html
node bin/ghost-test.mjs detect ./examples/fixtures/mock-godot
node bin/ghost-test.mjs detect ./examples/fixtures/mock-unity
node bin/ghost-test.mjs detect ./examples/fixtures/mock-unreal

# Test a single HTML file (serves locally, headless Chrome/Edge, muted, captures screenshot + report)
node bin/ghost-test.mjs test ./examples/fixtures/noisy-page.html

# Test with scripted interactions (click, fill, eval, screenshot)
node bin/ghost-test.mjs test ./examples/fixtures/noisy-page.html --actions ./examples/actions-sample.json

# Test a live dev server
node bin/ghost-test.mjs test http://localhost:5173

# Wrap ANY command silently (hidden window + dummy audio env vars + captured output.log)
node bin/ghost-test.mjs exec -- node -e "console.log('silent check')"
```

---

## Honest Limitations (Read This)

No single tool can magically silence and render every closed-source GUI app on earth without cooperation from the engine or OS. Here is what actually works and where the real limits are:

- **HTML files, static web folders, and web apps (localhost / URLs)**: **Fully works out of the box** if Chrome, Edge, or Chromium is installed. Zero sound (double-layer: Chrome `--mute-audio --disable-audio-output` + pre-load JS audio guard for `<audio>`, `<video>`, `AudioContext`, and `speechSynthesis`). Zero visible windows. Full DOM inspection, console/exception/network capture, scripted actions, and PNG screenshots.
- **Godot**: Uses native `--headless --audio-driver Dummy`. Great for logic, scene loading, and GUT tests. Does **not** render GPU frames in `--headless` mode — screenshots require a virtual display (Xvfb on Linux) or custom offscreen viewport capture.
- **Unity**: Uses native `-batchmode -nographics -noaudio`. Great for EditMode/PlayMode tests and compile checks. `-nographics` disables rendering, so screenshots require removing `-nographics` on a virtual display or rendering a camera to a `Texture2D` → PNG.
- **Unreal Engine**: Uses `-nullrhi -nosound -unattended` for logic/automation tests. For rendered screenshots without popping a window over your screen, swap `-nullrhi` for `-RenderOffScreen` (still initializes GPU drivers).
- **Arbitrary native Windows/macOS executables**: `ghost-test exec` hides the console (`windowsHide: true`) and sets dummy audio env vars (`SDL_AUDIODRIVER=dummy`, `PULSE_SINK=null`, `QT_QPA_PLATFORM=offscreen`, `MPLBACKEND=Agg`). If a binary bypasses those and calls Win32/WASAPI/CoreAudio directly, you still need that app's own mute/headless flag or an OS-level virtual desktop / audio sink.
- **Game engines not installed locally**: `ghost-test` will **never fake a pass**. It exits with code `2` and prints the exact silent command plan for that project.
- **Corner pill indicator**: Native click-through pill is implemented for **Windows**. On macOS/Linux, status is shown via `ghost-test status`, terminal banners, and `.ghost-test/status.json`.

---

## Run the Test Suite

```powershell
npm test
```
