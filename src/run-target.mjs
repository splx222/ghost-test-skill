import fs from "node:fs";
import path from "node:path";
import { runAppTest } from "./app.mjs";
import { runSilentCommand } from "./engines.mjs";
import { findLogIssues } from "./log-issues.mjs";
import { findFiles } from "./locate.mjs";
import { hostSupport } from "./native/index.mjs";
import { ensureDir } from "./utils.mjs";

const brief = ({ ok, exitCode, durationMs, summary, timedOut, artifacts }) => ({ ok, exitCode, durationMs, summary, timedOut, artifacts });

/**
 * Tests a Godot, Unity or Unreal project in stages, stopping at the first stage that fails:
 * a quick check without graphics, then the real game played out of sight.
 */
export async function runEngineProject({ detection, plan, artifactsDir, actions, options, onStep }) {
  const cwd = detection.projectDir || detection.target;
  const engine = plan.binary;
  const phases = {};
  const { timeoutMs, idleTimeoutMs, play, headlessOnly, launchArgs = [], ignoreLog = [] } = options;

  const stage = async (name, command, args, { failOnLog = true, limit = timeoutMs } = {}) => {
    onStep(`${detection.type}: ${name}`);
    const r = await runSilentCommand({ command, args, cwd, timeoutMs: limit, idleTimeoutMs, artifactsDir: path.join(artifactsDir, name), adapter: detection.adapter });
    // Engines report script errors in the log and still exit 0.
    const issues = failOnLog ? findLogIssues(`${r.stdout}\n${r.stderr}`, ignoreLog) : [];
    if (issues.length) {
      r.ok = false;
      r.problems = issues;
      r.summary = `${issues.length} engine error(s): ${issues[0]}`;
    }
    phases[name] = brief(r);
    return r;
  };
  const done = (r) => ({ ...r, adapter: detection.adapter, detection, plan, phases, honestLimitation: r.honestLimitation ?? null });
  const wantsPlay = !headlessOnly && (play || actions.length > 0 || detection.type === "godot");
  const support = wantsPlay ? hostSupport() : null;
  const cannotPlay = wantsPlay && !support.available ? `Only the check without graphics ran. The game itself was not played: ${support.reason}` : null;
  const playGame = async (spec) => done(await runAppTest({ spec, artifactsDir, actions, ignoreLog, ...options.app, timeoutMs, onStep }));

  if (detection.type === "godot") {
    // Without its import cache Godot cannot load textures or sounds, and every check would fail.
    if (!fs.existsSync(path.join(cwd, ".godot")) && /config_version=5/.test(fs.readFileSync(path.join(cwd, "project.godot"), "utf8"))) {
      const r = await stage("import", engine, ["--headless", "--path", cwd, "--import"], { failOnLog: false });
      if (!r.ok) return done(r);
    }
    const check = await stage("check", engine, plan.checkCommand.slice(1));
    if (!check.ok || !wantsPlay || cannotPlay) return done({ ...check, ...(cannotPlay ? { honestLimitation: cannotPlay } : {}) });
    return playGame({ command: engine, args: ["--path", cwd, "--windowed", ...launchArgs], cwd, kind: "godot" });
  }

  if (detection.type === "unity") {
    if (isLocked(path.join(cwd, "Temp", "UnityLockfile"))) {
      return done({ ok: false, skipped: true, artifacts: [], summary: "This Unity project is open in the editor right now, and Unity allows only one copy at a time. Close the editor and run this again." });
    }
    const compile = await stage("compile", engine, plan.checkCommand.slice(1));
    if (!compile.ok) return done(compile);
    let last = compile;
    const hasTests = findFiles(path.join(cwd, "Assets"), (e) => e.isFile() && e.name.endsWith(".asmdef"), { depth: 8 })
      .some((f) => /TestAssemblies|TestRunner|nunit/i.test(fs.readFileSync(f, "utf8")));
    for (const mode of hasTests ? ["EditMode", "PlayMode"] : []) {
      const xml = path.join(artifactsDir, `${mode}-results.xml`);
      const args = ["-batchmode", ...(mode === "EditMode" ? ["-nographics"] : []), "-projectPath", cwd, "-runTests", "-testPlatform", mode, "-testResults", xml, "-logFile", "-"];
      last = await stage(mode, engine, args, { failOnLog: false });
      const run = fs.existsSync(xml) ? fs.readFileSync(xml, "utf8").match(/<test-run\b[^>]*>/)?.[0] : null;
      const n = (k) => Number(run?.match(new RegExp(`\\b${k}="(\\d+)"`))?.[1] || 0);
      phases[mode].tests = run ? { total: n("total"), passed: n("passed"), failed: n("failed") } : null;
      if (run && n("failed") > 0) { last.ok = false; last.summary = `${n("failed")} of ${n("total")} ${mode} test(s) failed`; }
      if (!last.ok) return done(last);
    }
    if (!wantsPlay || cannotPlay) return done({ ...last, honestLimitation: cannotPlay || "The project was compiled and its tests were run, but the game was not played. Add --play or --actions for that." });
    const out = path.join(artifactsDir, "build");
    ensureDir(out);
    const [flag, target, file] = process.platform === "win32" ? ["-buildWindows64Player", "Win64", "Game.exe"]
      : process.platform === "darwin" ? ["-buildOSXUniversalPlayer", "OSXUniversal", "Game.app"] : ["-buildLinux64Player", "Linux64", "Game.x86_64"];
    const built = await stage("build", engine, ["-batchmode", "-nographics", "-quit", "-projectPath", cwd, "-buildTarget", target, flag, path.join(out, file), "-logFile", "-"]);
    let command = path.join(out, file);
    if (built.ok && process.platform === "darwin") command = findFiles(path.join(command, "Contents", "MacOS"), (e) => e.isFile(), { depth: 0 })[0];
    if (!built.ok || !command || !fs.existsSync(command)) return done({ ...built, ok: false, summary: built.ok ? "Unity finished but produced no game. Check that at least one scene is enabled in Build Settings." : built.summary });
    return playGame({ command, args: launchArgs, cwd: out, kind: "unity-player" });
  }

  const check = await stage("automation", engine, plan.checkCommand.slice(1));
  if (!check.ok || !wantsPlay || cannotPlay) return done({ ...check, honestLimitation: cannotPlay || (check.ok ? "Automation tests ran without graphics; the game was not played. Add --play or --actions for that." : null) });
  return playGame({
    command: engine.replace(/-Cmd(?=(\.exe)?$)/, ""), cwd, kind: "unreal", windowTimeoutMs: 180000,
    args: [detection.target, "-game", "-windowed", "-ResX=1280", "-ResY=720", "-unattended", "-nosplash", "-stdout", "-FullStdOutLogOutput", ...launchArgs],
  });
}

/** Unity keeps this file open while the editor runs, so failing to open it for writing means "in use". */
function isLocked(file) {
  if (!fs.existsSync(file)) return false;
  if (process.platform !== "win32") return true;
  try {
    fs.closeSync(fs.openSync(file, "r+"));
    return false;
  } catch {
    return true;
  }
}
