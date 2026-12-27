---
name: ghost-test
description: Test what you build without the user seeing or hearing it. Runs web pages, web apps, Windows apps (.exe, Electron, WPF, WinForms), games and engines (Godot, Unity, Unreal, pygame), game mods, browser and VS Code extensions, agent skills, terminal programs and scripts out of sight and muted, clicks and types in them, and reports crashes, errors and screenshots. Use whenever you verify a UI, app, game, mod, extension, build or script while the user may be using the computer.
---

# Ghost Test

The user may be working, gaming or sleeping next to this computer. Never open a visible window, take the focus or play a sound to test something. Run it through `ghost-test` instead.

`ghost-test` below means `node "<this skill's folder>/bin/ghost-test.mjs"`.

## Pick the command

| You built | Run | More |
|---|---|---|
| Web page, folder or URL | `ghost-test test ./index.html` | [browser](references/browser.md) |
| Web project with a dev server | `ghost-test test . --serve "npm run dev"` | [browser](references/browser.md) |
| Multiplayer or several users | `ghost-test multi clients.json` | [browser](references/browser.md) |
| Desktop app or built game | `ghost-test test ./App.exe` | [apps](references/apps.md) |
| Godot, Unity or Unreal project | `ghost-test test .` (add `--play` for Unity and Unreal) | [apps](references/apps.md) |
| Command that opens a window | `ghost-test app -- python game.py` | [apps](references/apps.md) |
| Interactive terminal program | `ghost-test app --terminal -- python menu.py` | [apps](references/apps.md) |
| Game mod | `ghost-test test ./my-mod` | [mods](references/mods.md) |
| Browser or VS Code extension, skill | `ghost-test test ./folder` | [mods](references/mods.md) |
| Tests, builds, any other command | `ghost-test exec -- npm test` | |

Not sure? `ghost-test detect <path>` says what it is and how it would be tested. `ghost-test doctor` shows what this computer can test and proves that isolation works.

Add `--summary` for a short JSON report, `--json` for the full one.

## Use it, do not just start it

A run without steps only proves that the thing starts. To find bugs, act like a user. Write a JSON array of steps and pass it with `--actions steps.json`:

```json
[
  { "type": "click", "name": "New game" },
  { "type": "waitForScreenText", "text": "Level 1" },
  { "type": "holdKey", "keys": ["d"], "durationMs": 600, "expectScreenChange": true },
  { "type": "screenshot", "name": "level-1" }
]
```

1. Run once without steps. Look at the screenshot and, for apps, `ui-tree.json` or `screenText`.
2. Write steps for the main things a user does, each with something that must happen (`expectText`, `waitForScreenText`, `expectSelector`, `expectScreenChange`).
3. Also try what users do wrong: empty fields, double clicks, closing half way, resizing.
4. Open the screenshots. Overlapping text and wrong colours do not raise errors.
5. Fix, then run the same steps again.

## Read the result honestly

| Exit code | Meaning |
|---|---|
| 0 | Tested, no problems found |
| 1 | Tested, problems found (listed in `problems`) |
| 2 | **Not tested** (something missing or not possible). Never call this a pass. |

- Read `warnings` as well. They say what the run could not prove.
- Tell the user what was not covered: skipped parts, workarounds, steps you left out.
- `isolation.leakedWindows` must be empty. If it is not, stop and tell the user.
- Do not silence a real finding with `--ignore-log`, `--ignore-url` or `--allow-blank`. Use them only for noise you have explained.

## Platforms

- **Windows**: everything above, tested on Windows 11.
- **Mac and Linux**: this version has **never been run** there. Web pages, commands and scripts use mostly the same code as on Windows. The parts that run desktop apps out of sight are new and untried. Say so if you rely on them, and check the screenshots.
  - Linux needs `xvfb`, `python3` and `libxtst6`.
  - Mac needs macOS 14.4, Apple's command line tools, and permission for Accessibility and Screen Recording. Macs have no hidden desktop, so a window can flash up for a moment.

## Status

While a test runs, `ghost-test status` says ACTIVE and a small label shows in the corner of the screen. It cannot be clicked and never takes the focus. Add `--no-indicator` when nothing at all may appear, for example while the user is presenting, recording or playing.
