// Real programs on the private desktop. Windows only: this is the engine that could be tried on a real machine.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "ghost-test.mjs");
const FX = path.join(ROOT, "examples", "fixtures");
const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

export async function appFeatureTests(test, tmp) {
  const compile = (src, out) => { execFileSync(CSC, ["-nologo", "-target:winexe", "-r:System.Windows.Forms.dll", "-r:System.Drawing.dll", `-out:${out}`, src], { stdio: "pipe", windowsHide: true }); return out; };
  const cli = (args, env = {}, command = null) => {
    const opt = { cwd: ROOT, env: { ...process.env, GHOST_TEST_STATE_DIR: path.join(tmp, "state"), ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 1 << 28 };
    try { return { exit: 0, r: JSON.parse(execFileSync(process.execPath, [BIN, ...args, "--no-indicator", "--json", ...(command ? ["--", ...command] : [])], opt)) }; } catch (e) {
      let r; try { r = JSON.parse(e.stdout); } catch { throw new Error(`no report: ${e.stdout} ${e.stderr || e.message}`); }
      return { exit: e.status, r };
    }
  };
  const why = (x) => JSON.stringify({ exit: x.exit, s: x.r.summary, p: x.r.problems, w: x.r.warnings, a: x.r.actions }).slice(0, 2500);
  const steps = (name, a) => { const f = path.join(tmp, `${name}.json`); fs.writeFileSync(f, JSON.stringify(a)); return ["--actions", f]; };
  const put = (dir, files) => { for (const [n, t] of Object.entries(files)) { const f = path.join(dir, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); } return dir; };

  const app = compile(path.join(FX, "windows-app", "WinApp.cs"), path.join(tmp, "WinApp.exe"));
  const game = compile(path.join(FX, "mod-game", "ModGame.cs"), path.join(tmp, "ModGame.exe"));

  await test("app: a real Windows program is used out of sight, start to finish", () => {
    const x = cli(["test", app, ...steps("app", [
      { type: "fill", automationId: "nameBox", value: "Nik" }, { type: "click", name: "Greet", expectText: "Hello Nik #1" }, { type: "press", key: "Control+s" }, { type: "expectText", text: "saved via ctrl+s" },
      { type: "drag", x: 100, y: 230, toX: 200, toY: 260 }, { type: "expectText", text: "up 172," },
      { type: "click", name: "Sound" }, { type: "audioStats", sampleMs: 600, expectMinPeak: 0.0003 }, { type: "waitForScreenText", text: "Greet" }])]);
    assert.ok(x.r.ok && x.exit === 0, why(x));
    assert.deepEqual(x.r.isolation.leakedWindows, []);
    assert.equal(x.r.isolation.remainingProcesses, 0);
    assert.equal(x.r.audioTelemetry.allSessionsMuted, true);
    assert.ok(x.r.audioTelemetry.producedAudio, "the sound was played, and measured, but muted");
    assert.ok(fs.statSync(x.r.screenshotPath).size > 2000);
  });

  await test("app: a failed expectation, a crash and an error dialog are all caught", () => {
    const wrong = cli(["test", app, ...steps("wrong", [{ type: "click", name: "Greet", expectText: "Goodbye", expectTimeoutMs: 700 }])]);
    assert.ok(!wrong.r.ok && wrong.exit === 1, why(wrong));
    const crash = cli(["test", app, ...steps("crash", [{ type: "click", name: "Crash" }, { type: "wait", ms: 1500 }])]);
    assert.match(crash.r.problems.join(), /exited on its own/, why(crash));
  });

  await test("app: a program that only draws pixels can be read and clicked", () => {
    const f = path.join(tmp, "tk.py");
    fs.writeFileSync(f, 'import tkinter as tk\nr=tk.Tk(); r.geometry("400x220"); n=[0]\nl=tk.Label(r,text="Lives",font=("Segoe UI",22)); l.pack(pady=16)\ndef hit(): n[0]+=1; l.config(text="Damage")\ntk.Button(r,text="Attack",font=("Segoe UI",18),command=hit).pack(); r.mainloop()\n');
    const x = cli(["test", f, ...steps("tk", [{ type: "click", screenText: "Attack", expectScreenChange: true }, { type: "waitForScreenText", text: "Damage" }])]);
    assert.ok(x.r.ok, why(x));
  });

  const install = () => put(path.join(tmp, "game"), { "Mods/UserMod/mod.txt": "User Mod", "saves/slot1.sav": "my precious save" });
  const files = (d) => fs.readdirSync(d, { recursive: true }).map(String).filter((n) => !/game\.log$/.test(n)).sort().map((n) => (fs.statSync(path.join(d, n)).isFile() ? `${n}:${fs.readFileSync(path.join(d, n)).length}:${fs.readFileSync(path.join(d, n)).subarray(0, 40).toString("hex")}` : n)).join("\n");

  await test("mod: runs in the real game, blames only its own errors, leaves saves and mods as they were", () => {
    const g = install();
    fs.copyFileSync(game, path.join(g, "ModGame.exe"));
    const before = files(g);
    const mod = (n, text) => put(path.join(tmp, n), { "mod.txt": text, "ghost-test.mod.json": JSON.stringify({ id: n, game: path.join(g, "ModGame.exe"), install: [`mod.txt=Mods/${n}/mod.txt`], logs: ["game.log"], saves: [path.join(g, "saves")] }) });
    const good = cli(["test", mod("goodmod", "Shiny Swords"), "--wait", "600", ...steps("m", [{ type: "waitForScreenText", text: "Shiny Swords" }])]);
    assert.ok(good.r.ok && good.r.mod.loaded && good.exit === 0, why(good));
    assert.equal(files(g), before);
    const bad = cli(["test", mod("badmod", "boom"), "--wait", "600"]);
    assert.ok(bad.exit === 1 && /NullReference/.test(bad.r.problems.join()) && !/sound bank/.test(bad.r.problems.join()), why(bad));
    assert.equal(files(g), before);
    put(path.join(g, "EasyAntiCheat"), { "x.txt": "" });
    const cheat = cli(["test", path.join(tmp, "goodmod")]);
    assert.ok(cheat.exit === 2 && cheat.r.skipped && /anti-cheat/.test(cheat.r.summary), why(cheat));
    fs.rmSync(path.join(g, "EasyAntiCheat"), { recursive: true });
  });

  await test("mod: finds the game through Steam and loads a content pack through SMAPI", () => {
    const steam = put(path.join(tmp, "steam"), { "steamapps/appmanifest_413150.acf": '"AppState" { "appid" "413150" "installdir" "Stardew Valley" }', "steamapps/common/Stardew Valley/Mods/Dep/manifest.json": '{"UniqueID":"a.dep"}', "steamapps/common/Stardew Valley/Mods/Dep/mod.txt": "Companion Pack", "userdata/1/413150/remote/save": "cloud" });
    fs.copyFileSync(game, path.join(steam, "steamapps/common/Stardew Valley/StardewModdingAPI.exe"));
    const data = put(path.join(tmp, "appdata"), { "StardewValley/Saves/Farm/Farm": "my farm" });
    const mod = put(path.join(tmp, "smod"), { "manifest.json": '{ "Name":"Swords", "Author":"n", "Version":"1.0.0", "UniqueID":"n.swords", /* note */ "ContentPackFor":{"UniqueID":"a.dep"}, }', "content.json": "{}", "mod.txt": "Shiny Swords" });
    const x = cli(["test", mod, "--wait", "600", ...steps("sm", [{ type: "waitForScreenText", text: "Shiny Swords" }, { type: "waitForScreenText", text: "Companion Pack" }])], { GHOST_TEST_STEAM: steam, APPDATA: data });
    assert.equal(x.r.mod.loader, "stardew-smapi", why(x));
    assert.ok(x.r.played && x.r.actions.every((a) => a.ok), why(x));
    assert.equal(fs.readFileSync(path.join(data, "StardewValley/Saves/Farm/Farm"), "utf8"), "my farm");
  });

  await test("mod: mistakes in the mod's own files are found without a game", () => {
    const check = (n, f, want) => { const x = cli(["test", put(path.join(tmp, n), f), "--no-play", "--no-build"]); assert.ok(x.exit === 1 && want.test(x.r.problems.join()), `${n}: ${why(x)}`); };
    check("fab", { "src/main/resources/fabric.mod.json": '{"schemaVersion":1,"id":"m","version":"1","entrypoints":{"main":["com.x.Gone"]}}' }, /com\.x\.Gone does not exist/);
    check("buk", { "src/main/resources/plugin.yml": "name: P\nmain: com.x.P\n" }, /'version' is missing/);
    check("fac", { "info.json": '{"name":"a","version":"1","title":"t","author":"b","factorio_version":"2.0"}' }, /version must look like/);
    check("rim", { "About/About.xml": "<ModMetaData><name>x</name></ModMetaData>" }, /packageId/);
    check("bed", { "manifest.json": '{"format_version":2,"header":{"name":"x","uuid":"1"},"modules":[]}' }, /uuid/);
    check("pack", { "pack.mcmeta": '{"pack":{"pack_format":15}}', "data/a.json": "{oops" }, /a\.json/);
  });

  await test("mod: --install accepts a game's data folder but nothing risky", async () => {
    const { installPlace } = await import("../src/mods.mjs");
    const a = process.env.APPDATA;
    assert.ok(installPlace("C:\\G", "Mods\\X") && installPlace("C:\\G", "%APPDATA%\\Balatro\\Mods\\X"));
    for (const bad of ["..\\X", "", ".", "C:\\Windows\\X", "%APPDATA%\\X", `${a}\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.exe`, "%USERPROFILE%\\.ssh\\x", "%APPDATA%\\..\\..\\.ssh\\config"]) assert.equal(installPlace("C:\\G", bad), null, bad);
  });

  await test("saves: a run that is killed half way is put right by the next one", async () => {
    const dir = put(path.join(tmp, "killed"), { "a.sav": "original" });
    const key = "HKCU\\Software\\GhostTestSuite\\Killed";
    const reg = (...a) => execFileSync("reg.exe", a, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    reg("add", key, "/v", "Level", "/t", "REG_DWORD", "/d", "7", "/f");
    const url = JSON.stringify(new URL("../src/state-guard.mjs", import.meta.url).href);
    try {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `import {StateGuard} from ${url};import fs from 'node:fs';import {execFileSync as x} from 'node:child_process';const g=new StateGuard();g.protectDir(${JSON.stringify(dir)});g.protectKey(${JSON.stringify(key)});fs.writeFileSync(${JSON.stringify(path.join(dir, "a.sav"))},'ruined');fs.writeFileSync(${JSON.stringify(path.join(dir, "b.sav"))},'extra');x('reg.exe',['add',${JSON.stringify(key)},'/v','Level','/t','REG_DWORD','/d','1','/f']);console.log('ready');setInterval(()=>{},1000)`], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      await new Promise((r, no) => { child.stdout.on("data", r); child.on("exit", () => no(new Error("helper ended early"))); });
      const gone = new Promise((r) => child.on("close", r));
      child.kill("SIGKILL");
      await gone;
      assert.equal(fs.readFileSync(path.join(dir, "a.sav"), "utf8"), "ruined");
      const { repairInterruptedRuns } = await import("../src/state-guard.mjs");
      assert.ok(repairInterruptedRuns().length >= 1);
      assert.equal(fs.readFileSync(path.join(dir, "a.sav"), "utf8"), "original");
      assert.ok(!fs.existsSync(path.join(dir, "b.sav")));
      assert.match(reg("query", key, "/v", "Level"), /0x7/);
    } finally { reg("delete", "HKCU\\Software\\GhostTestSuite", "/f"); }
  });

  await test("terminal: menus, arrow keys and prompts work, and the real exit code comes back", () => {
    const f = path.join(tmp, "menu.py");
    fs.writeFileSync(f, 'import msvcrt,sys\nprint("MAIN MENU")\nk=msvcrt.getwch()\nk=msvcrt.getwch() if k in "\\x00\\xe0" else "?"\nprint("Pressed DOWN" if k=="P" else "Pressed OTHER")\nn=input("Name? ")\nprint("Welcome "+n)\nmsvcrt.getwch()\nsys.exit(4)\n');
    const run = (code) => cli(["app", "--terminal", ...steps("tui", [{ type: "waitForScreenText", text: "MAIN MENU" }, { type: "press", key: "ArrowDown" }, { type: "waitForScreenText", text: "Pressed DOWN" }, { type: "type", value: "Nik" }, { type: "press", key: "Enter" }, { type: "waitForScreenText", text: "Welcome Nik" }, { type: "press", key: "a" }, { type: "expectExit", code, timeoutMs: 5000 }])], {}, ["python", f]);
    const good = run(4);
    assert.ok(good.r.ok, why(good));
    const bad = run(0);
    assert.ok(!bad.r.ok && /Exit code 4/.test(bad.r.summary), why(bad));
  });

  await test("app: a console program that opens a window is noticed and tested as an app", () => {
    const f = path.join(tmp, "consolegame.exe");
    execFileSync(CSC, ["-nologo", "-target:exe", "-r:System.Windows.Forms.dll", "-r:System.Drawing.dll", `-out:${f}`, path.join(FX, "windows-app", "WinApp.cs")], { stdio: "pipe", windowsHide: true });
    const x = cli(["test", f]);
    assert.ok(x.r.ok && x.r.adapter === "app" && x.r.durationMs < 20000, why(x));
    const plain = path.join(tmp, "plain.py");
    fs.writeFileSync(plain, "print('no window')");
    assert.equal(cli(["test", plain]).r.adapter, "python");
  });

  await test("exec: answers a program's questions from --input", () => {
    const f = path.join(tmp, "ask.py");
    fs.writeFileSync(f, 'print("sum", int(input())+int(input()))\n');
    const x = cli(["exec", "--input", "20\\n22"], {}, ["python", f]);
    assert.ok(x.r.ok && /sum 42/.test(x.r.stdout), why(x));
  });

  await test("serve: starts a project's server, tests its page, catches server errors, leaves nothing running", () => {
    const dir = put(path.join(tmp, "srv"), { "server.js": `const s=require("http").createServer((q,r)=>{if(q.url==="/api"&&process.argv[2]==="bad")console.error("TypeError: broken\\n    at api (server.js:3:1)");r.setHeader("content-type","text/html");r.end(q.url==="/api"?"ok":'<!doctype html><link rel=icon href="data:,"><p id=p></p><script>fetch("/api").then(r=>r.text()).then(t=>p.textContent=t)</script>')});if(process.argv[2]==="crash")throw new Error("no database");s.listen(0,()=>console.log("Local: http://localhost:"+s.address().port+"/"))` });
    const a = steps("srv", [{ type: "waitForText", selector: "#p", text: "ok" }]);
    const good = cli(["test", dir, "--serve", "node server.js", ...a]);
    assert.ok(good.r.ok, why(good));
    const bad = cli(["test", dir, "--serve", "node server.js bad", ...a]);
    assert.ok(!bad.r.ok && /TypeError: broken/.test(bad.r.summary), why(bad));
    const crash = cli(["test", dir, "--serve", "node server.js crash", ...a]);
    assert.ok(!crash.r.ok && /no database/.test(JSON.stringify(crash.r)), why(crash));
  });

  await test("pictures: an approved screenshot catches a visual change, and four runs at once do not clash", async () => {
    const base = path.join(tmp, "approved.png");
    const a = (n, name) => steps(n, [{ type: "click", name, mouse: true }, { type: "screenshot", name: "s", baseline: base, ignore: [[0, 0, 700, 34]] }]);
    const first = cli(["test", app, ...a("b1", "Greet")]);
    assert.ok(first.r.ok && first.r.actions[1].baselineSaved, why(first));
    const same = a("b2", "Greet");
    const all = await Promise.all([1, 2, 3, 4].map((n) => new Promise((resolve) => {
      let out = "";
      const p = spawn(process.execPath, [BIN, "test", app, ...same, "--no-indicator", "--json", "--out", path.join(tmp, `par${n}`)], { cwd: ROOT, env: { ...process.env, GHOST_TEST_STATE_DIR: path.join(tmp, "state") }, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
      p.stdout.on("data", (d) => { out += d; });
      p.on("close", (exit) => resolve({ exit, r: JSON.parse(out) }));
    })));
    for (const x of all) assert.ok(x.r.ok, why(x));
    const changed = cli(["test", app, ...a("b3", "Agree")]);
    assert.ok(!changed.r.ok && fs.existsSync(changed.r.actions[1].diffPath), why(changed));
  });

  await test("command line: typos stop the run, impossible targets say why, broken skills are caught", () => {
    let e; try { execFileSync(process.execPath, [BIN, "test", app, "--no-indicater"], { stdio: "pipe", windowsHide: true }); } catch (err) { e = err; }
    assert.ok(e?.status === 2 && /Did you mean --no-indicator/.test(String(e.stderr)));
    const apk = cli(["test", path.join(put(path.join(tmp, "u"), { "a.apk": "" }), "a.apk")]);
    assert.ok(apk.exit === 2 && /emulator/.test(apk.r.summary), why(apk));
    assert.ok(cli(["test", ROOT]).r.ok, "this skill itself is well formed");
    const sk = cli(["test", put(path.join(tmp, "sk"), { "SKILL.md": "---\nname: Bad Name\n---\n[x](gone.md)", "scripts/x.py": "def f(:" })]);
    assert.ok(sk.exit === 1 && ["Bad Name", "description", "gone.md", "SyntaxError"].every((w) => sk.r.problems.join().includes(w)), why(sk));
  });
}
