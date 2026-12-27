import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { findFiles } from "./locate.mjs";
import { findExecutableOnPath } from "./utils.mjs";

const read = (f) => { try { return fs.readFileSync(f, "utf8").replace(/^\uFEFF/, ""); } catch { return ""; } };

/** Simple "key: value" front matter, including folded and literal blocks. */
function frontMatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return null;
  const out = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) { key = kv[1]; out[key] = /^[>|][+-]?$/.test(kv[2]) ? "" : kv[2].replace(/^(["'])(.*)\1$/, "$2"); }
    else if (key && /^\s+\S/.test(line)) out[key] = `${out[key]} ${line.trim()}`.trim();
  }
  return { fields: out, raw: m[1] };
}

function syntaxCheck(file, tools) {
  const run = (cmd, args) => { execFileSync(cmd, args, { stdio: "pipe", windowsHide: true, timeout: 20000 }); };
  const ext = path.extname(file).toLowerCase();
  if ([".js", ".mjs", ".cjs"].includes(ext)) return () => run(process.execPath, ["--check", file]);
  if (ext === ".py" && tools.python) return () => run(tools.python, ["-I", "-c", "import ast,sys;ast.parse(open(sys.argv[1],encoding='utf-8-sig').read(),sys.argv[1])", file]);
  if (ext === ".sh" && tools.bash) return () => run(tools.bash, ["-n", file.replaceAll("\\", "/")]);
  if (ext === ".json") return () => JSON.parse(read(file));
  if (ext === ".ps1" && process.platform === "win32") {
    return () => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$e=$null; [void][Management.Automation.Language.Parser]::ParseFile($env:GHOST_PS,[ref]$null,[ref]$e); if($e){[Console]::Error.WriteLine($e[0].ToString());exit 1}`.replace("$env:GHOST_PS", `'${file.replaceAll("'", "''")}'`)]);
  }
  return null;
}

/** Checks an agent skill or plugin: front matter, files it points to, and that every bundled script parses. */
export function checkSkill(target) {
  const problems = [];
  const warnings = [];
  const isFile = fs.statSync(target).isFile();
  const root = isFile ? path.dirname(target) : target;
  const skills = isFile ? [target] : findFiles(root, (e) => e.isFile() && e.name === "SKILL.md", { depth: 5 });
  const names = new Map();
  const plugin = path.join(root, ".claude-plugin", "plugin.json");
  if (fs.existsSync(plugin)) {
    try { const j = JSON.parse(read(plugin)); if (!/^[a-z0-9][a-z0-9-]*$/.test(j.name || "")) problems.push("plugin.json: name must be lowercase words joined by hyphens"); } catch (e) { problems.push(`plugin.json: ${e.message}`); }
  }
  if (!skills.length && !fs.existsSync(plugin)) problems.push("No SKILL.md found");
  let links = 0;
  for (const file of skills) {
    const label = path.relative(root, file) || "SKILL.md";
    const dir = path.dirname(file);
    const text = read(file);
    const fm = frontMatter(text);
    if (!fm) { problems.push(`${label}: must begin with front matter between two --- lines`); continue; }
    const { name, description } = fm.fields;
    if (!name) problems.push(`${label}: 'name' is missing`);
    else {
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) problems.push(`${label}: name '${name}' must be lowercase letters, digits and hyphens, at most 64 characters`);
      if (names.has(name)) problems.push(`${label}: name '${name}' is already used by ${names.get(name)}`);
      names.set(name, label);
    }
    if (!description) problems.push(`${label}: 'description' is missing, so an agent can never decide to use the skill`);
    else {
      if (description.length > 1024) problems.push(`${label}: description has ${description.length} characters; the limit is 1024`);
      if (!/\b(use|when|whenever|trigger)/i.test(description)) warnings.push(`${label}: description does not say when to use the skill`);
      if (/^[^"'>|].*: /.test(fm.raw.match(/^description:\s*(.*)$/m)?.[1] || "")) warnings.push(`${label}: description contains ": " without quotes, which strict YAML readers reject`);
    }
    const body = text.slice(text.indexOf("---", 3) + 3);
    const lines = body.split("\n").length;
    if (lines > 500) warnings.push(`${label}: ${lines} lines long; over 500 is better split into linked files`);
    const prose = body.replace(/```[\s\S]*?```/g, "");
    for (const m of prose.matchAll(/\]\((?!https?:|mailto:|#|<)([^)\s#]+)[^)]*\)/g)) {
      links++;
      if (!fs.existsSync(path.resolve(dir, decodeURIComponent(m[1])))) problems.push(`${label}: links to ${m[1]}, which does not exist`);
    }
    for (const m of prose.matchAll(/`((?:scripts|references|assets|templates|examples)\/[\w./-]+\.\w+)`/g)) {
      links++;
      if (!fs.existsSync(path.resolve(dir, m[1]))) problems.push(`${label}: mentions ${m[1]}, which does not exist`);
    }
  }
  const tools = { python: findExecutableOnPath(process.platform === "win32" ? ["python"] : ["python3", "python"]), bash: findExecutableOnPath(["bash"]) };
  if (tools.bash && /system32/i.test(tools.bash)) tools.bash = null; // the WSL starter, not a shell that can read this path
  const scripts = isFile && skills.length === 1 && path.resolve(root) === path.resolve(target) ? [] : findFiles(root, (e) => e.isFile() && /\.(m?js|cjs|py|sh|json|ps1)$/i.test(e.name) && !/^(tsconfig|jsconfig).*\.json$/i.test(e.name), { depth: 6 }).slice(0, 500);
  let checked = 0;
  for (const f of scripts) {
    const check = syntaxCheck(f, tools);
    if (!check) continue;
    checked++;
    try { check(); } catch (err) { problems.push(`${path.relative(root, f)}: ${String(err.stderr || err.message).trim().split(/\r?\n/).filter(Boolean).slice(-1)[0]}`); }
  }
  return {
    ok: problems.length === 0, adapter: "skill", target, problems, warnings, artifacts: [], skills: [...names.keys()], checkedScripts: checked, checkedLinks: links,
    honestLimitation: "This checks that the skill is well formed and its scripts parse. Whether an agent follows it well can only be judged by using it on real tasks.",
    summary: problems.length ? `${problems.length} problem(s): ${problems[0]}` : `Skill is well formed (${names.size} skill(s), ${checked} script(s) and ${links} link(s) checked).`,
  };
}

/** A copy of a VS Code extension's folder rules: what must be right before an editor will load it. */
export function checkEditorExtension(dir) {
  const problems = [];
  const pkg = JSON.parse(read(path.join(dir, "package.json")));
  for (const k of ["name", "version", "engines"]) if (!pkg[k]) problems.push(`package.json: '${k}' is missing`);
  if (!pkg.publisher) problems.push("package.json: 'publisher' is missing");
  const main = pkg.main && ["", ".js", ".cjs", "/index.js"].map((x) => path.join(dir, pkg.main + x)).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  if (pkg.main && !main) problems.push(`package.json: main file ${pkg.main} does not exist${pkg.scripts?.compile ? "; run: npm run compile" : pkg.scripts?.build ? "; run: npm run build" : ""}`);
  const c = pkg.contributes || {};
  for (const f of [...(c.themes || []), ...(c.grammars || []), ...(c.snippets || []), ...(c.iconThemes || []), ...(c.languages || []).map((l) => ({ path: l.configuration }))]) if (f.path && !fs.existsSync(path.join(dir, f.path))) problems.push(`package.json: ${f.path} does not exist`);
  return { problems, id: `${pkg.publisher}.${pkg.name}`, commands: (c.commands || []).map((x) => x.command), name: pkg.displayName || pkg.name };
}

