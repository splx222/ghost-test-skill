import fs from "node:fs";
import path from "node:path";
import { findExecutableOnPath } from "./utils.mjs";
import { findDesktopApp, findGodot, findUnity, findUnreal, installedUnityVersions, findEditor, findLove, macBundleExecutable, resolveShortcut } from "./locate.mjs";
import { detectMod } from "./mods.mjs";
import { inspectPe } from "./native/windows.mjs";

const APP_NOTES = "Real desktop app. It runs with real rendering, input and sound measurement where the user can neither see nor hear it.";
const APP_FLAGS = ["private desktop", "audio sessions muted from launch", "input sent only to the app"];

function buildAppDetection(target, { framework = "native", kind, command, args = [], cwd, build }) {
  return {
    type: "desktop-app", adapter: "app", framework, kind, target, name: path.basename(target),
    app: command ? { command, args, cwd: cwd || path.dirname(command), kind } : null,
    buildCommand: build || null, silentFlags: APP_FLAGS,
    notes: command ? APP_NOTES : `${framework} app detected, but there is no build to run yet. Build it first: ${build}`,
  };
}

/** Programs given directly by path: .exe, .app, .lnk, .jar, .AppImage, scripts and Unix binaries. */
function detectProgram(file, ext) {
  if (ext === ".lnk") {
    const s = resolveShortcut(file);
    if (!s) return null;
    const inner = detectProgram(s.target, path.extname(s.target).toLowerCase());
    return inner?.app ? { ...inner, app: { ...inner.app, args: [...inner.app.args, ...s.args], cwd: s.cwd || inner.app.cwd } } : inner;
  }
  if (ext === ".jar") {
    const java = findExecutableOnPath(["java"]);
    return java ? buildAppDetection(file, { framework: "java", command: java, args: ["-jar", file], cwd: path.dirname(file) }) : null;
  }
  if (process.platform === "win32" && ext === ".exe") {
    const pe = inspectPe(file);
    if (!pe.valid) return null;
    if (pe.gui) return buildAppDetection(file, { framework: pe.unity ? "unity-player" : pe.electron ? "electron" : pe.wpfFramework ? "wpf" : pe.managed ? "dotnet" : "native", command: file });
    return commandDetection(file);
  }
  if (process.platform === "linux" && ext === ".appimage") return buildAppDetection(file, { framework: "appimage", command: file });
  if (process.platform !== "win32" && !ext) {
    try { fs.accessSync(file, fs.constants.X_OK); return commandDetection(file); } catch { return null; }
  }
  if (process.platform === "win32" ? /^\.(bat|cmd)$/.test(ext) : ext === ".sh") return commandDetection(file);
  return null;
}

// File types that cannot be run out of sight, and what to test instead.
const INSTALLER = "Installing it would change this computer for good, so it is not run. Test the program that it installs (its .exe or project folder) instead.";
const PHONE = "Phone apps need an emulator. Test the web or desktop build of the app here, or start an emulator without a window (emulator -avd <name> -no-window -no-audio) and drive it with: ghost-test exec -- adb ...";
const CANNOT_RUN = {
  ".msi": INSTALLER, ".pkg": INSTALLER, ".deb": INSTALLER, ".rpm": INSTALLER, ".dmg": INSTALLER,
  ".msix": "Store packages always open on the user's own screen. Test the unpackaged .exe from the build folder instead.",
  ".appx": "Store packages always open on the user's own screen. Test the unpackaged .exe from the build folder instead.",
  ".apk": PHONE, ".aab": PHONE, ".ipa": PHONE,
  ".rbxl": "Roblox places only run inside Roblox Studio, which signs in as the user. Test the scripts outside it, for example: ghost-test exec -- lune run tests",
  ".rbxlx": "Roblox places only run inside Roblox Studio, which signs in as the user. Test the scripts outside it, for example: ghost-test exec -- lune run tests",
  ".yyp": "GameMaker projects can only be built by GameMaker. Export the game, then test the .exe or the HTML5 folder.",
  ".rpy": "Start Ren'Py games through the engine: ghost-test app -- renpy <game folder>",
  ".zip": "Unpack it first, then test the folder or the program inside.",
};

function skillDetection(target) {
  return { type: "agent-skill", adapter: "skill", target, name: path.basename(target), silentFlags: [], notes: "Agent skill or plugin. Its front matter, links and scripts are checked." };
}

// A program with a window never ends by itself, so running it like a command would only time out.
const GUI_IMPORT = /^\s*(?:import|from)\s+(pygame|tkinter|customtkinter|PyQt[456]|PySide[26]|arcade|pyglet|kivy|ursina|wx|dearpygui|raylib|pyray|panda3d|turtle|pyxel|webview)\b/m;
function opensWindow(file) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return GUI_IMPORT.test(text) && !/^\s*(?:import|from)\s+(unittest|pytest)\b/m.test(text) && !/^(test_.*|.*_test)\.py$/.test(path.basename(file));
  } catch {
    return false;
  }
}

function commandDetection(file) {
  return {
    type: "console-program", adapter: "command", target: file, name: path.basename(file), silentFlags: APP_FLAGS,
    notes: "Command-line program. Runs out of sight with captured output. If it opens windows, use: ghost-test app -- <program> [args]",
  };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function listEntriesSafe(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

/**
 * Inspects a URL, file path, or directory and detects the project type
 * plus the safest silent, non-disruptive testing strategy.
 */
export function detectProject(inputTarget = ".") {
  if (/^https?:\/\//i.test(inputTarget)) {
    return {
      type: "web-url",
      adapter: "browser",
      target: inputTarget,
      name: inputTarget,
      silentFlags: ["--headless=new", "--mute-audio", "--disable-audio-output"],
      notes: "Live HTTP(S) URL will be tested in isolated headless Chrome/Edge with audio muted.",
    };
  }

  if (/^file:\/\//i.test(inputTarget)) {
    return {
      type: "html-file",
      adapter: "browser",
      target: inputTarget,
      name: inputTarget,
      silentFlags: ["--headless=new", "--mute-audio", "--disable-audio-output"],
      notes: "Local HTML file URL will be tested in isolated headless Chrome/Edge with audio muted.",
    };
  }

  const resolved = path.resolve(inputTarget);
  if (!fs.existsSync(resolved)) {
    return {
      type: "missing",
      adapter: "none",
      target: resolved,
      name: path.basename(resolved),
      silentFlags: [],
      notes: `Path does not exist: ${resolved}`,
    };
  }

  const stat = fs.statSync(resolved);
  if (stat.isDirectory() && resolved.endsWith(".app") && fs.existsSync(path.join(resolved, "Contents", "Info.plist"))) {
    return buildAppDetection(resolved, { framework: "mac-app", command: process.platform === "darwin" ? macBundleExecutable(resolved) : null, build: "a macOS app can only run on a Mac" });
  }

  // Single file checks
  if (stat.isFile()) {
    const ext = path.extname(resolved).toLowerCase();
    if (ext === ".html" || ext === ".htm") {
      return {
        type: "html-file",
        adapter: "browser",
        target: resolved,
        name: path.basename(resolved),
        silentFlags: ["--headless=new", "--mute-audio", "--disable-audio-output"],
        notes: "Single HTML file served locally (or opened directly) in headless Chrome/Edge with audio muted.",
      };
    }
    if (path.basename(resolved) === "SKILL.md") return skillDetection(resolved);
    if (ext === ".py" && opensWindow(resolved)) {
      const py = findExecutableOnPath(process.platform === "win32" ? ["python"] : ["python3", "python"]);
      if (py) return buildAppDetection(resolved, { framework: "python-gui", command: py, args: [resolved], cwd: path.dirname(resolved) });
    }
    if (ext === ".py") {
      return {
        type: "python-script",
        adapter: "python",
        target: resolved,
        name: path.basename(resolved),
        engineFound: Boolean(findExecutableOnPath(["python", "python3"])),
        silentFlags: ["windowsHide: true", "SDL_AUDIODRIVER=dummy", "PYGAME_HIDE_SUPPORT_PROMPT=1"],
        notes: "Python script executed hidden with dummy audio environment variables.",
      };
    }
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      return {
        type: "node-script",
        adapter: "node",
        target: resolved,
        name: path.basename(resolved),
        engineFound: true,
        silentFlags: ["windowsHide: true", "stdio: pipe"],
        notes: "Node.js script executed hidden with captured stdout/stderr.",
      };
    }
    if (ext === ".uproject") {
      return buildUnrealDetection(path.dirname(resolved), resolved);
    }
    if (path.basename(resolved) === "project.godot") {
      return buildGodotDetection(path.dirname(resolved));
    }
    const program = detectProgram(resolved, ext);
    if (program) return program;
    if (CANNOT_RUN[ext]) return { type: "unsupported", adapter: "unsupported", target: resolved, name: path.basename(resolved), silentFlags: [], notes: CANNOT_RUN[ext] };
    return {
      type: "generic-file",
      adapter: "generic",
      target: resolved,
      name: path.basename(resolved),
      silentFlags: ["windowsHide: true"],
      notes: `No specialized adapter for '${ext || "file"}'. Use 'ghost-test exec -- <cmd>' to run silently.`,
    };
  }

  // Directory checks
  const entries = listEntriesSafe(resolved);
  const names = new Set(entries.map((e) => e.name));

  // Unreal Engine
  const uproject = entries.find((e) => e.isFile() && e.name.toLowerCase().endsWith(".uproject"));
  if (uproject) {
    return buildUnrealDetection(resolved, path.join(resolved, uproject.name));
  }

  // Godot
  if (names.has("project.godot")) {
    return buildGodotDetection(resolved);
  }

  // Unity
  if (names.has("ProjectSettings") && fs.existsSync(path.join(resolved, "ProjectSettings", "ProjectVersion.txt"))) {
    return buildUnityDetection(resolved);
  }

  if (names.has("SKILL.md") || names.has(".claude-plugin")) return skillDetection(resolved);

  const manifest = names.has("manifest.json") ? readJsonSafe(path.join(resolved, "manifest.json")) : null;
  if (manifest?.manifest_version) {
    return {
      type: "browser-extension", adapter: "browser", target: resolved, name: manifest.name || path.basename(resolved), extension: resolved, manifest, silentFlags: ["--headless=new", "--mute-audio"],
      notes: "Browser extension. Loaded into a separate, invisible Chrome; its popup opens as a page and errors in its background worker and content scripts are caught.",
    };
  }

  if (names.has("package.json") && readJsonSafe(path.join(resolved, "package.json"))?.engines?.vscode) {
    const editor = findEditor();
    return { type: "editor-extension", adapter: "editor-extension", target: resolved, name: path.basename(resolved), editor, silentFlags: APP_FLAGS, notes: editor ? `Editor extension. Loaded into a throwaway profile of ${path.basename(editor)} out of sight.` : "Editor extension, but no VS Code compatible editor was found, so only its files can be checked." };
  }

  if (names.has("main.lua") && (names.has("conf.lua") || /\blove\.(load|draw|update)\b/.test(fs.readFileSync(path.join(resolved, "main.lua"), "utf8")))) {
    const love = findLove();
    return buildAppDetection(resolved, { framework: "love", command: love, args: [resolved], cwd: resolved, build: "install LOVE from love2d.org (or set GHOST_TEST_LOVE)" });
  }

  const mod = detectMod(resolved);
  if (mod) {
    return {
      type: "game-mod", adapter: "mod", target: resolved, name: mod.name || mod.id || path.basename(resolved), mod, framework: mod.loader, silentFlags: APP_FLAGS,
      notes: `${mod.loader} mod. Its files are checked, it is built, and the real game is started with it out of sight. Your saves, settings and installed mods are put back afterwards.`,
    };
  }

  // Desktop apps: Electron, Tauri, Flutter, WPF / WinForms / WinUI, packaged games, .app bundles
  const desktop = findDesktopApp(resolved);
  if (desktop) return buildAppDetection(resolved, desktop);

  // Package.json (Web App / Node CLI)
  if (names.has("package.json")) {
    const pkg = readJsonSafe(path.join(resolved, "package.json")) || {};
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const webDeps = ["vite", "next", "react", "vue", "svelte", "nuxt", "@angular/core", "astro", "three", "phaser", "pixi.js"];
    if (webDeps.some((d) => d in deps) || names.has("index.html")) {
      return {
        type: "web-app",
        adapter: "browser",
        target: resolved,
        name: pkg.name || path.basename(resolved),
        hasTestScript: Boolean(pkg.scripts?.test),
        hasBuildScript: Boolean(pkg.scripts?.build),
        hasDevScript: Boolean(pkg.scripts?.dev),
        staticRoot: fs.existsSync(path.join(resolved, "dist", "index.html"))
          ? path.join(resolved, "dist")
          : fs.existsSync(path.join(resolved, "index.html"))
            ? resolved
            : null,
        silentFlags: ["--headless=new", "--mute-audio", "--disable-audio-output"],
        notes: "Web app detected. Serve build/static output or dev server and test in isolated headless Chrome/Edge with audio muted.",
      };
    }
    return {
      type: "node-project",
      adapter: "node",
      target: resolved,
      name: pkg.name || path.basename(resolved),
      hasTestScript: Boolean(pkg.scripts?.test),
      silentFlags: ["windowsHide: true", "stdio: pipe"],
      notes: "Node.js project detected. Runs test script or entry silently with captured output.",
    };
  }

  // Static web directory
  if (names.has("index.html") || names.has("index.htm")) {
    return {
      type: "web-static",
      adapter: "browser",
      target: resolved,
      name: path.basename(resolved),
      staticRoot: resolved,
      silentFlags: ["--headless=new", "--mute-audio", "--disable-audio-output"],
      notes: "Static web directory detected. Will serve on localhost ephemeral port and test in headless Chrome/Edge with audio muted.",
    };
  }

  const pyMain = ["main.py", "game.py", "app.py", "run.py", "__main__.py"].map((n) => path.join(resolved, n)).find((f) => fs.existsSync(f) && opensWindow(f));
  if (pyMain && !entries.some((e) => /^tests?$/.test(e.name) || /^test_.*\.py$/.test(e.name))) return { ...detectProject(pyMain), target: resolved };

  // Python project
  if (names.has("pyproject.toml") || names.has("requirements.txt") || names.has("setup.py") || entries.some((e) => e.name.endsWith(".py"))) {
    return {
      type: "python-project",
      adapter: "python",
      target: resolved,
      name: path.basename(resolved),
      engineFound: Boolean(findExecutableOnPath(["python", "python3"])),
      silentFlags: ["windowsHide: true", "SDL_AUDIODRIVER=dummy", "PYGAME_HIDE_SUPPORT_PROMPT=1", "QT_QPA_PLATFORM=offscreen"],
      notes: "Python project detected. Runs pytest/unittest/script silently with dummy audio & offscreen GUI env vars.",
    };
  }

  return {
    type: "generic-dir",
    adapter: "generic",
    target: resolved,
    name: path.basename(resolved),
    silentFlags: ["windowsHide: true"],
    notes: "Generic directory. Use 'ghost-test exec -- <command>' to run any build/test command silently without sound or screen popups.",
  };
}

function buildGodotDetection(dir) {
  const godotExe = findGodot();
  return {
    type: "godot",
    adapter: "godot",
    target: dir,
    name: path.basename(dir),
    engineFound: Boolean(godotExe),
    enginePath: godotExe,
    silentFlags: ["--headless", "--audio-driver", "Dummy", "--path", dir, "--quit"],
    notes: godotExe
      ? "Godot found. Runs a headless script check, then plays the real game out of sight with screenshots and input."
      : "Godot was not found on PATH or in the usual install folders. Set GHOST_TEST_GODOT=/path/to/godot.",
  };
}

function buildUnityDetection(dir) {
  const versionFile = path.join(dir, "ProjectSettings", "ProjectVersion.txt");
  let version = null;
  try {
    const text = fs.readFileSync(versionFile, "utf8");
    const m = text.match(/m_EditorVersion:\s*(.+)/);
    if (m) version = m[1].trim();
  } catch {
    // ignore
  }
  const unityExe = findUnity(version);
  return {
    type: "unity",
    adapter: "unity",
    target: dir,
    name: path.basename(dir),
    unityVersion: version,
    engineFound: Boolean(unityExe),
    enginePath: unityExe,
    silentFlags: ["-batchmode", "-nographics", "-noaudio", "-quit", "-projectPath", dir, "-logFile", "-"],
    notes: unityExe
      ? "Unity found. Compiles the project and runs its tests in batch mode; add --play (or --actions) to build the game and play it out of sight."
      : `Unity ${version || ""} was not found.${installedUnityVersions().length ? ` Installed: ${installedUnityVersions().join(", ")}; a different version is not used because it would upgrade your project files.` : ""} Install it from Unity Hub or set GHOST_TEST_UNITY=/path/to/Unity.`,
  };
}

function buildUnrealDetection(dir, uprojectPath) {
  const unrealExe = findUnreal(uprojectPath);
  return {
    type: "unreal",
    adapter: "unreal",
    target: uprojectPath,
    projectDir: dir,
    name: path.basename(uprojectPath),
    engineFound: Boolean(unrealExe),
    enginePath: unrealExe,
    silentFlags: [uprojectPath, "-nullrhi", "-nosound", "-unattended", "-nop4", "-stdout", "-FullStdOutLogOutput"],
    notes: unrealExe
      ? "Unreal found. Runs the project's automation tests without a window; add --play (or --actions) to play the game out of sight."
      : "The Unreal version this project asks for was not found. Install it from the Epic launcher or set GHOST_TEST_UNREAL=/path/to/UnrealEditor-Cmd.",
  };
}
