import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { execFileSync } from "node:child_process";

export function findBrowserExecutable() {
  const candidates = [];

  if (process.env.GHOST_TEST_BROWSER) {
    candidates.push(process.env.GHOST_TEST_BROWSER);
  }

  if (process.platform === "win32") {
    const pf = process.env["PROGRAMFILES"] || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      local ? path.join(local, "Google", "Chrome", "Application", "chrome.exe") : "",
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
      "/snap/bin/chromium"
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // Fallback PATH lookup
  const bins = process.platform === "win32"
    ? ["chrome.exe", "msedge.exe"]
    : ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"];
  const finder = process.platform === "win32" ? "where.exe" : "which";
  for (const bin of bins) {
    try {
      const out = execFileSync(finder, [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) return first;
    } catch {
      // ignore
    }
  }

  return null;
}

export function findExecutableOnPath(names) {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  for (const name of names) {
    try {
      const out = execFileSync(finder, [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const first = out.split(/\r?\n/)[0]?.trim();
      if (first && fs.existsSync(first)) return first;
    } catch {
      // ignore
    }
  }
  return null;
}

export function createTempDir(prefix = "ghost-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDirSafe(dirPath) {
  try {
    if (dirPath && fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
  } catch {
    // Ignore busy files on Windows cleanup
  }
}

const OWNER_FILE = "ghost-test-owner.pid";

/** A browser profile folder that says which run it belongs to, so a later run can clear it up if this one is killed. */
export async function createProfileDir(prefix) {
  let names = [];
  try { names = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(prefix)); } catch { /* nothing to clear up */ }
  for (const name of names) {
    const dir = path.join(os.tmpdir(), name);
    let pid = 0;
    try { pid = Number(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8")); } catch { continue; }
    if (pid > 0 && !isProcessAlive(pid)) await removeDir(dir, 1);
  }
  const dir = createTempDir(prefix);
  fs.writeFileSync(path.join(dir, OWNER_FILE), String(process.pid));
  return dir;
}

/** Deletes a folder that a closing program may still be writing to. Does not block other work meanwhile. */
export async function removeDir(dirPath, attempts = 40) {
  for (let i = 0; i < attempts; i++) {
    try { await fs.promises.rm(dirPath, { recursive: true, force: true }); if (!fs.existsSync(dirPath)) return true; } catch { /* still in use */ }
    await sleep(100);
  }
  return false;
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

export async function startStaticServer(rootDir, { spaFallback = false, coopCoep = false, headers: customHeaders = {} } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const extraHeaders = {
    ...(coopCoep
      ? {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
        }
      : {}),
    ...customHeaders,
  };
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    let pathname;
    try {
      pathname = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad Request");
      return;
    }
    if (pathname === "/") pathname = "/index.html";

    const filePath = path.normalize(path.join(resolvedRoot, pathname));
    if (filePath !== resolvedRoot && !filePath.startsWith(resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    let target = filePath;
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      target = path.join(target, "index.html");
    }

    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      if (pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      if (spaFallback && !path.extname(pathname)) {
        const fallback = path.join(resolvedRoot, "index.html");
        if (fs.existsSync(fallback)) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders });
          fs.createReadStream(fallback).pipe(res);
          return;
        }
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(target).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store", ...extraHeaders });
    fs.createReadStream(target).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  return {
    url,
    port: addr.port,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * Redacts common secrets/tokens in URLs, logs, and WS previews before saving to disk.
 */
export function scrubSensitiveText(input) {
  if (typeof input !== "string" || !input) return input;
  return input
    .replace(/([?&](?:token|access_token|api_?key|secret|password|auth|sig|signature)=)[^&\s"'`]+/gi, "$1[REDACTED]")
    .replace(/(\b(?:token|access_token|api_?key|secret|password|sig|signature)=)[^&\s"'`]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1[REDACTED]");
}

function signalTree(proc, signal) {
  try {
    if (proc.ghostGroup) process.kill(-proc.pid, signal); // started detached: its own process group
    else proc.kill(signal);
  } catch {
    // already gone
  }
}

/**
 * Forcefully terminates a process (and on Windows, its entire subprocess tree).
 */
export async function killProcessTree(proc, graceMs = 1500) {
  if (!proc || proc.exitCode !== null) return;
  const pid = proc.pid;
  // On Windows a plain kill ends only the parent and orphans its children, so take the whole tree at once.
  if (process.platform !== "win32") {
    signalTree(proc, "SIGTERM");
    const deadline = Date.now() + graceMs;
    while (proc.exitCode === null && proc.signalCode === null && Date.now() < deadline) await sleep(50);
    signalTree(proc, "SIGKILL"); // also reaches grandchildren that outlived the parent
    return;
  }

  if (process.platform === "win32" && pid) {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      return;
    } catch {
      // fall through to SIGKILL
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

export function isProcessAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function timestampId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  // Milliseconds and pid keep runs started in the same second from sharing a folder.
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${String(d.getMilliseconds()).padStart(3, "0")}-${process.pid}`;
}

/** Polls an async function until it returns something truthy. Resolves to null when time runs out. */
export async function waitUntil(fn, timeoutMs, everyMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= deadline) return null;
    await sleep(everyMs);
  }
}
