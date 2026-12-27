import { startWindowsHost, buildWindowsHost } from "./windows.mjs";
import { startMacHost, macSupport } from "./macos.mjs";
import { startLinuxHost, linuxSupport } from "./linux.mjs";

/** Can this machine run apps out of sight? Returns { available, method, reason?, verified }. */
export function hostSupport() {
  if (process.env.GHOST_TEST_NO_ISOLATION === "1") return { available: false, reason: "isolation is switched off by GHOST_TEST_NO_ISOLATION" };
  try {
    if (process.platform === "win32") { buildWindowsHost(); return { available: true, method: "private-desktop", verified: true }; }
    if (process.platform === "darwin") return macSupport();
    if (process.platform === "linux") return linuxSupport();
  } catch (err) {
    return { available: false, reason: err.message };
  }
  return { available: false, reason: `no isolation engine for ${process.platform}` };
}

export function startHost(options) {
  if (process.platform === "win32") return startWindowsHost(options);
  if (process.platform === "darwin") return startMacHost(options);
  return startLinuxHost(options);
}
