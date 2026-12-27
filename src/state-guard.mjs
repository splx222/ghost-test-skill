import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { ensureDir } from "./utils.mjs";

const root = () => path.join(process.env.GHOST_TEST_HOME || path.join(os.homedir(), ".ghost-test"), "guard");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

function walk(dir, limit) {
  const out = new Map();
  let bytes = 0;
  const visit = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) visit(f);
      else if (e.isFile()) {
        const s = fs.statSync(f);
        bytes += s.size;
        out.set(path.relative(dir, f), { size: s.size, mtime: s.mtimeMs });
        if (bytes > limit.bytes || out.size > limit.files) throw new Error(`too large to protect: ${dir}`);
      }
    }
  };
  if (fs.existsSync(dir)) visit(dir);
  return out;
}

function regExport(key) {
  const f = path.join(os.tmpdir(), `ghost-${crypto.randomUUID()}.reg`);
  try {
    execFileSync("reg.exe", ["export", key, f, "/y"], { stdio: "ignore", windowsHide: true });
    return fs.readFileSync(f);
  } catch {
    return null; // the key does not exist
  } finally {
    fs.rmSync(f, { force: true });
  }
}

/**
 * Lets a test use the user's real game or app without leaving a trace: saves, settings and installed files
 * are put back exactly as they were. Everything needed to do that is written to disk before the first change,
 * so a run that was killed halfway is undone at the start of the next one.
 */
export class StateGuard {
  constructor({ artifactsDir } = {}) {
    this.dir = path.join(root(), `${process.pid}-${crypto.randomUUID().slice(0, 8)}`);
    this.plan = { pid: process.pid, dirs: [], keys: [], installs: [], keepDir: artifactsDir ? path.join(artifactsDir, "changed-by-test") : null };
  }

  save() {
    ensureDir(this.dir);
    fs.writeFileSync(path.join(this.dir, "plan.json"), JSON.stringify(this.plan));
  }

  /** Protects a folder of saves or settings. Throws when it is too large to copy. */
  protectDir(dir, { bytes = 1_000_000_000, files = 30000 } = {}) {
    if (this.plan.dirs.some((d) => d.dir === dir)) return;
    const before = walk(dir, { bytes, files });
    const copy = path.join(this.dir, `dir${this.plan.dirs.length}`);
    ensureDir(copy);
    if (before.size) fs.cpSync(dir, copy, { recursive: true, preserveTimestamps: true, filter: (f) => !fs.lstatSync(f).isSymbolicLink() });
    this.plan.dirs.push({ dir, copy, existed: fs.existsSync(dir), files: [...before] });
    this.save();
  }

  /** Protects a registry key below HKCU, where many Windows games and apps keep their settings. */
  protectKey(key) {
    if (process.platform !== "win32" || !/^HKCU\\Software\\[^\\]+\\./i.test(key)) return;
    const data = regExport(key);
    const file = path.join(this.dir, `key${this.plan.keys.length}.reg`);
    ensureDir(this.dir);
    if (data) fs.writeFileSync(file, data);
    this.plan.keys.push({ key, file: data ? file : null });
    this.save();
  }

  /** Copies a file or folder into place. Whatever was there before is moved aside and comes back later. */
  install(from, to) {
    const backup = fs.existsSync(to) ? path.join(this.dir, `old${this.plan.installs.length}`) : null;
    let created = to; // the topmost folder that does not exist yet goes away again afterwards
    while (!fs.existsSync(path.dirname(created))) created = path.dirname(created);
    this.plan.installs.push({ to, created: backup ? to : created, backup });
    this.save();
    if (backup) moveTo(to, backup);
    ensureDir(path.dirname(to));
    fs.cpSync(from, to, { recursive: true });
  }

  restore() {
    return restorePlan(this.dir, this.plan);
  }
}

function moveTo(from, to) {
  ensureDir(path.dirname(to));
  try {
    fs.renameSync(from, to);
  } catch {
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true }); // another drive
    fs.rmSync(from, { recursive: true, force: true });
  }
}

function restorePlan(dir, plan) {
  const report = { restoredFiles: 0, removedNewFiles: 0, settingsRestored: 0, errors: [] };
  const attempt = (what, fn) => {
    for (let i = 0; ; i++) {
      try { return fn(); } catch (err) {
        // A game that is just closing can hold its files for another moment.
        if (i >= 8) { report.errors.push(`${what}: ${err.message}`); return; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
    }
  };
  for (const i of [...plan.installs].reverse()) {
    attempt(i.to, () => {
      if (i.backup && !fs.existsSync(i.backup)) return; // stopped before the original was moved
      fs.rmSync(i.created, { recursive: true, force: true });
      if (i.backup) moveTo(i.backup, i.to);
    });
  }
  for (const [n, d] of plan.dirs.entries()) {
    attempt(d.dir, () => {
      const was = new Map(d.files);
      const now = walk(d.dir, { bytes: Infinity, files: Infinity });
      for (const rel of now.keys()) {
        if (was.has(rel)) continue;
        // Files the test created are kept with the results rather than deleted.
        const f = path.join(d.dir, rel);
        if (plan.keepDir) moveTo(f, path.join(plan.keepDir, String(n), rel)); else fs.rmSync(f);
        report.removedNewFiles++;
      }
      for (const [rel, s] of was) {
        const cur = now.get(rel);
        if (cur && cur.size === s.size && Math.abs(cur.mtime - s.mtime) < 2) continue;
        const f = path.join(d.dir, rel);
        ensureDir(path.dirname(f));
        fs.copyFileSync(path.join(d.copy, rel), f);
        fs.utimesSync(f, new Date(), new Date(s.mtime));
        report.restoredFiles++;
      }
      if (!d.existed) removeEmpty(d.dir);
    });
  }
  for (const k of plan.keys) {
    attempt(k.key, () => {
      const now = regExport(k.key);
      const was = k.file ? fs.readFileSync(k.file) : null;
      if ((!now && !was) || (now && was && now.equals(was))) return;
      if (now) execFileSync("reg.exe", ["delete", k.key, "/f"], { stdio: "ignore", windowsHide: true });
      if (was) execFileSync("reg.exe", ["import", k.file], { stdio: "ignore", windowsHide: true });
      report.settingsRestored++;
    });
  }
  // Backups stay on disk if anything could not be put back.
  if (report.errors.length) report.backupKeptAt = dir;
  else fs.rmSync(dir, { recursive: true, force: true });
  return report;
}

function removeEmpty(dir) {
  if (!fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) removeEmpty(path.join(dir, e.name));
  if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
}

/** Undoes runs that were killed before they could clean up. Returns what was repaired. */
export function repairInterruptedRuns() {
  const done = [];
  let names = [];
  try { names = fs.readdirSync(root()); } catch { return done; }
  for (const n of names) {
    const dir = path.join(root(), n);
    try {
      const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
      if (!alive(plan.pid)) done.push({ run: n, ...restorePlan(dir, plan) });
    } catch { /* still being written, or already repaired by another run */ }
  }
  return done;
}

/** Where a built Unity game keeps saves and settings, read from the game's own app.info file. */
export function unityState(exe) {
  const data = exe.replace(/(\.exe|\.x86_64|\.x86)?$/i, "_Data");
  let info;
  try { info = fs.readFileSync(path.join(data, "app.info"), "utf8").split(/\r?\n/).map((s) => s.trim()); } catch { return null; }
  const [company, product] = info;
  if (!company || !product) return null;
  const home = os.homedir();
  return process.platform === "win32"
    ? { dirs: [path.join(home, "AppData", "LocalLow", company, product)], keys: [`HKCU\\Software\\${company}\\${product}`] }
    : { dirs: [path.join(home, process.platform === "darwin" ? "Library/Application Support" : ".config/unity3d", company, product)], keys: [] };
}
