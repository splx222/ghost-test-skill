// Many programs print a serious error and still exit 0 (Godot always does for script errors). These
// patterns are deliberately specific: a log line that merely contains the word "error" is not a failure.
const PATTERNS = [
  /^\s*(SCRIPT ERROR|USER SCRIPT ERROR|USER ERROR|SHADER ERROR): .+/, // Godot
  /^\s*ERROR: (?!.*(?:leaked at exit|still in use at exit)).+/, // Godot engine errors
  /^\s*(?:SCRIPT ERROR: )?Parse Error: .+/,
  /\berror CS\d{4}: .+/, // C# / Unity compiler
  /^\s*(?:Unity\w*|Null\w*|Missing\w*|Index\w*|Argument\w*|Invalid\w*|KeyNotFound|System\.[\w.]*)(?:Exception): .+/,
  /^(?:\[[^\]]*\])*\s*Log\w+: (?:Error|Fatal): .+/, // Unreal
  /Test Completed\. Result=\{Fail\w*\}.*/, // Unreal automation
  /^\s*(?:Fatal error!|Assertion failed: |Ensure condition failed: ).*/,
  /^\s*Unhandled [Ee]xception.*/,
  /^\s*Traceback \(most recent call last\):/,
  /^thread '.*' panicked at .*/, // Rust
  /^panic: .+/, // Go
  /^\s*Exception in thread ".*" .+/, // Java
  /^(?:Uncaught|Unhandled).*(?:Error|Rejection|Exception).*/,
  /Segmentation fault|AddressSanitizer: |\*\*\* Terminating app due to uncaught exception/,
  /^Fatal error: .+/, // Swift
  /^\s*(?:\S+ )?(?:\[vite\] )?Internal server error: .+/, /^\s*Failed to compile\b.*/, // web dev servers
];
// "SomethingError: ..." alone may be an ordinary message; with a stack trace under it, it is a real failure.
const WITH_STACK = /^\s*(?:\[[^\]]*\]\s*)?(?:Uncaught )?(?:[A-Z]\w*)?Error(?: \[\w+\])?: .+/;

/** Returns the distinct lines of a log that show a real failure, except those matching an ignore pattern. */
export function findLogIssues(text, ignore = []) {
  const found = new Set();
  const lines = String(text || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\x1b\[[0-9;]*m/g, "");
    if (!PATTERNS.some((p) => p.test(line)) && !(WITH_STACK.test(line) && /^\s+at .+[:(]/.test(lines[i + 1] || ""))) continue;
    let msg = line.trim();
    if (msg.startsWith("Traceback")) {
      // The useful part of a Python traceback is its last line.
      let j = i + 1;
      while (j < lines.length && (/^\s/.test(lines[j]) || !lines[j])) j++;
      if (lines[j]) msg = `${msg} ${lines[j].trim()}`;
    } else if (/^\s+at:? /.test(lines[i + 1] || "")) msg += ` ${lines[i + 1].trim()}`;
    if (ignore.some((p) => p && msg.includes(p))) continue;
    found.add(msg.slice(0, 500));
  }
  return [...found];
}
