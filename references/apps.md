# Testing desktop apps, games, engines and terminal programs

```bash
ghost-test test ./MyApp.exe --actions steps.json      # also .lnk .jar .app .AppImage, or an Electron/Tauri/Flutter/.NET project folder
ghost-test test ./MyApp.exe -- --level 3              # arguments after -- go to the app
ghost-test app -- python game.py                      # any command that opens a window
ghost-test app --terminal -- python menu.py           # interactive terminal programs (Windows, Linux with xterm)
ghost-test exec --input "yes\n42" -- node setup.js    # a command that asks questions
```

On Windows the real app runs on a private desktop: real windows, real graphics card, real input, but on a desktop that is never displayed. It cannot take the focus, move or lock the pointer, change the screen resolution, open the browser, show an administrator prompt or keep anything on the user's clipboard. Its sound is measured and then muted, including Windows' own error "ding".

A run fails when the app crashes, stops responding, shows an error dialog, prints a real error, shows an empty window, closes with an error, or when a step fails. The report has a screenshot, the control tree (`ui-tree.json`), the text on screen (`screenText`), dialogs, memory and handle growth, and an `isolation` section that proves nothing leaked.

## Steps
Positions are measured from the window's top left corner.

- **Controls**: `click`, `fill` (`value`), `expectText`, `waitForElement` (`gone`), found by `name`, `automationId`, `text` or `controlType`. Run once without steps and read `ui-tree.json` for the names.
- **Games and anything drawn as pixels**: `click` with `screenText: "Play"`, `waitForScreenText` (`text`, `gone`), `readScreen`, `expectColor` (`x`, `y`, `color`), `waitForStableScreen`.
- **Input**: `press` (`key: "Control+s"`), `type` (`value`), `holdKey` (`keys`, `durationMs`), `keyDown`, `keyUp`, `click` / `mouseMove` / `mouseDown` / `mouseUp` with `x`, `y`, `drag` (`x`, `y`, `toX`, `toY`), `wheel` (`delta`).
- **Windows**: `waitForWindow` (`title`), `resize`, `minimize`, `maximize`, `restore`, `closeWindow`. Any step takes `window: "<title>"`.
- **Checks**: `screenshot` (with `baseline`, see [browser.md](browser.md)), `audioStats` (`expectMinPeak`, `expectSilent`), `waitForOutput` (`text`), `waitForFile` (`path`, `contains`), `expectExit` (`code`), `expectNoDialog`.
- Any step can add `expectText`, `expectWindow`, `expectGone` or **`expectScreenChange: true`**. Use the last one in games: it tells a key that did nothing from one that worked.
- **Electron and WebView2 apps** also take all browser steps with a `selector`.

## Options
`--wait <ms>` settle time, `--timeout <ms>`, `--ignore-log <text>`, `--allow-blank`, `--allow-running`, `--keep-open`, `--saves <folder>` (back up a folder and put it back afterwards).

## Engines

| Project | What happens |
|---|---|
| Godot 4 | Import, script check, then the real game is played with graphics. `--headless-only` skips the last part. |
| Unity | Compile and tests. With `--play`: builds a Windows player and plays it. Player settings and saves are put back. |
| Unreal | Automation tests. With `--play`: starts the game with `-game`. |
| LÖVE, pygame, Tkinter, Qt, Java | Started as an app. |
| GameMaker, RPG Maker, Ren'Py, Construct | Export first, then test the .exe or the HTML folder. |

If an engine is not found, set `GHOST_TEST_GODOT`, `GHOST_TEST_UNITY`, `GHOST_TEST_UNREAL` or `GHOST_TEST_LOVE`. Without it the exit code is 2 (not tested).

## Limits, and what to do about them
- **Some games ignore background keys and mouse.** Games that read raw input or poll the keyboard (Unity's new Input System, many shooters' mouse look) do not see it. `expectScreenChange` reveals this. Send input from inside the engine instead: `InputSystem.QueueStateEvent` in a Unity PlayMode test, `Input.parse_input_event` in Godot.
- **Old Direct3D 9 / blit-model windows** come out as one flat colour. The report says so. Use the engine's own screenshot function.
- **While the monitor sleeps**, Windows slows v-synced programs to a few frames a second. Known engines get v-sync switched off; for others the report warns that timing is not realistic.
- **Windows notifications** (toasts) of the tested app can still appear on the user's screen.
- **Installers, Store packages and phone apps** are not run; the message says what to test instead.
- **An app that is already open** is not started a second time, because many would bring the user's window forward.
