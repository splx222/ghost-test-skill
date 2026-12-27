import path from "node:path";
import { fileURLToPath } from "node:url";
import { findExecutableOnPath } from "../utils.mjs";
import { HostClient } from "./host-client.mjs";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "native", "linux", "ghost_host.py");

export function linuxSupport() {
  if (!findExecutableOnPath(["Xvfb"])) return { available: false, reason: "Xvfb is not installed. Install it with: sudo apt install xvfb libxtst6 (or: dnf install xorg-x11-server-Xvfb libXtst)" };
  if (!findExecutableOnPath(["python3"])) return { available: false, reason: "python3 is not installed" };
  return { available: true, method: "virtual-display", verified: false };
}

export async function startLinuxHost() {
  const client = new HostClient("python3", [SCRIPT]);
  client.info = await client.ready(20000);
  return client;
}
