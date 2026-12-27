import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { findFiles } from "./locate.mjs";
import { StateGuard, repairInterruptedRuns, unityState } from "./state-guard.mjs";
import { runAppTest } from "./app.mjs";
import { runSilentCommand } from "./engines.mjs";
import { findLogIssues } from "./log-issues.mjs";
import { createTempDir, removeDirSafe, findExecutableOnPath } from "./utils.mjs";

const win = process.platform === "win32";
const has = (...p) => fs.existsSync(path.join(...p));
const read = (f) => { try { return fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""); } catch { return ""; } };
const list = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
// Mod metadata is often hand-written JSON with comments and trailing commas, which the loaders accept.
const loose = (t) => JSON.parse(t.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s || "").replace(/,(\s*[}\]])/g, "$1"));
const xmlTag = (x, t) => x.match(new RegExp(`<${t}>\\s*([^<]*?)\\s*</${t}>`, "i"))?.[1];
const appData = process.env.APPDATA || path.join(os.homedir(), ".config");

/** Every known mod type: how to recognise it, what must be right in its files, and how its game is started. */
const LOADERS = [
  {
    loader: "minecraft-java", match: (d) => ["src/main/resources/fabric.mod.json", "src/main/resources/quilt.mod.json", "src/main/resources/META-INF/mods.toml", "src/main/resources/META-INF/neoforge.mods.toml", "src/main/templates/META-INF/neoforge.mods.toml"].find((f) => has(d, f)),
    describe(dir, meta) {
      const text = read(path.join(dir, meta));
      const problems = [];
      let id;
      if (meta.endsWith(".json")) {
        const j = loose(text);
        const q = j.quilt_loader || j;
        id = q.id;
        for (const [kind, list_] of Object.entries(q.entrypoints || {})) {
          for (const e of [].concat(list_)) {
            const cls = String(e.value || e).split("::")[0];
            if (!/^[\w.$]+$/.test(cls)) continue;
            const rel = cls.split("$")[0].replaceAll(".", "/");
            if (!findFiles(path.join(dir, "src"), (f, full) => f.isFile() && full.replaceAll("\\", "/").match(new RegExp(`/${rel}\\.(java|kt|scala|groovy)$`)), { depth: 14 }).length) problems.push(`${meta}: ${kind} entry point ${cls} does not exist in the source`);
          }
        }
        for (const m of [].concat(j.mixins || j.mixin || [])) {
          const f = typeof m === "string" ? m : m.config;
          if (f && !findFiles(path.join(dir, "src"), (e) => e.isFile() && e.name === path.basename(f), { depth: 6 }).length) problems.push(`${meta}: mixin file ${f} is missing`);
        }
      } else id = text.match(/modId\s*=\s*"([^"]+)"/)?.[1];
      if (!id) problems.push(`${meta}: no mod id`);
      const gradlew = win ? "gradlew.bat" : "gradlew";
      const gradle = has(dir, gradlew) ? path.join(dir, gradlew) : findExecutableOnPath([win ? "gradle.bat" : "gradle"]);
      // --no-daemon matters: a Gradle daemon that is already running would open the game on the user's screen.
      return {
        id, problems, build: gradle && { command: gradle, args: ["build", "--no-daemon", "--console=plain"] },
        run: gradle && { command: gradle, args: ["runClient", "--no-daemon", "--console=plain"], cwd: dir }, needs: gradle ? null : "Gradle (add the Gradle wrapper to the project)",
        logs: [path.join(dir, "run", "logs", "latest.log"), path.join(dir, "runs", "client", "logs", "latest.log")], crashDirs: [path.join(dir, "run", "crash-reports"), path.join(dir, "runs", "client", "crash-reports")],
        windowTimeoutMs: 600000,
      };
    },
  },
  {
    loader: "bukkit-plugin", match: (d) => ["src/main/resources/plugin.yml", "src/main/resources/paper-plugin.yml"].find((f) => has(d, f)),
    describe(dir, meta) {
      const y = read(path.join(dir, meta));
      const main = y.match(/^main:\s*['"]?([\w.$]+)/m)?.[1];
      const problems = ["name", "version", "main"].filter((k) => !new RegExp(`^${k}:`, "m").test(y)).map((k) => `${meta}: '${k}' is missing`);
      if (main && !["java", "kt"].some((x) => findFiles(path.join(dir, "src"), (e, f) => e.isFile() && f.replaceAll("\\", "/").endsWith(`/${main.replaceAll(".", "/")}.${x}`), { depth: 14 }).length)) problems.push(`${meta}: main class ${main} does not exist in the source`);
      const gradlew = path.join(dir, win ? "gradlew.bat" : "gradlew");
      const mvn = has(dir, "pom.xml") && findExecutableOnPath([win ? "mvn.cmd" : "mvn"]);
      return { id: y.match(/^name:\s*['"]?([^\s'"]+)/m)?.[1], problems, build: fs.existsSync(gradlew) ? { command: gradlew, args: ["build", "--no-daemon", "--console=plain"] } : mvn ? { command: mvn, args: ["-B", "package"] } : null, staticOnly: "A server is not started, because that needs you to accept Minecraft's licence. If the build has a runServer task, run: ghost-test exec -- gradlew runServer --no-daemon" };
    },
  },
  {
    loader: "stardew-smapi", appId: 413150, match: (d) => (has(d, "manifest.json") && /"UniqueID"/i.test(read(path.join(d, "manifest.json"))) ? "manifest.json" : null),
    describe(dir, meta) {
      const j = Object.fromEntries(Object.entries(loose(read(path.join(dir, meta)))).map(([k, v]) => [k.toLowerCase(), v]));
      const problems = ["name", "author", "version", "uniqueid"].filter((k) => !j[k]).map((k) => `manifest.json: '${k}' is missing`);
      if (!j.entrydll && !j.contentpackfor) problems.push("manifest.json: needs either EntryDll or ContentPackFor");
      if (j.contentpackfor && !has(dir, "content.json")) problems.push("content.json is missing");
      return {
        id: j.uniqueid, name: j.name, problems, dll: j.entrydll, exe: win ? "StardewModdingAPI.exe" : "StardewModdingAPI", separateMods: true,
        launch: ({ modsDir }) => ["--mods-path", modsDir, "--no-terminal"], logs: [path.join(appData, "StardewValley", "ErrorLogs", "SMAPI-latest.txt")], saves: [path.join(appData, "StardewValley")],
        dependencies: [...(j.dependencies || []), ...(j.contentpackfor ? [j.contentpackfor] : [])].filter((x) => (x.IsRequired ?? x.isRequired) !== false).map((x) => x.UniqueID || x.uniqueid || x.uniqueID),
      };
    },
  },
  {
    loader: "factorio", appId: 427520, match: (d) => (has(d, "info.json") && /"factorio_version"/.test(read(path.join(d, "info.json"))) ? "info.json" : null),
    describe(dir, meta) {
      const j = loose(read(path.join(dir, meta)));
      const problems = ["name", "version", "title", "author", "factorio_version"].filter((k) => !j[k]).map((k) => `info.json: '${k}' is missing`);
      if (j.version && !/^\d+\.\d+\.\d+$/.test(j.version)) problems.push(`info.json: version must look like 1.2.3, not ${j.version}`);
      return {
        id: j.name, name: j.title, problems, exe: win ? "bin/x64/factorio.exe" : "bin/x64/factorio", separateMods: true, folderName: `${j.name}_${j.version}`,
        prepare: ({ work, modsDir, gameDir }) => {
          fs.writeFileSync(path.join(modsDir, "mod-list.json"), JSON.stringify({ mods: [{ name: "base", enabled: true }, { name: j.name, enabled: true }] }));
          const data = path.join(gameDir, "data").replaceAll("\\", "/");
          fs.writeFileSync(path.join(work, "config.ini"), `[path]\nread-data=${data}\nwrite-data=${path.join(work, "data").replaceAll("\\", "/")}\n[graphics]\nfull-screen=false\n`);
        },
        launch: ({ work, modsDir }) => ["--config", path.join(work, "config.ini"), "--mod-directory", modsDir, "--disable-migration-window"], logs: ({ work }) => [path.join(work, "data", "factorio-current.log")],
      };
    },
  },
  {
    loader: "rimworld", appId: 294100, match: (d) => (has(d, "About", "About.xml") ? "About/About.xml" : null),
    describe(dir, meta) {
      const x = read(path.join(dir, meta));
      const id = xmlTag(x, "packageId");
      const problems = [...["name", "packageId"].filter((k) => !xmlTag(x, k)).map((k) => `About.xml: <${k}> is missing`), ...(/<supportedVersions>/.test(x) ? [] : ["About.xml: <supportedVersions> is missing"])];
      const deps = [...x.matchAll(/<modDependencies>[\s\S]*?<\/modDependencies>/g)].flatMap((m) => [...m[0].matchAll(/<packageId>([^<]+)/g)].map((y) => y[1]));
      return {
        id, name: xmlTag(x, "name"), problems, exe: win ? "RimWorldWin64.exe" : "RimWorldLinux", installTo: "Mods", dependencies: deps,
        prepare: ({ work }) => {
          fs.mkdirSync(path.join(work, "saves", "Config"), { recursive: true });
          fs.writeFileSync(path.join(work, "saves", "Config", "ModsConfig.xml"), `<?xml version="1.0" encoding="utf-8"?>\n<ModsConfigData>\n  <activeMods>\n${["ludeon.rimworld", ...deps, id].filter(Boolean).map((i) => `    <li>${String(i).toLowerCase()}</li>`).join("\n")}\n  </activeMods>\n</ModsConfigData>\n`);
        },
        launch: ({ work }) => [`-savedatafolder=${path.join(work, "saves")}`, "-quicktest", "-logFile", path.join(work, "player.log")], logs: ({ work }) => [path.join(work, "player.log")],
      };
    },
  },
  {
    loader: "bepinex", match: (d) => codeMod(d, /BepInEx/i, /\[BepInPlugin\(/),
    describe: (dir, meta) => ({ ...pluginInfo(dir, /\[BepInPlugin\(\s*"([^"]+)"\s*,\s*"([^"]+)"/), dll: `${path.basename(meta).replace(/\.\w+$/, "")}.dll`, installTo: "BepInEx/plugins", requires: "BepInEx/core", requiresName: "BepInEx", logs: ({ gameDir }) => [path.join(gameDir, "BepInEx", "LogOutput.log")] }),
  },
  {
    loader: "melonloader", match: (d) => codeMod(d, /MelonLoader/i, /MelonInfo\(/),
    describe: (dir, meta) => ({ ...pluginInfo(dir, /MelonInfo\(\s*typeof\([^)]*\)\s*,\s*"([^"]+)"/), dll: `${path.basename(meta).replace(/\.\w+$/, "")}.dll`, installTo: "Mods", folder: false, requires: "MelonLoader", requiresName: "MelonLoader", logs: ({ gameDir }) => [path.join(gameDir, "MelonLoader", "Latest.log")] }),
  },
  {
    loader: "garrysmod-addon", appId: 4000, match: (d) => (has(d, "addon.json") && has(d, "lua") ? "addon.json" : null),
    // -insecure keeps the game off protected servers, so a test can never risk a ban.
    describe: (dir, meta) => ({ id: path.basename(dir), name: loose(read(path.join(dir, meta))).title, problems: [], exe: win ? "bin/win64/gmod.exe" : "hl2.sh", installTo: "garrysmod/addons", launch: () => ["-insecure", "-windowed", "-w", "1280", "-h", "720", "-novid", "-condebug", "+map", "gm_construct"], logs: ({ gameDir }) => [path.join(gameDir, "garrysmod", "console.log")] }),
  },
  {
    loader: "ue4ss", match: (d) => (has(d, "Scripts", "main.lua") || has(d, "scripts", "main.lua") ? "Scripts/main.lua" : null),
    describe: (dir) => ({ id: path.basename(dir), problems: [], needsInstallPath: "for example: --install \".=Game/Binaries/Win64/ue4ss/Mods/MyMod\"", logs: ({ gameDir }) => findFiles(gameDir, (e) => e.name === "UE4SS.log", { depth: 6 }) }),
  },
  { loader: "minecraft-pack", match: (d) => (has(d, "pack.mcmeta") ? "pack.mcmeta" : null), describe: (dir, meta) => { const p = loose(read(path.join(dir, meta))).pack || {}; return { id: path.basename(dir), problems: p.pack_format == null && p.min_format == null ? ["pack.mcmeta: pack_format is missing"] : [], staticOnly: "Data and resource packs have no program of their own; their files were checked, not played." }; } },
  { loader: "minecraft-bedrock", match: (d) => (has(d, "manifest.json") && /"format_version"/.test(read(path.join(d, "manifest.json"))) && /"modules"/.test(read(path.join(d, "manifest.json"))) ? "manifest.json" : null), describe: (dir, meta) => { const j = loose(read(path.join(dir, meta))); const ids = [j.header?.uuid, ...(j.modules || []).map((m) => m.uuid)]; const problems = []; if (ids.some((i) => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(i || ""))) problems.push("manifest.json: a uuid is missing or malformed"); if (new Set(ids).size !== ids.length) problems.push("manifest.json: every uuid must be different"); for (const m of j.modules || []) if (m.entry && !has(dir, m.entry)) problems.push(`manifest.json: ${m.entry} does not exist`); return { id: j.header?.name, problems, staticOnly: "Bedrock runs as a Store app, which cannot be started on a private desktop; the files were checked, not played." }; } },
];

function codeMod(dir, inProject, inSource) {
  const proj = findFiles(dir, (e) => e.isFile() && /\.csproj$/i.test(e.name), { depth: 3 }).find((f) => inProject.test(read(f)));
  if (proj) return path.relative(dir, proj);
  const src = findFiles(dir, (e) => e.isFile() && /\.cs$/i.test(e.name), { depth: 5 }).find((f) => inSource.test(read(f)));
  return src ? path.relative(dir, findFiles(dir, (e) => e.isFile() && /\.csproj$/i.test(e.name), { depth: 3 })[0] || src) : null;
}
function pluginInfo(dir, re) {
  for (const f of findFiles(dir, (e) => e.isFile() && /\.cs$/i.test(e.name), { depth: 6 })) {
    const m = read(f).match(re);
    if (m) return { id: m[1], name: m[2] || m[1], problems: [] };
  }
  return { id: path.basename(dir), problems: [] }; // the attribute may use constants, which is fine
}

/** Recognises a mod project. "ghost-test.mod.json" in the project overrides or replaces the built-in knowledge. */
export function detectMod(dir) {
  const custom = has(dir, "ghost-test.mod.json") ? loose(read(path.join(dir, "ghost-test.mod.json"))) : null;
  for (const l of LOADERS) {
    let meta;
    try { meta = l.match(dir); } catch { continue; }
    if (!meta) continue;
    let info; // a broken description file is a finding, not a reason to stop recognising the mod
    try {
      info = l.describe(dir, meta);
    } catch (err) {
      info = { id: path.basename(dir), problems: [`${meta}: ${err.message}`], staticOnly: "The mod's own description file cannot be read, so nothing else was tried." };
    }
    return { loader: l.loader, appId: l.appId, meta, dir, custom, ...info };
  }
  return custom ? { loader: "custom", dir, custom, id: custom.id || path.basename(dir), problems: [] } : null;
}

export function steamRoots() {
  const roots = [];
  if (win) {
    try { roots.push(execFileSync("reg.exe", ["query", "HKCU\\Software\\Valve\\Steam", "/v", "SteamPath"], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).match(/REG_SZ\s+(.+)/)?.[1].trim()); } catch { /* no Steam */ }
  } else roots.push(path.join(os.homedir(), process.platform === "darwin" ? "Library/Application Support/Steam" : ".local/share/Steam"), path.join(os.homedir(), ".steam/steam"));
  if (process.env.GHOST_TEST_STEAM) roots.unshift(process.env.GHOST_TEST_STEAM);
  return roots.filter((r) => r && fs.existsSync(r));
}

/** Steam app id for an installed game folder, or the folder for a known app id. */
export function findSteamGame({ appId, dir }) {
  for (const r of steamRoots()) {
    const libs = [r, ...[...read(path.join(r, "steamapps", "libraryfolders.vdf")).matchAll(/"path"\s+"([^"]+)"/g)].map((m) => m[1].replace(/\\\\/g, "\\"))];
    for (const lib of new Set(libs)) {
      const apps = path.join(lib, "steamapps");
      for (const f of appId ? [`appmanifest_${appId}.acf`] : list(apps).filter((n) => /^appmanifest_\d+\.acf$/.test(n))) {
        const folder = read(path.join(apps, f)).match(/"installdir"\s+"([^"]+)"/)?.[1];
        const full = folder && path.join(apps, "common", folder);
        if (!full || !fs.existsSync(full)) continue;
        const rel = dir && path.relative(full, dir);
        if (!dir || rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return { dir: full, appId: Number(f.match(/\d+/)[0]), steam: r };
      }
    }
  }
  return null;
}

const ANTI_CHEAT = /^(EasyAntiCheat.*|BattlEye|start_protected_game\.exe|EAAntiCheat.*|.*_BE\.exe|PunkBuster|pbsvc\.exe|nProtect|GameGuard|XIGNCODE|vgk\.sys|ACE-.*|AntiCheatExpert)$/i;
export const findAntiCheat = (dir) => findFiles(dir, (e) => ANTI_CHEAT.test(e.name), { depth: 3, limit: 30000 })[0] || null;

/** Checks that need no game: every JSON, XML and Lua file must at least be well formed. */
async function checkFiles(dir, mod) {
  const problems = [...(mod.problems || []).filter(Boolean)];
  const files = findFiles(dir, (e) => e.isFile() && /\.(json|mcmeta|lua)$/i.test(e.name), { depth: 12, skip: /^(node_modules|\.git|\.gradle|\.idea|\.vs|bin|obj|build|out|run|runs|libs)$/ }).slice(0, 4000);
  const strict = mod.loader === "minecraft-pack" || mod.loader === "factorio";
  for (const f of files.filter((x) => !/\.lua$/i.test(x))) {
    try { (strict ? JSON.parse : loose)(read(f)); } catch (err) { problems.push(`${path.relative(dir, f)}: ${err.message}`); }
  }
  const luac = findExecutableOnPath(["luac", "luac5.4", "luac5.3", "luac5.2", "luac5.1", "luajit"]);
  const lua = files.filter((x) => /\.lua$/i.test(x));
  if (luac) {
    for (const f of lua) {
      try { execFileSync(luac, /luajit/i.test(luac) ? ["-bl", f] : ["-p", f], { stdio: "pipe", windowsHide: true }); } catch (err) { problems.push(`${path.relative(dir, f)}: ${String(err.stderr || err.message).trim().split("\n")[0]}`); }
    }
  }
  return { problems, checkedFiles: files.length, note: lua.length && !luac ? `${lua.length} Lua file(s) were not syntax checked because no Lua compiler is installed; the game itself will still report errors in them.` : null };
}

const MOD_LOG = [
  /^\[(Error|Fatal)\s*:.+/, // BepInEx
  /^\[\d\d:\d\d:\d\d (ERROR|ALERT)\s+.+/, // SMAPI
  /^\[[^\]]+\]\s*\[[^\]]*\/(ERROR|FATAL)\].+/, // Minecraft
  /^\s*[\d.]+ Error .+/, // Factorio
  /^\[[\d:.]+\] \[(ERROR|.+)\].*(Exception|failed to load).*/i, // MelonLoader
  /^\s*(XML error|Could not (load|resolve|find)|Failed to (find|load)|Error while instantiating|Config error).+/, // RimWorld
  /\battempt to (index|call|compare|perform arithmetic|concatenate)\b.+/, // Lua
  /^\s*\[ERROR\] .+/, // Source, generic
  /^(Exception|Error): .+/,
];
// Times and addresses differ between two runs of the same game, so they are ignored when comparing.
const sameIssue = (t) => t.replace(/\d+/g, "#").replace(/#x[#a-f]+/gi, "#").trim();

function readNew(files) {
  return files.map(({ file, size, head }) => {
    const text = read(file);
    return head && text.length >= size && text.startsWith(head) ? text.slice(size) : text;
  }).join("\n");
}

/**
 * Tests a mod: checks its files, builds it, starts the real game with only this mod out of sight, and reads the
 * loader's log. If errors appear, the game is started once more without the mod to see which ones it caused.
 */
export async function runModTest({ dir, mod, options, actions, artifactsDir, onStep }) {
  const c = { ...mod.custom, ...options.overrides };
  const warnings = [];
  const phases = {};
  const base = { adapter: "mod", mod: { loader: mod.loader, id: mod.id, name: mod.name }, phases, artifacts: [] };
  const fail = (problems, extra = {}) => ({ ...base, ok: false, problems, warnings, summary: `${problems.length} problem(s): ${problems[0]}`, ...extra });

  onStep("Checking the mod's files");
  const files = await checkFiles(dir, mod);
  phases.files = { ok: files.problems.length === 0, checked: files.checkedFiles };
  if (files.note) warnings.push(files.note);
  if (files.problems.length) return fail(files.problems);

  const csproj = findFiles(dir, (e) => e.isFile() && /\.csproj$/i.test(e.name), { depth: 3 })[0];
  // The Stardew build package copies the mod into the user's real game unless told not to.
  const build = c.build ? { command: c.build, args: [], shell: true } : mod.build || (csproj && mod.dll && findExecutableOnPath(["dotnet"]) ? { command: "dotnet", args: ["build", csproj, "-nologo", "-p:EnableModDeploy=false", "-p:EnableModZip=false"] } : null);
  if (build && !options.noBuild) {
    onStep("Building the mod");
    const r = await runSilentCommand({ command: build.command, args: build.args, cwd: dir, timeoutMs: 1_200_000, artifactsDir: path.join(artifactsDir, "build"), shell: win && (build.shell || /\.(bat|cmd)$/i.test(build.command)), adapter: "mod" });
    phases.build = { ok: r.ok, durationMs: r.durationMs };
    if (!r.ok) return fail([`Build failed: ${findLogIssues(`${r.stdout}\n${r.stderr}`)[0] || r.summary}`], { stdout: r.stdout, stderr: r.stderr, artifacts: r.artifacts });
  }
  // Not playing is only acceptable when there is nothing to play; otherwise it must not look like a pass.
  const stop = (reason, fine = false) => ({ ...base, ok: fine, skipped: !fine, played: false, warnings: [...warnings, `The game was not started: ${reason}`], honestLimitation: `Only the mod's files${phases.build ? " and build" : ""} were checked. ${reason}`, summary: `Mod files${phases.build ? " and build" : ""} are fine, but the mod was not tried in the game. ${reason}` });
  if (mod.staticOnly && !c.game) return stop(mod.staticOnly, true);
  if (options.noPlay) return stop("--no-play was given.", true);

  // --- Find the game
  let gameDir = null;
  let exe = null;
  if (mod.run && !c.game) {
    exe = mod.run.command;
    gameDir = dir;
  } else {
    const given = c.game && path.resolve(c.configDir || dir, c.game);
    if (given && !fs.existsSync(given)) return fail([`Game not found: ${given}`]);
    if (given && fs.statSync(given).isFile()) { exe = given; gameDir = c.gameDir ? path.resolve(dir, c.gameDir) : path.dirname(given); } else gameDir = given || (mod.appId && findSteamGame({ appId: mod.appId })?.dir);
    if (!gameDir) return stop(mod.needs ? `Needs ${mod.needs}.` : "The game was not found. Tell me where it is with --game <folder or program>.");
    if (!exe && mod.exe) exe = path.join(gameDir, mod.exe);
    if (!exe) {
      const top = list(gameDir).filter((n) => (win ? /\.exe$/i.test(n) && !/crash|unins|setup|redist|launcher|helper/i.test(n) : /\.(x86_64|sh)$/.test(n)));
      const unity = top.find((n) => has(gameDir, `${n.replace(/\.\w+$/, "")}_Data`));
      exe = unity || top.length === 1 ? path.join(gameDir, unity || top[0]) : null;
    }
    if (!exe || !fs.existsSync(exe)) return stop(mod.loader === "stardew-smapi" ? "SMAPI is not installed in the game folder." : "Could not tell which program starts the game. Pass it with --game <program>.");
    if (mod.requires && !has(gameDir, mod.requires)) return stop(`${mod.requiresName} is not installed in ${gameDir}.`);
    const cheat = findAntiCheat(gameDir);
    if (cheat && !options.allowAnticheat) return stop(`This game has anti-cheat (${path.basename(cheat)}). Starting it with a mod could get your account banned, so it was not started. If the game has an official way to play modded or offline, use that program with --game and pass --allow-anticheat.`);
  }

  const repaired = repairInterruptedRuns();
  if (repaired.length) warnings.push(`Cleaned up after ${repaired.length} earlier run(s) that were interrupted.`);
  const steam = mod.run ? null : findSteamGame({ dir: gameDir });
  const windowed = has(gameDir, "UnityPlayer.dll") ? "unity" : null;

  const play = async (withMod, outDir, steps) => {
    const guard = new StateGuard({ artifactsDir: outDir });
    const work = createTempDir("ghost-test-mod-");
    try {
      const modsDir = path.join(work, "mods");
      fs.mkdirSync(modsDir, { recursive: true });
      const ctx = { work, modsDir, gameDir };
      // --- Protect the user's saves and settings before anything starts
      const u = unityState(exe);
      const saves = [...(c.saves || []).map((s) => path.resolve(dir, expand(s))), ...(mod.saves || []), ...(u?.dirs || [])];
      if (steam) for (const user of list(path.join(steam.steam, "userdata"))) if (has(steam.steam, "userdata", user, String(steam.appId))) saves.push(path.join(steam.steam, "userdata", user, String(steam.appId)));
      if (!options.noSaveGuard) {
        try { for (const s of saves) guard.protectDir(s); } catch (err) { return { refused: `Your saves could not be backed up first (${err.message}). Pass --no-save-guard to run anyway.` }; }
        for (const k of [...(u?.keys || []), ...(c.registry || [])]) guard.protectKey(k);
      }
      // --- Put the mod in place
      const payload = collectPayload(dir, mod, c);
      if (!payload) return { refused: `${mod.dll} was not found. Build the mod first.` };
      if (withMod) {
        const installs = c.install?.length ? c.install.map((i) => (typeof i === "string" ? { from: i.split("=")[0], to: i.split("=")[1] } : i)) : null;
        if (installs) {
          for (const i of installs) {
            const to = installPlace(gameDir, i.to);
            if (!to) return { refused: `--install must point to a place inside the game folder, or to a game's folder in your own data such as %APPDATA%\\Game\\Mods\\MyMod: ${i.to}` };
            guard.install(path.resolve(dir, i.from), to);
          }
        } else if (mod.separateMods) for (const [from, rel] of payload) fs.cpSync(from, path.join(modsDir, mod.folderName || mod.id, rel), { recursive: true });
        else if (mod.installTo) {
          const stage = path.join(work, "stage");
          for (const [from, rel] of payload) fs.cpSync(from, path.join(stage, rel), { recursive: true });
          if (mod.folder === false) for (const n of list(stage)) guard.install(path.join(stage, n), path.join(gameDir, mod.installTo, n));
          else guard.install(stage, path.join(gameDir, mod.installTo, `${path.basename(dir)}`));
        } else if (!mod.run) return { refused: `Where the mod belongs in the game is not known. Pass --install "<file>=<place in the game folder>"${mod.needsInstallPath ? `, ${mod.needsInstallPath}` : ""}.` };
        if (mod.separateMods && mod.dependencies?.length) for (const d of findDependencies(gameDir, mod.dependencies)) fs.cpSync(d.dir, path.join(modsDir, path.basename(d.dir)), { recursive: true });
      }
      mod.prepare?.(ctx);
      const logFiles = [...(typeof mod.logs === "function" ? mod.logs(ctx) : mod.logs || []), ...(c.logs || []).map((l) => path.resolve(gameDir, expand(l)))];
      const snapshot = logFiles.map((file) => { const t = read(file); return { file, size: t.length, head: t.slice(0, 400) }; });
      const began = Date.now();
      const env = { ...c.env };
      // Without these, Steam games ask Steam to start them again, and that copy would open on the user's screen.
      if (steam) { env.SteamAppId = String(steam.appId); env.SteamGameId = String(steam.appId); }
      const args = [...(mod.run && !c.game ? mod.run.args : mod.launch?.(ctx) || []), ...(c.args || []), ...(options.launchArgs || [])];
      const r = await runAppTest({
        ...options.app, clipboard: "protect", artifactsDir: outDir, actions: steps, timeoutMs: options.timeoutMs, ignoreLog: options.ignoreLog,
        spec: { command: exe, args, cwd: mod.run?.cwd || gameDir, env, windowTimeoutMs: mod.windowTimeoutMs || 240000, kind: windowed === "unity" ? "unity-player" : undefined },
        settleMs: options.settleMs ?? 8000, onStep, stateGuarded: true,
      });
      const log = readNew(snapshot.filter((s) => { try { return fs.statSync(s.file).mtimeMs >= began - 2000; } catch { return false; } }));
      if (log) { fs.writeFileSync(path.join(outDir, "game.log"), log); r.artifacts.push(path.join(outDir, "game.log")); }
      const crashes = (mod.crashDirs || []).flatMap((d) => findFiles(d, (e) => e.isFile(), { depth: 1 }).filter((f) => fs.statSync(f).mtimeMs >= began));
      const issues = new Set([...findLogIssues(log, options.ignoreLog), ...log.split(/\r?\n/).filter((l) => MOD_LOG.some((p) => p.test(l)) && !(options.ignoreLog || []).some((i) => l.includes(i))).map((l) => l.trim().slice(0, 400)), ...crashes.map((f) => `Crash report: ${read(f).match(/^Description: .*$/m)?.[0] || path.basename(f)}`)]);
      return { r, log, issues: [...issues], sawLog: Boolean(log) };
    } finally {
      const back = guard.restore();
      if (back.errors.length) warnings.push(`Could not put everything back (${back.errors[0]}). Your originals are safe in ${back.backupKeptAt} and will be restored on the next run.`);
      removeDirSafe(work);
    }
  };

  onStep("Starting the game with the mod");
  const run = await play(true, artifactsDir, actions);
  if (run.refused) return stop(run.refused);
  const { r } = run;
  if (r.skipped) return { ...r, ...base, summary: r.summary };
  const text = `${run.log}\n${r.stdout}\n${r.stderr}`;
  const marker = c.loadedText || mod.id || mod.name;
  const loaded = [marker, !c.loadedText && mod.name].filter(Boolean).some((m) => text.toLowerCase().includes(String(m).toLowerCase()));
  let problems = [...(r.problems || []), ...run.issues];
  let baseline = null;
  if (problems.length && !options.noBaseline && !mod.run) {
    onStep("Starting the game without the mod, to see which problems it caused");
    const b = await play(false, path.join(artifactsDir, "without-mod"), []);
    if (b.r) {
      const known = new Set([...(b.r.problems || []), ...b.issues].map(sameIssue));
      const shared = problems.filter((p) => known.has(sameIssue(p)));
      problems = problems.filter((p) => !known.has(sameIssue(p)));
      baseline = { ran: true, alsoWithoutMod: shared };
      if (shared.length) warnings.push(`${shared.length} problem(s) also happen without the mod, so they are not counted against it.`);
    }
  }
  if (!loaded && (run.sawLog || c.loadedText)) problems.unshift(`The game never mentioned "${marker}" in its log, so the mod was probably not loaded`);
  else if (!loaded) warnings.push("The game wrote no log, so there is no proof that the mod was loaded. Add an action that checks something the mod changes.");
  if (steam) warnings.push("Steam may have shown you as playing this game while the test ran.");
  phases.game = { ok: problems.length === 0, loaded };
  return {
    ...r, ...base, played: true, ok: problems.length === 0 && r.isolation?.leakedWindows?.length === 0, problems, warnings: [...warnings, ...(r.warnings || [])], artifacts: r.artifacts,
    mod: { ...base.mod, loaded, baseline },
    summary: problems.length ? `${problems.length} problem(s) with the mod: ${problems[0]}` : `The mod ${loaded ? "loaded and " : ""}ran in the real game without problems (${r.actions?.length || 0} step(s)).`,
  };
}

function expand(s) {
  return String(s).replace(/^~(?=[\\/])/, os.homedir()).replace(/%(\w+)%/g, (m, k) => process.env[k] ?? m);
}

/** Where an --install may go: inside the game, or a game's own folder in the user's data (some games keep mods there). */
export function installPlace(gameDir, target) {
  if (!target) return null;
  const inside = (root, full) => { const r = path.relative(root, full); return r && !r.startsWith("..") && !path.isAbsolute(r) ? r.split(/[\\/]/) : null; };
  const wanted = expand(target);
  const full = path.resolve(gameDir, wanted);
  if (inside(gameDir, full)) return full;
  if (!path.isAbsolute(wanted)) return null; // "../" is a mistake, not a choice
  const home = os.homedir();
  const roots = [process.env.APPDATA, process.env.LOCALAPPDATA, process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}Low`, path.join(home, "Documents"), path.join(home, "OneDrive", "Documents"), path.join(home, "Saved Games"), path.join(home, "Library", "Application Support"), path.join(home, ".local", "share"), path.join(home, ".config"), path.join(home, ".minecraft")].filter(Boolean);
  // At least Game/Mods/Thing deep, and never where programs are started from or settings of other software live.
  const parts = roots.map((r) => inside(r, full)).find(Boolean);
  if (!parts || parts.length < 2 || /^(microsoft|autostart|systemd|programs|packages|temp|com\.apple.*|npm|claude|code|cursor)$/i.test(parts[0])) return null;
  return full;
}

/** What has to be copied into the game: built program files plus data, never source code or build folders. */
function collectPayload(dir, mod, c) {
  if (c.install?.length || mod.run) return [];
  if (!mod.dll) return [[dir, "."]].flatMap(() => list(dir).filter((n) => !/^(\.git.*|\.vs|\.vscode|\.idea|node_modules|\.ghost-test|ghost-test\.mod\.json|Source)$/i.test(n)).map((n) => [path.join(dir, n), n]));
  const dll = findFiles(dir, (e) => e.isFile() && e.name.toLowerCase() === mod.dll.toLowerCase(), { depth: 7 })[0];
  if (!dll) return null;
  const out = path.dirname(dll);
  const files = list(out).filter((n) => !/\.(pdb|deps\.json|runtimeconfig\.json)$/i.test(n)).map((n) => [path.join(out, n), n]);
  if (mod.meta && has(dir, mod.meta) && mod.meta === "manifest.json" && !has(out, "manifest.json")) files.push([path.join(dir, "manifest.json"), "manifest.json"]);
  for (const extra of ["assets", "i18n"]) if (has(dir, extra) && !has(out, extra)) files.push([path.join(dir, extra), extra]);
  return files;
}

/** Required companion mods, taken from the user's own Mods folder (copied, never changed). */
function findDependencies(gameDir, ids) {
  const wanted = new Set(ids.filter(Boolean).map((i) => i.toLowerCase()));
  return findFiles(path.join(gameDir, "Mods"), (e) => e.isFile() && e.name === "manifest.json", { depth: 3 })
    .map((f) => { try { const j = loose(read(f)); return { id: String(j.UniqueID || j.uniqueId || ""), dir: path.dirname(f) }; } catch { return { id: "", dir: "" }; } })
    .filter((m) => wanted.has(m.id.toLowerCase()));
}
