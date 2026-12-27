import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostSupport, startHost } from "./native/index.mjs";
import { buildWindowsCommandLine } from "./native/windows.mjs";
import { buildSilentEnv } from "./engines.mjs";
import { findLogIssues } from "./log-issues.mjs";
import { createTempDir, killProcessTree, removeDirSafe, scrubSensitiveText, sleep } from "./utils.mjs";

const ADDRESS = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+[^\s"'<>\x1b]*/;

/**
 * Starts a project's own server out of sight, waits until it answers, and returns its address.
 * On a private desktop the server cannot pop up the user's browser, which many dev servers try to do.
 */
export async function startDevServer({ command, url, cwd = process.cwd(), timeoutMs = 120000, onStep = () => {} }) {
  const work = createTempDir("ghost-test-serve-");
  const files = [path.join(work, "out.log"), path.join(work, "err.log")];
  const env = { ...buildSilentEnv(process.env, { isolated: true }), BROWSER: "none", FORCE_COLOR: "0", NO_COLOR: "1" };
  const logs = () => files.map((f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } }).join("\n");
  const answers = async (u) => { try { await fetch(u, { signal: AbortSignal.timeout(2000), redirect: "manual" }); return true; } catch { return false; } };
  // An old server on the same address would be tested by mistake, and the result would mean nothing.
  if (url && (await answers(url))) throw new Error(`Something is already running at ${url}. Test it directly with: ghost-test test ${url}`);

  let host = null;
  let proc = null;
  const stop = async () => { if (host) await host.quit().catch(() => {}); if (proc) killProcessTree(proc.pid); await sleep(50); removeDirSafe(work); };
  try {
    onStep(`Starting the server: ${command}`);
    const win = process.platform === "win32";
    const [program, args] = win ? [process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", command]] : ["/bin/sh", ["-c", command]];
    let gone = () => false;
    if (hostSupport().available && process.platform !== "darwin") {
      host = await startHost({ clipboard: "protect" });
      const r = await host.send("launch", { command: program, args, commandLine: win ? `"${program}" /d /s /c "${command}"` : undefined, cwd, env, stdout: files[0], stderr: files[1], mute: true, blockBrowsers: true, uiLimits: 0 });
      if (r.ok === false) throw new Error(r.error);
      gone = async () => (await host.send("poll")).exited;
    } else {
      const fds = files.map((f) => fs.openSync(f, "w"));
      proc = spawn(command, { shell: true, cwd, env, stdio: ["ignore", ...fds], windowsHide: true, detached: !win });
      fds.forEach((fd) => fs.closeSync(fd));
      gone = async () => proc.exitCode !== null;
    }
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const found = url || logs().replace(/\x1b\[[0-9;]*m/g, "").match(ADDRESS)?.[0].replace(/\/\/(0\.0\.0\.0|\[::1?\])/, "//localhost").replace(/[).,;]+$/, "");
      if (found && (await answers(found))) return { url: found, logs, stop };
      if (await gone()) throw new Error(`The server stopped before it was ready: ${scrubSensitiveText(findLogIssues(logs())[0] || logs().trim().split("\n").slice(-6).join(" | ")).slice(0, 800) || "no output"}`);
      await sleep(150);
    }
    throw new Error(`The server did not answer within ${timeoutMs}ms${url ? ` at ${url}` : ". If it does not print its address, pass --url http://localhost:<port>"}: ${scrubSensitiveText(logs()).trim().slice(-500)}`);
  } catch (err) {
    await stop();
    throw err;
  }
}
