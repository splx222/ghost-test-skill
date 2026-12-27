import { spawn } from "node:child_process";

/**
 * Starts a zero-dependency, per-PID OS audio session muter for a spawned command tree.
 *
 * - Windows: handled by the isolation engine (native/windows/GhostHost.cs), which mutes each session as
 *   it is created and puts Windows' remembered per-program mute setting back afterwards.
 * - Linux: Uses `pactl` (PulseAudio/PipeWire) if installed to mute matching sink-inputs.
 * - macOS: Core Audio does not expose a zero-dependency per-PID mute API to unprivileged scripts.
 */
export function startProcessAudioMuter(rootPid, { enabled = true, pollMs = 120 } = {}) {
  if (!enabled || !rootPid) {
    return { active: false, platform: process.platform, mode: "disabled", stop: () => {} };
  }

  if (process.platform === "linux") {
    const safeRootPid = Math.max(1, Math.floor(Number(rootPid)));
    const shScript = `
TARGET=${safeRootPid}
command -v pactl >/dev/null 2>&1 || exit 0
while kill -0 "$TARGET" 2>/dev/null; do
  PIDS=$(pstree -p "$TARGET" 2>/dev/null | grep -oE '\\([0-9]+\\)' | tr -d '()' || echo "$TARGET")
  if [ -z "$PIDS" ]; then PIDS="$TARGET"; fi
  pactl list sink-inputs 2>/dev/null | awk -v pids=" $PIDS $TARGET " '
    /^Sink Input #/ { id = substr($3, 2) }
    /application.process.id =/ {
      gsub(/"/, "", $3)
      if (index(pids, " " $3 " ") > 0 && id != "") print id
    }
  ' | while read -r sid; do
    pactl set-sink-input-mute "$sid" 1 2>/dev/null || true
  done
  sleep 0.15
done
`;
    let child = null;
    try {
      child = spawn("sh", ["-c", shScript], { stdio: "ignore", detached: false });
      child.unref?.();
      child.on("error", () => {});
    } catch {
      child = null;
    }
    return {
      active: Boolean(child && child.pid),
      pid: child?.pid ?? null,
      platform: "linux",
      mode: "linux-pactl-per-pid-mute",
      stop: () => {
        if (!child) return;
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {
          // ignore
        }
        child = null;
      },
    };
  }

  return {
    active: false,
    platform: process.platform,
    mode: "env-only-fallback",
    reason: "macOS Core Audio does not allow unprivileged zero-dependency per-PID muting without a virtual audio driver or ScreenCaptureKit/AudioTap permission.",
    stop: () => {},
  };
}
