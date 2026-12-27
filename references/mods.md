# Testing mods, extensions and skills

## Game mods
```bash
ghost-test test ./my-mod                                    # known loader: the game is found through Steam
ghost-test test ./my-mod --game "D:/Games/Thing" --install "build/MyMod.dll=BepInEx/plugins/MyMod.dll" --log BepInEx/LogOutput.log
```

What happens: the mod's own files are checked, the mod is built, then the real game is played out of sight with it, and the loader's log is read. If errors appear, the game is started once more **without** the mod, so only the mod's own errors count. Saves, settings, registry entries and mod folders are backed up first and put back afterwards, even after a crash or a killed run.

| Loader | Files checked | Game played |
|---|---|---|
| Minecraft Java (Fabric, Quilt, Forge, NeoForge) | yes | yes, with the project's own `runClient` |
| Stardew Valley (SMAPI), Factorio, RimWorld, Garry's Mod | yes | yes, with only this mod and what it needs |
| BepInEx, MelonLoader, UE4SS | yes | yes; the loader must already be in the game |
| Bukkit/Paper plugins, data and resource packs, Bedrock add-ons | yes | no; the report says why |
| Anything else | JSON, Lua | yes, with `--game` and `--install` |

Put the settings in the mod as `ghost-test.mod.json` to avoid repeating them:
```json
{ "id": "MyMod", "game": "D:/Games/Thing/Thing.exe", "build": "npm run build",
  "install": ["dist=Mods/MyMod"], "logs": ["game.log"], "saves": ["%APPDATA%/Thing/Saves"], "loadedText": "MyMod loaded" }
```
`install` places can be inside the game folder or in a game's own data folder (`%APPDATA%/Balatro/Mods/MyMod`).

- Always add a step that checks something the mod **changes** (`waitForScreenText`, `expectColor`). A clean log does not prove that a feature works.
- Exit code 2 means the game was **not** played (not installed, loader missing, anti-cheat). That is not a pass.
- Games with anti-cheat are refused, because starting one with a mod can get the user banned. `--allow-anticheat` only if the user says so.
- Steam may show the user as playing while the test runs.

## Browser extensions
`ghost-test test ./my-extension` loads it into an invisible Chrome, opens its popup, and catches errors in the background worker too. `--page https://example.com` tries its content script on a page. In steps, `{ "type": "navigate", "url": "extension:options.html" }` opens its other pages.

## VS Code extensions (also Cursor, VSCodium, Windsurf)
`ghost-test test ./my-extension --run-command myext.hello,myext.other` loads it into a throwaway profile, activates it from the inside, checks that every command in package.json is registered, runs the named ones and reports what they throw. Set `GHOST_TEST_EDITOR` to choose the editor.

## Agent skills and plugins
`ghost-test test ./my-skill` checks the front matter, the name and description rules, that every linked file exists, and that all bundled scripts parse. Whether an agent follows the skill well can only be judged by using it on real tasks.
