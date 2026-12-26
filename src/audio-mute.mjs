import { spawn } from "node:child_process";

/**
 * Starts a zero-dependency, per-PID OS audio session muter for a spawned command tree.
 *
 * - Windows: PowerShell + inline C# Core Audio COM (IMMDeviceEnumerator ->
 *   IAudioSessionManager2 -> IAudioSessionControl2.GetProcessId -> ISimpleAudioVolume.SetMute).
 *   Uses CreateToolhelp32Snapshot to track child PIDs rapidly with zero WMI overhead.
 *   Silences WASAPI / DirectSound / XAudio2 / Electron / engine audio strictly for
 *   the target PID tree without touching the user's Spotify/YouTube/calls.
 * - Linux: Uses `pactl` (PulseAudio/PipeWire) if installed to mute matching sink-inputs.
 * - macOS: Core Audio does not expose a zero-dependency per-PID mute API to unprivileged scripts.
 */
export function startProcessAudioMuter(rootPid, { enabled = true, pollMs = 120 } = {}) {
  if (!enabled || !rootPid) {
    return { active: false, platform: process.platform, mode: "disabled", stop: () => {} };
  }

  if (process.platform === "win32") {
    const safeRootPid = Math.max(1, Math.floor(Number(rootPid)));
    const safePollMs = Math.max(50, Math.min(1000, Math.floor(Number(pollMs) || 120)));

    const psScript = `
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class GhostAudioMuter {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct PROCESSENTRY32 {
        public uint dwSize;
        public uint cntUsage;
        public uint th32ProcessID;
        public IntPtr th32DefaultHeapID;
        public uint th32ModuleID;
        public uint cntThreads;
        public uint th32ParentProcessID;
        public int pcPriClassBase;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    private const uint TH32CS_SNAPPROCESS = 0x00000002;

    public static HashSet<uint> GetProcessTree(uint rootPid) {
        var result = new HashSet<uint>();
        result.Add(rootPid);
        var children = new Dictionary<uint, List<uint>>();
        IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return result;
        try {
            var pe = new PROCESSENTRY32();
            pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
            if (Process32FirstW(snap, ref pe)) {
                do {
                    if (!children.ContainsKey(pe.th32ParentProcessID)) {
                        children[pe.th32ParentProcessID] = new List<uint>();
                    }
                    children[pe.th32ParentProcessID].Add(pe.th32ProcessID);
                } while (Process32NextW(snap, ref pe));
            }
        } finally {
            CloseHandle(snap);
        }
        var queue = new Queue<uint>();
        queue.Enqueue(rootPid);
        while (queue.Count > 0) {
            uint cur = queue.Dequeue();
            if (children.ContainsKey(cur)) {
                foreach (uint c in children[cur]) {
                    if (result.Add(c)) queue.Enqueue(c);
                }
            }
        }
        return result;
    }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    private class MMDeviceEnumerator {}

    [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceEnumerator {
        int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
        int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
    }

    [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDeviceCollection {
        int GetCount(out int pcDevices);
        int Item(int nDevice, out IMMDevice ppDevice);
    }

    [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IMMDevice {
        int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
    }

    [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionManager2 {
        int GetAudioSessionControl(IntPtr AudioSessionGuid, int StreamFlags, out IntPtr SessionControl);
        int GetSimpleAudioVolume(IntPtr AudioSessionGuid, int StreamFlags, out IntPtr AudioVolume);
        int GetSessionEnumerator(out IAudioSessionEnumerator SessionEnum);
    }

    [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionEnumerator {
        int GetCount(out int SessionCount);
        int GetSession(int SessionIndex, out IAudioSessionControl2 Session);
    }

    [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IAudioSessionControl2 {
        int GetState(out int pRetVal);
        int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string Value, ref Guid EventContext);
        int GetGroupingParam(out Guid pRetVal);
        int SetGroupingParam(ref Guid Override, ref Guid EventContext);
        int RegisterAudioSessionNotification(IntPtr NewNotifications);
        int UnregisterAudioSessionNotification(IntPtr NewNotifications);
        int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string pRetVal);
        int GetProcessId(out uint pRetVal);
        int IsSystemSoundsSession();
        int SetDuckingPreference(bool optOut);
    }

    [Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISimpleAudioVolume {
        int SetMasterVolume(float fLevel, ref Guid EventContext);
        int GetMasterVolume(out float pfLevel);
        int SetMute(bool bMute, ref Guid EventContext);
        int GetMute(out bool pbMute);
    }

    public static int MuteProcessTree(uint rootPid) {
        int muted = 0;
        var pids = GetProcessTree(rootPid);
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
        IMMDeviceCollection devices;
        // eRender = 0, DEVICE_STATE_ACTIVE = 1
        if (enumerator.EnumAudioEndpoints(0, 1, out devices) != 0 || devices == null) return 0;
        int devCount = 0;
        devices.GetCount(out devCount);
        Guid iidMgr = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
        Guid emptyGuid = Guid.Empty;
        for (int d = 0; d < devCount; d++) {
            IMMDevice dev;
            if (devices.Item(d, out dev) != 0 || dev == null) continue;
            object mgrObj;
            if (dev.Activate(ref iidMgr, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) continue;
            var mgr = mgrObj as IAudioSessionManager2;
            if (mgr == null) continue;
            IAudioSessionEnumerator sessionEnum;
            if (mgr.GetSessionEnumerator(out sessionEnum) != 0 || sessionEnum == null) continue;
            int count = 0;
            sessionEnum.GetCount(out count);
            for (int i = 0; i < count; i++) {
                IAudioSessionControl2 ctl;
                if (sessionEnum.GetSession(i, out ctl) != 0 || ctl == null) continue;
                uint spid = 0;
                if (ctl.GetProcessId(out spid) == 0 && pids.Contains(spid)) {
                    var vol = ctl as ISimpleAudioVolume;
                    if (vol != null) {
                        bool isMuted = false;
                        vol.GetMute(out isMuted);
                        if (!isMuted) {
                            vol.SetMute(true, ref emptyGuid);
                            muted++;
                        }
                    }
                }
            }
        }
        return muted;
    }
}
"@

$targetPid = [uint32]${safeRootPid}
$deadline = [DateTime]::UtcNow.AddMinutes(10)
while ([DateTime]::UtcNow -lt $deadline) {
    try {
        [void][GhostAudioMuter]::MuteProcessTree($targetPid)
    } catch { }
    try {
        $p = Get-Process -Id $targetPid -ErrorAction Stop
        if ($p.HasExited) { break }
    } catch {
        break
    }
    Start-Sleep -Milliseconds ${safePollMs}
}
`;

    let child = null;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", psScript],
        {
          stdio: "ignore",
          windowsHide: true,
          detached: false,
        }
      );
      child.unref?.();
      child.on("error", () => {});
    } catch {
      child = null;
    }

    return {
      active: Boolean(child && child.pid),
      pid: child?.pid ?? null,
      platform: "win32",
      mode: "windows-wasapi-per-pid-mute",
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
