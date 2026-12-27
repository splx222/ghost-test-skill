import path from "node:path";
import { startHost, hostSupport } from "./native/index.mjs";
import { findBrowserExecutable, createTempDir, removeDirSafe, waitUntil } from "./utils.mjs";
import { findGodot, installedUnityVersions } from "./locate.mjs";
import { runAppTest } from "./app.mjs";

/** Checks what can be tested here, including one real window opened, photographed and closed out of sight. */
export async function runDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const browser = findBrowserExecutable();
  add("Web pages", Boolean(browser), browser || "no Chrome, Edge, Chromium or Brave found");
  const support = hostSupport();
  add("Invisible desktop apps", support.available, support.available ? `${support.method}${support.verified === false ? " (this platform's engine has never been run by its author; treat results with care)" : ""}` : support.reason);

  if (support.available && process.platform === "win32") {
    const work = createTempDir("ghost-test-doctor-");
    try {
      const r = await runAppTest({ spec: { command: path.join(process.env.WINDIR || "C:\\Windows", "System32", "charmap.exe") }, artifactsDir: work, settleMs: 300 });
      add("Live window test", r.ok, r.ok ? `Character Map opened in ${r.performance.firstWindowMs}ms out of sight; ${r.isolation.leakedWindows.length} leaked window(s), clipboard untouched` : r.summary);
    } finally {
      removeDirSafe(work);
    }
  } else if (support.available) {
    let host;
    try {
      host = await startHost({});
      add("Engine start", true, "started and answered");
      const s = await waitUntil(() => host.send("state"), 3000);
      for (const w of s?.permissionWarnings || []) add("Permission", false, w);
    } catch (err) {
      add("Engine start", false, err.message);
    } finally {
      await host?.quit();
    }
  }
  const godot = findGodot();
  add("Godot", godot ? true : null, godot || "not installed (only needed for Godot projects)");
  const unity = installedUnityVersions();
  add("Unity", unity.length ? true : null, unity.join(", ") || "not installed (only needed for Unity projects)");
  return { ok: checks.every((c) => c.ok !== false), platform: process.platform, checks };
}
