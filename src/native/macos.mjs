import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostClient } from "./host-client.mjs";

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "macos", "GhostHost.swift");

/** Builds the engine on first use with Apple's own compiler and keeps it in ~/.ghost-test/native/<hash>/. */
function buildMacHost() {
  const hash = crypto.createHash("sha256").update(fs.readFileSync(SOURCE)).digest("hex").slice(0, 16);
  const dir = path.join(os.homedir(), ".ghost-test", "native", hash);
  const bin = path.join(dir, "ghost-mac");
  if (fs.existsSync(bin)) return bin;
  // Without the developer tools, calling swiftc would open an installer window in front of the user.
  try { execFileSync("/usr/bin/xcode-select", ["-p"], { stdio: "pipe" }); } catch { throw new Error("Apple's command line tools are not installed. Install them with: xcode-select --install"); }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.${process.pid}`;
  try {
    execFileSync("/usr/bin/xcrun", ["swiftc", "-O", "-swift-version", "5", "-o", tmp, SOURCE], { stdio: "pipe", timeout: 300000 });
  } catch (err) {
    throw new Error(`The Mac engine did not compile: ${String(err.stderr || err.message).split("\n").filter((l) => /error:/.test(l)).slice(0, 3).join(" | ") || err.message}`);
  }
  fs.renameSync(tmp, bin);
  return bin;
}

export function macSupport() {
  const [major, minor] = execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim().split(".").map(Number);
  const canMute = major > 14 || (major === 14 && minor >= 4);
  if (!canMute && process.env.GHOST_TEST_ALLOW_SOUND !== "1") return { available: false, reason: "muting a single app needs macOS 14.4 or newer. Set GHOST_TEST_ALLOW_SOUND=1 to test anyway; the app may then be heard" };
  const bin = buildMacHost();
  const have = JSON.parse(execFileSync(bin, ["--check"], { encoding: "utf8", timeout: 10000 }));
  const missing = [!have.accessibility && "Accessibility", !have.screenRecording && "Screen & System Audio Recording"].filter(Boolean);
  if (missing.length) return { available: false, reason: `the program running this agent (for example Terminal) needs permission for ${missing.join(" and ")} in System Settings > Privacy & Security` };
  return { available: true, method: "parked-windows", verified: false, canMute };
}

export async function startMacHost() {
  const client = new HostClient(buildMacHost(), []);
  client.info = await client.ready(20000);
  return client;
}
