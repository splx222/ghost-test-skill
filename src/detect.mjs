import fs from "node:fs";
import path from "node:path";
import { findExecutableOnPath } from "./utils.mjs";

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

  // Tauri
  if (fs.existsSync(path.join(resolved, "src-tauri", "tauri.conf.json"))) {
    return {
      type: "tauri-app",
      adapter: "browser",
      target: resolved,
      name: path.basename(resolved),
      silentFlags: ["--headless=new", "--mute-audio", "windowsHide: true"],
      notes: "Tauri app detected. Test web frontend headlessly in Chrome/Edge, and run Rust checks with 'cargo test' silently.",
    };
  }

  // Package.json (Electron / Web App / Node CLI)
  if (names.has("package.json")) {
    const pkg = readJsonSafe(path.join(resolved, "package.json")) || {};
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    if (deps.electron) {
      return {
        type: "electron-app",
        adapter: "node",
        target: resolved,
        name: pkg.name || path.basename(resolved),
        hasTestScript: Boolean(pkg.scripts?.test),
        silentFlags: ["--mute-audio", "ELECTRON_DISABLE_SECURITY_WARNINGS=1", "windowsHide: true"],
        notes: "Electron app detected. Prefer running unit/renderer tests headlessly with '--mute-audio' and Playwright/CDP.",
      };
    }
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
  const godotExe = findExecutableOnPath(["godot", "godot4", "godot.exe", "godot4.exe"]);
  return {
    type: "godot",
    adapter: "godot",
    target: dir,
    name: path.basename(dir),
    engineFound: Boolean(godotExe),
    enginePath: godotExe,
    silentFlags: ["--headless", "--audio-driver", "Dummy", "--path", dir, "--quit"],
    notes: godotExe
      ? "Godot executable found. Ready for silent headless verification with Dummy audio driver."
      : "Godot executable not found on PATH. Set GHOST_TEST_GODOT=/path/to/godot to run headlessly.",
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
  const unityExe = process.env.GHOST_TEST_UNITY || findExecutableOnPath(["Unity", "Unity.exe", "unity"]);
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
      ? "Unity executable found. Uses -batchmode -nographics -noaudio (note: -nographics disables GPU rendering; omit -nographics only on a virtual display/offscreen RenderTexture for screenshots)."
      : "Unity executable not found on PATH. Set GHOST_TEST_UNITY=/path/to/Unity.exe to run silently.",
  };
}

function buildUnrealDetection(dir, uprojectPath) {
  const unrealExe = process.env.GHOST_TEST_UNREAL || findExecutableOnPath(["UnrealEditor-Cmd.exe", "UnrealEditor-Cmd", "UE4Editor-Cmd.exe"]);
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
      ? "Unreal Editor CLI found. Uses -nullrhi -nosound -unattended for logic tests. For offscreen screenshots, swap -nullrhi for -RenderOffScreen."
      : "UnrealEditor-Cmd not found on PATH. Set GHOST_TEST_UNREAL=/path/to/UnrealEditor-Cmd.exe to run silently.",
  };
}
