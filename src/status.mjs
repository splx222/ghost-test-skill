import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ensureDir, isProcessAlive, scrubSensitiveText } from "./utils.mjs";

export function getStateDir(cwd = process.cwd()) {
  if (process.env.GHOST_TEST_STATE_DIR) {
    return path.resolve(process.env.GHOST_TEST_STATE_DIR);
  }
  return path.join(path.resolve(cwd), ".ghost-test");
}

export function getGlobalStatePath() {
  return path.join(os.homedir(), ".ghost-test", "status.json");
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    ensureDir(path.dirname(filePath));
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
    } catch {
      // Non-fatal if global home dir isn't writable
    }
  }
}

let _runSeq = 0;

function pruneDeadRuns(runsObj = {}) {
  const live = {};
  for (const [key, entry] of Object.entries(runsObj)) {
    const pid = Number(entry?.pid || key);
    if (pid && isProcessAlive(pid)) {
      live[key] = entry;
    }
  }
  return live;
}

export class StatusManager {
  constructor(stateDir = getStateDir()) {
    this.stateDir = stateDir;
    this.statusPath = path.join(stateDir, "status.json");
    this.activePath = path.join(stateDir, "ACTIVE");
    this.historyPath = path.join(stateDir, "history.jsonl");
    this.runId = `${process.pid}-${++_runSeq}-${Math.random().toString(36).slice(2, 6)}`;
    this.startedAt = null;
    this.current = null;
  }

  _persist(filePath, entry, { active }) {
    const existing = readJsonSafe(filePath) || {};
    const activeRuns = pruneDeadRuns(existing.activeRuns || {});
    if (active) {
      activeRuns[this.runId] = entry;
    } else {
      delete activeRuns[this.runId];
    }
    const activeCount = Object.keys(activeRuns).length;
    const merged = {
      ...(active ? entry : existing),
      active: activeCount > 0,
      state: activeCount > 0 ? "ACTIVE" : "IDLE",
      activeCount,
      activeRuns,
      ...(!active ? entry : {}),
      updatedAt: new Date().toISOString(),
      stateDir: this.stateDir,
    };
    if (!active && activeCount > 0) {
      // Another concurrent run is still alive — keep overall status ACTIVE!
      merged.active = true;
      merged.state = "ACTIVE";
      const other = Object.values(activeRuns)[0];
      merged.pid = other.pid;
      merged.target = other.target;
      merged.lastCompleted = {
        pid: process.pid,
        lastResult: entry.lastResult,
        summary: entry.summary,
        finishedAt: entry.finishedAt,
      };
    }
    writeJsonSafe(filePath, merged);
    return merged;
  }

  activate({ target, mode, adapter, muted = true, hidden = true, message = "Running silent check" }) {
    ensureDir(this.stateDir);
    this.startedAt = Date.now();
    const safeTarget = scrubSensitiveText(String(target));
    this.current = {
      active: true,
      state: "ACTIVE",
      pid: process.pid,
      target: safeTarget,
      mode: mode || "headless",
      adapter: adapter || "generic",
      muted,
      hidden,
      message: scrubSensitiveText(String(message)),
      startedAt: new Date(this.startedAt).toISOString(),
      updatedAt: new Date(this.startedAt).toISOString(),
      stateDir: this.stateDir,
    };
    this._persist(this.statusPath, this.current, { active: true });
    this._persist(getGlobalStatePath(), this.current, { active: true });
    fs.writeFileSync(
      this.activePath,
      `GHOST-TEST ACTIVE\npid=${process.pid}\ntarget=${safeTarget}\nmode=${this.current.mode}\nmuted=${muted}\nhidden=${hidden}\nstartedAt=${this.current.startedAt}\n`,
      "utf8"
    );
    return this.current;
  }

  update(message, extra = {}) {
    if (!this.current) return null;
    this.current = {
      ...this.current,
      ...extra,
      message: scrubSensitiveText(String(message)),
      updatedAt: new Date().toISOString(),
    };
    this._persist(this.statusPath, this.current, { active: true });
    this._persist(getGlobalStatePath(), this.current, { active: true });
    return this.current;
  }

  finish({ ok, summary, artifacts = [], reportPath = null, error = null }) {
    const finishedAt = Date.now();
    const durationMs = this.startedAt ? finishedAt - this.startedAt : 0;
    const finalEntry = {
      active: false,
      state: "IDLE",
      lastResult: ok ? "PASS" : "FAIL",
      pid: process.pid,
      target: this.current?.target ?? null,
      mode: this.current?.mode ?? null,
      adapter: this.current?.adapter ?? null,
      muted: this.current?.muted ?? true,
      hidden: this.current?.hidden ?? true,
      summary: scrubSensitiveText(summary || (ok ? "Completed without errors" : "Failed")),
      error: error ? scrubSensitiveText(String(error)) : null,
      durationMs,
      startedAt: this.current?.startedAt ?? null,
      finishedAt: new Date(finishedAt).toISOString(),
      updatedAt: new Date(finishedAt).toISOString(),
      reportPath,
      artifacts,
      stateDir: this.stateDir,
    };

    const merged = this._persist(this.statusPath, finalEntry, { active: false });
    this._persist(getGlobalStatePath(), finalEntry, { active: false });

    try {
      ensureDir(this.stateDir);
      fs.appendFileSync(this.historyPath, JSON.stringify(finalEntry) + "\n", "utf8");
    } catch {
      // ignore
    }

    // Only remove ACTIVE lockfile when no other concurrent run is alive
    if (!merged.active) {
      try {
        if (fs.existsSync(this.activePath)) {
          fs.unlinkSync(this.activePath);
        }
      } catch {
        // ignore
      }
    }

    this.current = null;
    return finalEntry;
  }
}

export function readStatus(stateDir = getStateDir(), { useGlobal = false } = {}) {
  const targetPath = useGlobal ? getGlobalStatePath() : path.join(stateDir, "status.json");
  if (!fs.existsSync(targetPath)) {
    return {
      active: false,
      state: "IDLE",
      stale: false,
      activeCount: 0,
      message: "No ghost-test runs recorded yet.",
      statusPath: targetPath,
    };
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(targetPath, "utf8"));
  } catch (err) {
    return {
      active: false,
      state: "IDLE",
      stale: false,
      activeCount: 0,
      message: `Could not read status file: ${err.message}`,
      statusPath: targetPath,
    };
  }

  if (data.activeRuns && typeof data.activeRuns === "object") {
    const live = pruneDeadRuns(data.activeRuns);
    const liveCount = Object.keys(live).length;
    if (liveCount > 0) {
      const first = Object.values(live)[0];
      return {
        ...data,
        ...first,
        active: true,
        state: "ACTIVE",
        activeCount: liveCount,
        activeRuns: live,
        stale: false,
        statusPath: targetPath,
      };
    }
    if (data.active) {
      return {
        ...data,
        active: false,
        state: "IDLE",
        activeCount: 0,
        activeRuns: {},
        stale: true,
        message: `Previous run (PID ${data.pid}) ended unexpectedly. Skill is no longer active.`,
        statusPath: targetPath,
      };
    }
  }

  if (data.active && data.pid && !isProcessAlive(data.pid)) {
    return {
      ...data,
      active: false,
      state: "IDLE",
      activeCount: 0,
      stale: true,
      message: `Previous run (PID ${data.pid}) ended unexpectedly. Skill is no longer active.`,
      statusPath: targetPath,
    };
  }

  return {
    ...data,
    stale: false,
    statusPath: targetPath,
  };
}

export function formatStatusBanner(status) {
  if (status.active) {
    const elapsed = status.startedAt
      ? `${((Date.now() - Date.parse(status.startedAt)) / 1000).toFixed(1)}s`
      : "?";
    const multi = status.activeCount > 1 ? ` (${status.activeCount} concurrent)` : "";
    return [
      `● [GHOST-TEST: ACTIVE${multi}]`,
      `  Mode:    ${status.mode || "headless"} (muted=${status.muted !== false}, hidden=${status.hidden !== false})`,
      `  Adapter: ${status.adapter || "generic"}`,
      `  Target:  ${status.target || "unknown"}`,
      `  PID:     ${status.pid} | Elapsed: ${elapsed}`,
      status.message ? `  Step:    ${status.message}` : null,
    ]
      .filter(Boolean)
      .join("\n");
  }

  const lines = ["○ [GHOST-TEST: IDLE]"];
  if (status.stale) {
    lines.push(`  Note:    ${status.message}`);
  } else if (status.lastResult) {
    lines.push(`  Last:    ${status.lastResult} (${status.adapter || "generic"} | ${status.durationMs ?? 0}ms)`);
    if (status.target) lines.push(`  Target:  ${status.target}`);
    if (status.summary) lines.push(`  Summary: ${status.summary}`);
    if (status.finishedAt) lines.push(`  Ended:   ${status.finishedAt}`);
    if (status.reportPath) lines.push(`  Report:  ${status.reportPath}`);
  } else {
    lines.push(`  ${status.message || "Ready (no runs yet)."}`);
  }
  return lines.join("\n");
}
