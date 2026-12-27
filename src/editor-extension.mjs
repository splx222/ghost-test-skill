import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAppTest } from "./app.mjs";
import { createTempDir, removeDirSafe } from "./utils.mjs";

const PROBE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "native", "editor", "probe.cjs");

/** Loads an extension in a throwaway editor profile, activates it, and checks its commands from the inside. */
export async function runEditorExtension({ detection, files, args = [], artifactsDir, actions = [], commands = [], timeoutMs, appOptions = {}, onStep = () => {} }) {
  const profile = createTempDir("ghost-test-editor-");
  const report = path.join(profile, "report.json");
  const readReport = () => { try { return JSON.parse(fs.readFileSync(report, "utf8")); } catch { return null; } };
  try {
    const result = await runAppTest({
      ...appOptions,
      spec: {
        command: detection.editor, kind: "electron", cwd: detection.target,
        // The editor's own errors are not the extension's, and released editors may refuse a debugging port.
        noDebugPort: true,
        env: { GHOST_EXT_PROBE: JSON.stringify({ id: files.id, commands: files.commands, run: commands, report, hold: actions.length > 0 }) },
        args: [`--extensionDevelopmentPath=${detection.target}`, `--extensionTestsPath=${PROBE}`, `--extensions-dir=${path.join(profile, "ext")}`,
          "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-updates", "--disable-telemetry", "--new-window", ...args],
      },
      artifactsDir, timeoutMs, onStep,
      actions: [{ type: "waitForFile", path: report, timeoutMs: Math.min(timeoutMs || 90000, 90000) }, ...actions],
    });
    const probe = readReport();
    const problems = [];
    if (!probe) problems.push("The editor never got as far as loading the extension");
    else if (!probe.found) problems.push(`The editor did not find the extension ${files.id}`);
    else {
      problems.push(...probe.errors.map((e) => `Extension failed: ${e}`));
      if (!probe.activated && !probe.errors.length) problems.push("The extension did not activate");
      problems.push(...probe.missingCommands.map((c) => `Command ${c} is listed in package.json but was never registered`));
      problems.push(...probe.ran.filter((r) => !r.ok).map((r) => `Command ${r.command} failed: ${r.error}`));
    }
    // Steps the caller asked for still count; how the editor itself looks or quits does not.
    const steps = (result.actions || []).slice(1);
    problems.push(...steps.map((r, i) => (r.ok ? null : `Step ${i + 1} (${r.action}) failed: ${r.error}`)).filter(Boolean));
    return {
      ...result, ok: problems.length === 0, adapter: "editor-extension", target: detection.target, probe, problems,
      actions: steps, warnings: (result.warnings || []).filter((w) => !/looks like an error|accessible name|debugging switches/.test(w)),
      summary: problems.length ? `${problems.length} problem(s): ${problems[0]}` : `Extension activated in ${path.basename(detection.editor)} ${probe.editor}; ${files.commands.length} command(s) registered, ${probe.ran.length} run.`,
    };
  } finally {
    removeDirSafe(profile);
  }
}
