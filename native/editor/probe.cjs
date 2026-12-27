// Runs inside the editor's own extension host, so it can tell for certain whether the extension works.
const fs = require("fs");

exports.run = async function run() {
  const vscode = require("vscode");
  const { id, commands, run: toRun, report, hold } = JSON.parse(process.env.GHOST_EXT_PROBE);
  const out = { editor: vscode.version, found: false, activated: false, missingCommands: [], ran: [], errors: [] };
  const message = (e) => String((e && (e.stack || e.message)) || e).split("\n").slice(0, 4).join("\n");
  const limit = (p, what) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what} did not finish within 20 seconds`)), 20000))]);
  process.on("unhandledRejection", (e) => { if (String(e && e.stack).includes(out.path || "\0")) out.errors.push(`Unhandled: ${message(e)}`); });
  try {
    const ext = vscode.extensions.getExtension(id);
    if (ext) {
      out.found = true;
      out.path = ext.extensionPath;
      await limit(ext.activate(), "activate()");
      out.activated = ext.isActive;
      const known = new Set(await vscode.commands.getCommands(true));
      out.missingCommands = commands.filter((c) => !known.has(c));
      for (const c of toRun) {
        try {
          // A command that asks the user something never returns by itself, which is not a failure.
          const r = await Promise.race([Promise.resolve(vscode.commands.executeCommand(c)).then(() => "finished"), new Promise((ok) => setTimeout(ok, 5000, "still waiting (it may be asking for input)"))]);
          out.ran.push({ command: c, ok: true, result: r });
        } catch (e) {
          out.ran.push({ command: c, ok: false, error: message(e) });
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  } catch (e) {
    out.errors.push(message(e));
  }
  delete out.path;
  fs.writeFileSync(report, JSON.stringify(out));
  if (hold) await new Promise(() => {}); // on-screen steps follow; ghost-test closes the editor
};
