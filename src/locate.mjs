import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { findExecutableOnPath } from "./utils.mjs";

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const list = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
const read = (f) => { try { return fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""); } catch { return ""; } };
const mtime = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
const win = process.platform === "win32";
const mac = process.platform === "darwin";
const home = os.homedir();

/** Lists files below a folder that match, newest first. Bounded so that a huge tree cannot stall a run. */
export function findFiles(root, match, { depth = 6, skip = /^(node_modules|\.git|obj|ref|Library|Intermediate)$/, limit = 20000 } = {}) {
  const out = [];
  let seen = 0;
  const visit = (dir, d) => {
    for (const e of list(dir)) {
      if (++seen > limit) return;
      const full = path.join(dir, e.name);
      if (match(e, full)) out.push(full);
      else if (e.isDirectory() && d > 0 && !skip.test(e.name)) visit(full, d - 1);
    }
  };
  visit(root, depth);
  return out.sort((a, b) => mtime(b) - mtime(a));
}

function programDirs() {
  return [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")].filter(Boolean);
}

export function findGodot() {
  if (process.env.GHOST_TEST_GODOT) return isFile(process.env.GHOST_TEST_GODOT) ? process.env.GHOST_TEST_GODOT : null;
  const onPath = findExecutableOnPath(win ? ["godot.exe", "godot4.exe"] : ["godot4", "godot"]);
  if (onPath) return onPath;
  if (mac) {
    return ["/Applications/Godot.app", "/Applications/Godot_mono.app", path.join(home, "Applications/Godot.app")]
      .map((a) => path.join(a, "Contents/MacOS/Godot")).find(isFile) || null;
  }
  const dirs = win
    ? [...programDirs().flatMap((d) => [path.join(d, "Godot"), path.join(d, "Steam", "steamapps", "common", "Godot Engine")]),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages"), path.join(home, "scoop", "apps", "godot", "current"), "C:\\Godot"]
    : [path.join(home, ".local/bin"), "/opt/godot", path.join(home, ".local/share/Steam/steamapps/common/Godot Engine")];
  for (const d of dirs.filter(Boolean)) {
    const winget = /WinGet/.test(d);
    const roots = winget ? list(d).filter((e) => /godot/i.test(e.name)).map((e) => path.join(d, e.name)) : [d];
    for (const r of roots) {
      const hit = findFiles(r, (e) => e.isFile() && (win ? /^godot.*\.exe$/i.test(e.name) && !/console/i.test(e.name) : /^godot/i.test(e.name) && !/\.\w{2,4}$/.test(e.name)), { depth: 2 })[0];
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Finds the Unity editor for a project. Only the exact version counts: a newer editor would silently
 * upgrade the user's project files.
 */
export function findUnity(version) {
  if (process.env.GHOST_TEST_UNITY) return isFile(process.env.GHOST_TEST_UNITY) ? process.env.GHOST_TEST_UNITY : null;
  const rel = win ? "Editor/Unity.exe" : mac ? "Unity.app/Contents/MacOS/Unity" : "Editor/Unity";
  const roots = win ? programDirs().map((d) => path.join(d, "Unity", "Hub", "Editor")) : mac ? ["/Applications/Unity/Hub/Editor"] : [path.join(home, "Unity/Hub/Editor")];
  const hubCfg = win ? process.env.APPDATA && path.join(process.env.APPDATA, "UnityHub") : path.join(home, mac ? "Library/Application Support/UnityHub" : ".config/UnityHub");
  if (hubCfg) {
    try {
      const extra = JSON.parse(read(path.join(hubCfg, "secondaryInstallPath.json")) || '""');
      if (extra) roots.push(extra);
    } catch { /* no custom install location */ }
  }
  if (version) for (const r of roots) if (isFile(path.join(r, version, rel))) return path.join(r, version, rel);
  return findExecutableOnPath(["Unity"]);
}

export function installedUnityVersions() {
  const roots = win ? programDirs().map((d) => path.join(d, "Unity", "Hub", "Editor")) : mac ? ["/Applications/Unity/Hub/Editor"] : [path.join(home, "Unity/Hub/Editor")];
  return roots.flatMap((r) => list(r).filter((e) => e.isDirectory()).map((e) => e.name));
}

/** Finds the command-line Unreal editor that a .uproject asks for ("EngineAssociation"). */
export function findUnreal(uproject) {
  if (process.env.GHOST_TEST_UNREAL) return isFile(process.env.GHOST_TEST_UNREAL) ? process.env.GHOST_TEST_UNREAL : null;
  let wanted = "";
  try { wanted = JSON.parse(read(uproject)).EngineAssociation || ""; } catch { /* unreadable project file */ }
  const roots = [];
  if (win) {
    if (/^\{/.test(wanted)) {
      try {
        const out = execFileSync("reg.exe", ["query", "HKCU\\Software\\Epic Games\\Unreal Engine\\Builds", "/v", wanted], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        roots.push(out.match(/REG_SZ\s+(.+)/)?.[1].trim());
      } catch { /* not a registered source build */ }
    }
    try {
      const dat = JSON.parse(read(path.join(process.env.PROGRAMDATA || "C:\\ProgramData", "Epic", "UnrealEngineLauncher", "LauncherInstalled.dat")));
      for (const i of dat.InstallationList || []) if (i.AppName === `UE_${wanted}`) roots.push(i.InstallLocation);
    } catch { /* launcher not installed */ }
    roots.push(...programDirs().map((d) => path.join(d, "Epic Games", `UE_${wanted}`)));
  } else roots.push(mac ? `/Users/Shared/Epic Games/UE_${wanted}` : path.join(home, "UnrealEngine"));
  const plat = win ? "Win64" : mac ? "Mac" : "Linux";
  for (const r of roots.filter(Boolean)) {
    for (const n of ["UnrealEditor-Cmd", "UE4Editor-Cmd"]) {
      const f = path.join(r, "Engine", "Binaries", plat, win ? `${n}.exe` : n);
      if (isFile(f)) return f;
    }
  }
  return findExecutableOnPath(["UnrealEditor-Cmd", "UE4Editor-Cmd"]);
}

/** The program inside a macOS .app bundle. */
export function macBundleExecutable(bundle) {
  const dir = path.join(bundle, "Contents", "MacOS");
  let name = null;
  try {
    name = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleExecutable", "raw", "-o", "-", path.join(bundle, "Contents", "Info.plist")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    name = read(path.join(bundle, "Contents", "Info.plist")).match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)/)?.[1];
  }
  const f = name && path.join(dir, name);
  return f && isFile(f) ? f : list(dir).filter((e) => e.isFile()).map((e) => path.join(dir, e.name))[0] || null;
}

/** Where a Windows .lnk shortcut points, and with which arguments. */
export function resolveShortcut(file) {
  const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:GHOST_LNK); [Console]::OutputEncoding=[Text.Encoding]::UTF8; ConvertTo-Json @($s.TargetPath,$s.Arguments,$s.WorkingDirectory)`;
  try {
    const [target, args, cwd] = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, env: { ...process.env, GHOST_LNK: file }, stdio: ["ignore", "pipe", "ignore"] }));
    return target ? { target, args: splitArgs(args), cwd: cwd || null } : null;
  } catch {
    return null;
  }
}

function splitArgs(s) {
  return [...String(s || "").matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/**
 * Looks in a project folder for a desktop app: the framework, the newest built program, and if there is
 * no build yet, the command that makes one. Returns null when the folder holds no desktop app.
 */
export function findDesktopApp(dir) {
  const entries = list(dir);
  const names = new Set(entries.map((e) => e.name));
  const exe = win ? ".exe" : "";

  if (mac && dir.endsWith(".app") && names.has("Contents")) return { framework: "mac-app", command: macBundleExecutable(dir), args: [] };

  // Built games ship as a folder; the program sits next to its engine files.
  if (names.has("UnityPlayer.dll")) {
    const g = entries.find((e) => /\.exe$/i.test(e.name) && names.has(`${e.name.slice(0, -4)}_Data`));
    if (g) return { framework: "unity-player", command: path.join(dir, g.name), args: [] };
  }
  if (names.has("Engine") && fs.existsSync(path.join(dir, "Engine", "Binaries")) && !entries.some((e) => /\.uproject$/i.test(e.name))) {
    const g = entries.find((e) => e.isFile() && (win ? /\.exe$/i.test(e.name) : /\.sh$/.test(e.name)));
    if (g) return { framework: "unreal-game", command: path.join(dir, g.name), args: ["-windowed", "-ResX=1280", "-ResY=720", "-unattended", "-nosplash"] };
  }

  const pkg = names.has("package.json") ? safeJson(path.join(dir, "package.json")) : null;
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  if (deps.electron || deps["electron-nightly"]) {
    const mod = path.join(dir, "node_modules", "electron");
    const rel = read(path.join(mod, "path.txt")).trim() || (win ? "electron.exe" : mac ? "Electron.app/Contents/MacOS/Electron" : "electron");
    const command = path.join(mod, "dist", rel);
    const main = path.join(dir, pkg.main || "index.js");
    if (!isFile(command)) return { framework: "electron", command: null, build: "npm install" };
    if (!isFile(main) && !isFile(`${main}.js`)) return { framework: "electron", command: null, build: pkg.scripts?.build ? "npm run build" : "npm install" };
    return { framework: "electron", kind: "electron", command, args: [dir] };
  }

  const tauriConf = ["src-tauri/tauri.conf.json", "tauri.conf.json"].map((f) => path.join(dir, f)).find(isFile);
  if (tauriConf) {
    const root = path.dirname(tauriConf);
    const cfg = safeJson(tauriConf) || {};
    const crate = read(path.join(root, "Cargo.toml")).match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
    const wanted = [cfg.productName, cfg.package?.productName, crate].filter(Boolean).map((n) => `${n}${exe}`.toLowerCase());
    // Only a release build: a debug build shows an error page unless its dev server is running.
    const hit = list(path.join(root, "target", "release")).find((e) => e.isFile() && wanted.includes(e.name.toLowerCase()));
    return { framework: "tauri", command: hit ? path.join(root, "target", "release", hit.name) : null, args: [], build: "npx tauri build --no-bundle" };
  }

  if (names.has("pubspec.yaml") && /sdk:\s*flutter/.test(read(path.join(dir, "pubspec.yaml")))) {
    const name = read(path.join(dir, "pubspec.yaml")).match(/^name:\s*(\S+)/m)?.[1];
    const plat = win ? "windows" : mac ? "macos" : "linux";
    if (!names.has(plat)) return null;
    const hit = findFiles(path.join(dir, "build", plat), (e) => (mac ? e.name.endsWith(".app") : e.isFile() && e.name === `${name}${exe}`), { depth: 7 })[0];
    return { framework: "flutter", command: hit ? (mac ? macBundleExecutable(hit) : hit) : null, args: [], build: `flutter build ${plat}` };
  }

  if (win) {
    const projects = findFiles(dir, (e) => e.isFile() && /\.(cs|vb|fs)proj$/i.test(e.name), { depth: 3 });
    for (const p of projects) {
      const xml = read(p);
      if (!/<OutputType>\s*WinExe|<UseWPF>\s*true|<UseWindowsForms>\s*true|<UseWinUI>\s*true|<UseMaui>\s*true/i.test(xml) || /<IsTestProject>\s*true|Microsoft\.NET\.Test\.Sdk/i.test(xml)) continue;
      const name = xml.match(/<AssemblyName>\s*([^<$]+?)\s*</i)?.[1] || path.basename(p).replace(/\.\w+$/, "");
      const hit = findFiles(path.join(path.dirname(p), "bin"), (e) => e.isFile() && e.name.toLowerCase() === `${name}.exe`.toLowerCase(), { depth: 6 })[0];
      return { framework: "dotnet", command: hit || null, args: [], build: `dotnet build "${path.relative(dir, p) || p}"` };
    }
  }
  if (mac) {
    const app = entries.find((e) => e.name.endsWith(".app")) || null;
    const built = app ? path.join(dir, app.name) : findFiles(dir, (e) => e.name.endsWith(".app"), { depth: 5 })[0];
    if (built) return { framework: "mac-app", command: macBundleExecutable(built), args: [] };
    if (entries.some((e) => /\.xcodeproj$/.test(e.name))) return { framework: "xcode", command: null, build: "xcodebuild -derivedDataPath build build" };
  }
  return null;
}

function safeJson(f) {
  try { return JSON.parse(read(f)); } catch { return null; }
}

/** A VS Code compatible editor to try an extension in: VS Code itself, or a fork such as Cursor. */
export function findEditor() {
  if (process.env.GHOST_TEST_EDITOR) return isFile(process.env.GHOST_TEST_EDITOR) ? process.env.GHOST_TEST_EDITOR : null;
  const candidates = win
    ? programDirs().flatMap((d) => [["Microsoft VS Code", "Code.exe"], ["Microsoft VS Code Insiders", "Code - Insiders.exe"], ["VSCodium", "VSCodium.exe"], ["cursor", "Cursor.exe"], ["Windsurf", "Windsurf.exe"]].map((p) => path.join(d, ...p)))
    : mac ? ["Visual Studio Code", "VSCodium", "Cursor", "Windsurf"].map((n) => `/Applications/${n}.app/Contents/MacOS/Electron`)
      : ["/usr/share/code/code", "/opt/visual-studio-code/code", "/usr/share/codium/codium", "/snap/code/current/usr/share/code/code"];
  return candidates.find(isFile) || null;
}

/** The LOVE 2D runtime, which plays a folder of Lua files. */
export function findLove() {
  if (process.env.GHOST_TEST_LOVE) return process.env.GHOST_TEST_LOVE;
  return findExecutableOnPath(["love"]) || (win ? programDirs().map((d) => path.join(d, "LOVE", "love.exe")) : ["/Applications/love.app/Contents/MacOS/love"]).find(isFile) || null;
}
