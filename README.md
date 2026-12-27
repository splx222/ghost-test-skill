# ghost-test

Lets AI coding agents (Claude Code, Codex, Cursor and others) test what they build **without you seeing or hearing it**. The agent can click, type, play and take screenshots while you keep working, gaming or sleeping.

No dependencies. Needs Node.js 22 or newer.

## What it can test

| | |
|---|---|
| **Web** | Pages, web apps, dev servers, several players at once, browser extensions |
| **Windows apps** | Win32, WinForms, WPF, Electron, WebView2, Java and Python windows |
| **Games** | Godot, Unity and Unreal projects, finished games, pygame, LÖVE |
| **Mods** | Minecraft, Stardew Valley, Factorio, RimWorld, Garry's Mod, BepInEx, MelonLoader, and any other game with two options |
| **Tools** | VS Code extensions, agent skills, terminal menus, scripts, builds, test suites |

It finds crashes, freezes, error dialogs, empty windows, exceptions, failed requests, log errors, visual changes, bad frame rates and steps that had no effect.

## Install

Put this folder into your agent's skills folder:

```powershell
git clone https://github.com/splx222/ghost-test-skill "$HOME\.claude\skills\ghost-test"
```

For Codex use `~/.codex/skills/ghost-test`. To make agents use it by default, add `templates/CLAUDE.md.snippet` to your project's `CLAUDE.md` (or `AGENTS.md.snippet` to `AGENTS.md`). Run `npm link` in the folder if you want the `ghost-test` command everywhere.

Then check your computer:

```powershell
node bin/ghost-test.mjs doctor
```

## Use

```powershell
node bin/ghost-test.mjs test ./index.html
node bin/ghost-test.mjs test ./MyGame.exe --actions steps.json
node bin/ghost-test.mjs test ./my-mod --game "D:\Games\Thing"
node bin/ghost-test.mjs exec -- npm test
```

[SKILL.md](SKILL.md) is what agents read. Details: [web pages](references/browser.md), [apps and games](references/apps.md), [mods, extensions and skills](references/mods.md).

## How it stays out of your way

On Windows, apps run on a second, private desktop that is never displayed. Windows, focus, mouse and keyboard stay there. On top of that:

- **Sound** is muted from the first moment, including Windows' own error sounds. While an app is tested, your own Windows error sounds are quiet too.
- **Clipboard, Downloads folder, printer, browser, mail program, camera and microphone** are not touched.
- **Saves and settings** of Unity games and modded games are backed up and put back, even if the test is killed.
- **Mouse locks and screen resolution changes** by a game are undone within milliseconds.
- Everything the test started is closed at the end.

A small label in the corner shows that a test is running. It cannot be clicked and never takes the focus. `--no-indicator` hides it.

## What was really tried

Tried on Windows 11: web pages, browser extensions, WinForms, WPF (.NET Framework and .NET 6), Electron, Tkinter, a Godot 4.8 game, terminal programs, an editor extension, a small moddable game made for the tests, four runs at once.

**Not tried on a real installation:**
- Mac and Linux. The code is written, but it has never been run there.
- Unity and Unreal projects, LÖVE, Java and WebView2 apps, Minecraft, and the real mod loaders (SMAPI, BepInEx and the others). Their rules were tried only with small stand-ins, or not at all.

## Limits

- Some games read the keyboard or mouse in a way that background input cannot reach. ghost-test notices (`expectScreenChange`) but cannot get around it. Send the input from inside the engine instead.
- Old Direct3D 9 windows cannot be photographed on a private desktop. The report says so instead of calling it a pass.
- While your monitor sleeps, Windows slows many programs down, so frame rates are not realistic then.
- Notifications of a tested app can still show up in the corner of your screen.
- On a Mac, a window may flash up for a moment, because Macs have no hidden desktops.
- Only Chromium browsers. Bugs that exist only in Safari or Firefox are not found.
- Phone apps, installers and Store packages are not run. Games with anti-cheat are refused, so that a test cannot get you banned.

## Tests

```powershell
npm test
```

`npm test -- core`, `npm test -- web` and `npm test -- apps` each run one group. They can run side by side.
