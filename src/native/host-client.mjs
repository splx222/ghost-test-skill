import { spawn } from "node:child_process";
import readline from "node:readline";

/**
 * Talks JSON lines to a platform isolation engine (GhostHost.exe, ghost-mac or ghost_host.py).
 * All three speak the same protocol, so everything above this file is platform independent.
 */
export class HostClient {
  constructor(command, args, options = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.final = {};
    this.stderr = "";
    this.proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...options });
    this.proc.stdin.on("error", () => {});
    this.proc.stderr.on("data", (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.hello = new Promise((resolve, reject) => { this._hello = { resolve, reject }; });
    this.hello.catch(() => {});
    this.exited = new Promise((resolve) => {
      const done = (why) => {
        if (this.closed) return;
        this.closed = true;
        const err = new Error(`Isolation engine stopped${why ? ` (${why})` : ""}: ${this.stderr.trim() || "no details"}`);
        this._hello.reject(err);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        resolve();
      };
      this.proc.on("error", (e) => done(e.message));
      this.proc.on("close", (code) => done(code ? `code ${code}` : ""));
    });
    readline.createInterface({ input: this.proc.stdout }).on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.ready) return this._hello.resolve(msg);
      if (msg.id == null) return void Object.assign(this.final, msg); // closing report from the guardian
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); p.resolve(msg); }
    });
  }

  ready(timeoutMs) {
    let t;
    return Promise.race([
      this.hello,
      new Promise((_, reject) => { t = setTimeout(() => { this.kill(); reject(new Error("Isolation engine did not start in time")); }, timeoutMs); }),
    ]).finally(() => clearTimeout(t));
  }

  /** Resolves with the engine's reply. Replies with ok:false are returned, not thrown. */
  send(cmd, params = {}, timeoutMs = 45000) {
    if (this.closed) return Promise.reject(new Error("Isolation engine is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`'${cmd}' got no answer from the isolation engine within ${timeoutMs}ms`));
      }, timeoutMs);
      const settle = (fn) => (v) => { clearTimeout(timer); fn(v); };
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.proc.stdin.write(`${JSON.stringify({ ...params, id, cmd })}\n`);
    });
  }

  /** Stops the app and the engine. Returns the engine's last state plus the guardian's report. */
  async quit() {
    let last = {};
    try { last = await this.send("quit", {}, 15000); } catch { /* the engine is gone; the OS cleaned up */ }
    let t;
    await Promise.race([this.exited, new Promise((r) => { t = setTimeout(r, 5000); })]);
    clearTimeout(t);
    this.kill();
    return { ...last, ...this.final };
  }

  kill() {
    try { this.proc.stdin.end(); } catch { /* closing stdin is what makes the engine clean up */ }
    if (!this.closed) setTimeout(() => { if (!this.closed) this.proc.kill(); }, 2000).unref?.();
  }
}
