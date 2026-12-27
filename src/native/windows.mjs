import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { ensureDir } from "../utils.mjs";
import { HostClient } from "./host-client.mjs";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "windows");

function frameworkDir() {
  const root = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET");
  for (const d of ["FrameworkArm64", "Framework64", "Framework"]) {
    if (d === "FrameworkArm64" && process.arch !== "arm64") continue;
    const dir = path.join(root, d, "v4.0.30319");
    if (fs.existsSync(path.join(dir, "csc.exe"))) return dir;
  }
  return null;
}

let cached = null;

/**
 * Compiles the isolation engine once per version with the C# compiler that ships in Windows
 * and caches it in ~/.ghost-test/native/<hash>/. Returns { host, wpfHook, wpfLoader, wpfLoader32 }.
 */
export function buildWindowsHost() {
  if (cached) return cached;
  const fw = frameworkDir();
  if (!fw) throw new Error("The C# compiler that ships with .NET Framework 4 was not found, so the isolation engine cannot be built");
  const hostSrc = path.join(SRC_DIR, "GhostHost.cs");
  const hookSrc = path.join(SRC_DIR, "GhostWpfHook.cs");
  const ocrSrc = path.join(SRC_DIR, "GhostOcr.cs");
  const hash = crypto.createHash("sha256").update(fs.readFileSync(hostSrc)).update(fs.readFileSync(ocrSrc)).update(fs.readFileSync(hookSrc)).update(fw).digest("hex").slice(0, 16);
  const dir = path.join(os.homedir(), ".ghost-test", "native", hash);
  const out = {
    host: path.join(dir, "GhostHost.exe"),
    wpfHook: path.join(dir, "GhostWpfHook.dll"),
    wpfLoader: path.join(dir, "GhostWpfHook.exe"),
    wpfLoader32: path.join(dir, "GhostWpfHook32.exe"),
  };
  if (!Object.values(out).every((f) => fs.existsSync(f))) {
    // Build beside the target, then rename, so parallel runs never see a half-written file.
    const tmp = `${dir}.${process.pid}.${Date.now()}`;
    ensureDir(tmp);
    const wpf = path.join(fw, "WPF");
    const csc = (args) => {
      try {
        execFileSync(path.join(fw, "csc.exe"), ["-nologo", "-optimize+", ...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      } catch (err) {
        throw new Error(`Building the isolation engine failed: ${String(err.stdout || err.message).trim().slice(0, 600)}`);
      }
    };
    try {
      const hostArgs = [
        `-out:${path.join(tmp, "GhostHost.exe")}`,
        "-r:System.Web.Extensions.dll", "-r:System.Drawing.dll",
        ...["UIAutomationClient", "UIAutomationTypes", "WindowsBase"].map((n) => `-r:${path.join(wpf, `${n}.dll`)}`),
      ];
      const winmd = path.join(process.env.WINDIR || "C:\\Windows", "System32", "WinMetadata");
      const ocrArgs = [
        "-define:OCR", ocrSrc,
        ...["Foundation", "Media", "Graphics", "Globalization", "Storage", "Security"].map((n) => `-r:${path.join(winmd, `Windows.${n}.winmd`)}`),
        "-r:System.Runtime.WindowsRuntime.dll", "-r:System.Runtime.dll", "-r:System.Runtime.InteropServices.WindowsRuntime.dll",
      ];
      try {
        csc([...hostArgs, ...ocrArgs, hostSrc]);
      } catch {
        csc([...hostArgs, hostSrc]); // Windows versions without the text recogniser still get everything else
      }
      csc(["-target:winexe", `-out:${path.join(tmp, "GhostWpfHook.exe")}`, hookSrc]);
      csc(["-target:winexe", "-platform:x86", `-out:${path.join(tmp, "GhostWpfHook32.exe")}`, hookSrc]);
      csc(["-target:library", `-out:${path.join(tmp, "GhostWpfHook.dll")}`, hookSrc]);
      ensureDir(dir);
      for (const f of Object.values(out)) {
        try {
          fs.renameSync(path.join(tmp, path.basename(f)), f);
        } catch (err) {
          if (!fs.existsSync(f)) throw err;
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  cached = out;
  return out;
}

/** Quotes one argument the way CommandLineToArgvW and the C runtime read it back. */
export function quoteWindowsArg(arg) {
  const s = String(arg);
  if (s && !/[\s"]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

/** Same quoting rule Node uses for cmd.exe: the whole line is wrapped once and passed through as is. */
export function buildWindowsCommandLine(command, args = [], { shell = false } = {}) {
  if (!shell) return [command, ...args].map(quoteWindowsArg).join(" ");
  const q = (a) => (/[\s"&|<>^()%]/.test(String(a)) ? `"${String(a).replace(/"/g, '""')}"` : String(a));
  const line = args.length ? [command, ...args].map(q).join(" ") : String(command);
  return `${process.env.ComSpec || "cmd.exe"} /d /s /c "${line}"`;
}

export async function startWindowsHost({ clipboard = "protect" } = {}) {
  const { host } = buildWindowsHost();
  const client = new HostClient(host, ["launch"], {
    env: { ...process.env, GHOST_TEST_CLIPBOARD: clipboard },
  });
  client.info = await client.ready(20000);
  return client;
}

/** Reads what ghost-test needs from a PE header: bitness, console/GUI, and .NET Framework WPF. */
export function inspectPe(file) {
  const info = { valid: false, bits: 64, gui: false, managed: false, wpfFramework: false, chromium: false, electron: false, unity: false, godot: false, unreal: false };
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return info;
  }
  if (buf.length < 0x100 || buf.readUInt16LE(0) !== 0x5a4d) return info;
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 0x100 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return info;
  const plus = buf.readUInt16LE(pe + 24) === 0x20b;
  info.valid = true;
  info.bits = plus ? 64 : 32;
  info.gui = buf.readUInt16LE(pe + 24 + 68) === 2;
  info.managed = buf.readUInt32LE(pe + 24 + (plus ? 112 : 96) + 14 * 8) !== 0;
  if (info.managed) {
    // PE32 with the ILONLY flag and no 32BITREQUIRED runs as 64-bit.
    info.wpfFramework = buf.includes("PresentationFramework");
    if (!plus) {
      const cor = findCorFlags(buf, pe);
      if (cor != null && (cor & 1) && !(cor & 2)) info.bits = 64;
    }
  }
  const dir = path.dirname(file);
  const near = (n) => fs.existsSync(path.join(dir, n));
  info.electron = near(path.join("resources", "app.asar")) || near(path.join("resources", "app")) || near(path.join("resources", "default_app.asar"));
  info.chromium = info.electron || near("chrome_100_percent.pak") || near("libcef.dll") || near("WebView2Loader.dll") ||
    near("Microsoft.Web.WebView2.Core.dll") || buf.includes("WebView2") || buf.includes(Buffer.from("WebView2", "utf16le"));
  info.unity = near("UnityPlayer.dll");
  info.godot = near(`${path.basename(file).replace(/\.exe$/i, "")}.pck`) || buf.subarray(-4).toString("latin1") === "GDPC" || buf.includes("godotengine.org");
  info.unreal = near("Engine") || buf.includes(Buffer.from("UnrealEngine", "utf16le"));
  return info;
}

function findCorFlags(buf, pe) {
  const rva = buf.readUInt32LE(pe + 24 + 96 + 14 * 8);
  const sections = buf.readUInt16LE(pe + 6);
  const table = pe + 24 + buf.readUInt16LE(pe + 20);
  for (let i = 0; i < sections; i++) {
    const s = table + i * 40;
    const va = buf.readUInt32LE(s + 12);
    const size = Math.max(buf.readUInt32LE(s + 8), buf.readUInt32LE(s + 16));
    if (rva >= va && rva < va + size) return buf.readUInt32LE(buf.readUInt32LE(s + 20) + (rva - va) + 16);
  }
  return null;
}
