// GhostHost - the Windows isolation engine behind ghost-test.
//
// It runs a program under test on a private, never-displayed Windows desktop, so its windows
// render for real but can never appear on, or take focus from, the desktop the user is working on.
// Compiled on first use from this file with the C# compiler that ships in Windows. No downloads.
//
//   GhostHost.exe launch   creates the private desktop and re-runs itself there as "agent"
//   GhostHost.exe agent    speaks JSON lines on stdin/stdout (one request, one response)
//
// Safety properties:
//   * Input is only ever sent as window messages or UI Automation calls to windows owned by the
//     program under test. SendInput / SetCursorPos are never used: those move the user's real mouse.
//   * Everything started lives in a kill-on-close job object. If ghost-test dies, so does the app.
//   * Only audio sessions belonging to that job are muted, and their mute state is put back after,
//     because Windows remembers it per program.
//
// Language level: C# 5 (the in-box compiler).
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

static class Native
{
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES { public int nLength; public IntPtr lpSecurityDescriptor; public int bInheritHandle; }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic; public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_ASSOCIATE_COMPLETION_PORT { public IntPtr CompletionKey, CompletionPort; }
    [StructLayout(LayoutKind.Sequential)]
    public struct GUITHREADINFO
    {
        public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct UNICODE_STRING { public ushort Length, MaximumLength; public IntPtr Buffer; }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateDesktopW(string name, IntPtr dev, IntPtr mode, int flags, uint access, IntPtr sa);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr OpenDesktopW(string name, int flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateWindowStationW(string name, uint flags, uint access, IntPtr sa);
    [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessWindowStation(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] public static extern int AssocQueryStringW(int flags, int str, string assoc, string extra, StringBuilder o, ref int n);
    [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr d);
    [DllImport("user32.dll", SetLastError = true)] public static extern bool OpenClipboard(IntPtr h);
    [DllImport("user32.dll")] public static extern bool CloseClipboard();
    [DllImport("user32.dll")] public static extern bool EmptyClipboard();
    [DllImport("user32.dll")] public static extern uint EnumClipboardFormats(uint f);
    [DllImport("user32.dll")] public static extern IntPtr GetClipboardData(uint f);
    [DllImport("user32.dll")] public static extern IntPtr SetClipboardData(uint f, IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetClipboardOwner();
    [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClipboardFormatNameW(uint f, StringBuilder sb, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint RegisterClipboardFormatW(string n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateWindowExW(uint ex, string cls, string t, uint st, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr p);
    [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr h);
    [DllImport("kernel32.dll")] public static extern UIntPtr GlobalSize(IntPtr h);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr h);
    [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr h);
    [DllImport("kernel32.dll")] public static extern IntPtr GlobalAlloc(uint f, UIntPtr n);
    [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
    [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);
    public delegate uint PowerCallback(IntPtr ctx, uint type, IntPtr setting);
    [StructLayout(LayoutKind.Sequential)] public struct PowerSub { public PowerCallback cb; public IntPtr ctx; }
    [DllImport("powrprof.dll")] public static extern uint PowerSettingRegisterNotification(ref Guid g, uint flags, ref PowerSub r, out IntPtr h);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplaySettingsW(string dev, int mode, IntPtr dm);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettingsW(IntPtr dm, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
    [DllImport("user32.dll")] public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr h);
    [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(int tid);
    [DllImport("kernel32.dll")] public static extern int GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool GetUserObjectInformationW(IntPtr h, int idx, StringBuilder buf, int len, out int needed);
    [DllImport("user32.dll")] public static extern bool EnumDesktopWindows(IntPtr desk, EnumWindowsProc cb, IntPtr l);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumWindowsProc cb, IntPtr l);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll")] public static extern uint ResumeThread(IntPtr h);
    [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll")] public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
    [DllImport("kernel32.dll")] public static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n);
    [DllImport("kernel32.dll")] public static extern bool SetHandleInformation(IntPtr h, int mask, int flags);
    [DllImport("kernel32.dll")] public static extern uint SetErrorMode(uint m);
    [DllImport("user32.dll")] public static extern bool GetClipCursor(out RECT r);
    [DllImport("user32.dll")] public static extern bool ClipCursor(ref RECT r);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint ms);
    [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObjectW(IntPtr sa, string name);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetInformationJobObject(IntPtr job, int cls, IntPtr info, int len);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool QueryInformationJobObject(IntPtr job, int cls, IntPtr info, int len, IntPtr ret);
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
    [DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr proc, IntPtr job, out bool result);
    [DllImport("kernel32.dll")] public static extern IntPtr CreateIoCompletionPort(IntPtr file, IntPtr port, IntPtr key, int threads);
    [DllImport("kernel32.dll")] public static extern bool GetQueuedCompletionStatus(IntPtr port, out uint bytes, out IntPtr key, out IntPtr ov, uint ms);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr h, int f, StringBuilder sb, ref int size);
    [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);
    [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h);
    [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);

    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int InternalGetWindowText(IntPtr h, StringBuilder sb, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeoutW(IntPtr h, uint m, IntPtr w, StringBuilder l, uint flags, uint ms, out IntPtr res);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
    public static extern IntPtr SendMessageTimeoutS(IntPtr h, uint m, IntPtr w, string l, uint flags, uint ms, out IntPtr res);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    public static extern IntPtr SendMessageTimeoutP(IntPtr h, uint m, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr res);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr h, ref POINT p);
    [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr h, POINT p, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hgt, uint flags);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO gi);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(int a, int b, bool attach);
    [DllImport("user32.dll")] public static extern bool GetKeyboardState(byte[] s);
    [DllImport("user32.dll")] public static extern bool SetKeyboardState(byte[] s);
    [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint c, uint t);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern short VkKeyScanW(char c);
    [DllImport("user32.dll")] public static extern uint GetGuiResources(IntPtr proc, uint flags);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
}

// ---------------------------------------------------------------- Core Audio (documented COM APIs)
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorCom { }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDeviceEnumerator
{
    [PreserveSig] int EnumAudioEndpoints(int flow, int mask, out IMMDeviceCollection devs);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice dev);
}
[Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDeviceCollection { [PreserveSig] int GetCount(out int n); [PreserveSig] int Item(int i, out IMMDevice dev); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IMMDevice
{
    [PreserveSig] int Activate(ref Guid iid, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
    [PreserveSig] int OpenPropertyStore(int access, out IntPtr store);
    [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
}
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IAudioSessionManager2
{
    [PreserveSig] int GetAudioSessionControl(IntPtr g, int f, out IntPtr c);
    [PreserveSig] int GetSimpleAudioVolume(IntPtr g, int f, out IntPtr v);
    [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator e);
    [PreserveSig] int RegisterSessionNotification(IAudioSessionNotification n);
    [PreserveSig] int UnregisterSessionNotification(IAudioSessionNotification n);
}
[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IAudioSessionEnumerator
{
    [PreserveSig] int GetCount(out int n);
    [PreserveSig] int GetSession(int i, [MarshalAs(UnmanagedType.IUnknown)] out object s);
}
[Guid("641DD20B-4D41-49CC-ABA3-174B9477BB08"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IAudioSessionNotification { [PreserveSig] int OnSessionCreated([MarshalAs(UnmanagedType.IUnknown)] object s); }
[Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IAudioSessionControl2
{
    [PreserveSig] int GetState(out int s);
    [PreserveSig] int GetDisplayName(out IntPtr p);
    [PreserveSig] int SetDisplayName(IntPtr v, IntPtr ctx);
    [PreserveSig] int GetIconPath(out IntPtr p);
    [PreserveSig] int SetIconPath(IntPtr v, IntPtr ctx);
    [PreserveSig] int GetGroupingParam(out Guid g);
    [PreserveSig] int SetGroupingParam(ref Guid g, IntPtr ctx);
    [PreserveSig] int RegisterAudioSessionNotification(IntPtr n);
    [PreserveSig] int UnregisterAudioSessionNotification(IntPtr n);
    [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
    [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
    [PreserveSig] int GetProcessId(out uint pid);
    [PreserveSig] int IsSystemSoundsSession();
}
[Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface ISimpleAudioVolume
{
    [PreserveSig] int SetMasterVolume(float v, IntPtr ctx);
    [PreserveSig] int GetMasterVolume(out float v);
    [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, IntPtr ctx);
    [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool m);
}
[Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown), ComImport]
interface IAudioMeterInformation
{
    [PreserveSig] int GetPeakValue(out float p);
    [PreserveSig] int GetMeteringChannelCount(out int n);
    [PreserveSig] int GetChannelsPeakValues(int n, [Out, MarshalAs(UnmanagedType.LPArray, SizeParamIndex = 0)] float[] v);
}

[ComVisible(true)]
class SessionSink : IAudioSessionNotification
{
    readonly AudioGuard guard;
    public SessionSink(AudioGuard g) { guard = g; }
    public int OnSessionCreated(object s) { try { guard.Consider(s, "event"); } catch { } return 0; }
}

// Shooters lock the mouse pointer to their window, and Windows lets even a hidden one do that to the user's
// pointer. Nothing can refuse it, so it is undone within a couple of milliseconds, pointer position included.
class PointerGuard
{
    readonly IntPtr desk; readonly Func<HashSet<uint>> pids; volatile bool stop; Thread thread; public int Undone;
    public PointerGuard(IntPtr d, Func<HashSet<uint>> p) { desk = d; pids = p; }
    static bool Near(Native.RECT a, int[] b, int px) { return Math.Abs(a.Left - b[0]) <= px && Math.Abs(a.Top - b[1]) <= px && Math.Abs(a.Right - b[0] - b[2]) <= px && Math.Abs(a.Bottom - b[1] - b[3]) <= px; }
    static bool Inside(Native.RECT a, int[] b) { return a.Left >= b[0] - 2 && a.Top >= b[1] - 2 && a.Right <= b[0] + b[2] + 2 && a.Bottom <= b[1] + b[3] + 2; }

    bool ByHiddenApp(Native.RECT clip)
    {
        IntPtr fg = Native.GetForegroundWindow(); int[] f = fg == IntPtr.Zero ? new int[4] : Program.RectOf(fg);
        if (!Inside(clip, f)) return true; // the user's own program locks the pointer to itself, never elsewhere
        HashSet<uint> p = pids(); if (p.Count == 0) return false; int[] fc = Program.ClientOf(fg); if (Near(clip, fc, 3)) return false;
        foreach (IntPtr h in Program.Tops(desk, p, true)) if (Near(clip, Program.ClientOf(h), 12) || Near(clip, Program.RectOf(h), 12) || Inside(clip, Program.ClientOf(h))) return true;
        return false;
    }

    public void Start() { thread = new Thread(Loop); thread.IsBackground = true; thread.Priority = ThreadPriority.Highest; thread.Start(); }
    public void Finish() { stop = true; if (thread != null) thread.Join(500); }

    void Loop()
    {
        Native.timeBeginPeriod(1); Native.RECT good; if (!Native.GetClipCursor(out good)) return; Native.POINT pos; Native.GetCursorPos(out pos);
        while (true)
        {
            bool last = stop; Native.RECT now;
            if (Native.GetClipCursor(out now))
            {
                if (now.Left == good.Left && now.Top == good.Top && now.Right == good.Right && now.Bottom == good.Bottom) Native.GetCursorPos(out pos);
                else if (Whole(now) || !ByHiddenApp(now)) good = now;
                else { Native.POINT p; Native.ClipCursor(ref good); if (Native.GetCursorPos(out p) && (p.X != pos.X || p.Y != pos.Y)) Native.SetCursorPos(pos.X, pos.Y); Undone++; }
            }
            if (last) return; Thread.Sleep(1);
        }
    }
    static bool Whole(Native.RECT r) { return r.Left <= Native.GetSystemMetrics(76) && r.Top <= Native.GetSystemMetrics(77) && r.Right >= Native.GetSystemMetrics(76) + Native.GetSystemMetrics(78) && r.Bottom >= Native.GetSystemMetrics(77) + Native.GetSystemMetrics(79); }
}

// Windows itself, not the app, plays the "ding" of error dialogs and beeps, in one session shared by the whole
// PC. It is silenced while any run is active and then put back. A small file records who is using it and how
// it was before, so overlapping runs cooperate and a killed run is repaired by the next one.
class DingGuard
{
    static readonly string file = Path.Combine(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ghost-test"), "system-sounds.txt");
    readonly string me = Tag(Process.GetCurrentProcess()); int ticks;
    public bool Active; public string Error;

    static string Tag(Process p) { return p.Id + ":" + p.StartTime.ToFileTimeUtc(); }
    static bool Alive(string tag) { try { using (Process p = Process.GetProcessById(int.Parse(tag.Split(':')[0]))) return Tag(p) == tag; } catch { return false; } }

    static Dictionary<string, ISimpleAudioVolume> Sessions()
    {
        Dictionary<string, ISimpleAudioVolume> found = new Dictionary<string, ISimpleAudioVolume>();
        IMMDeviceEnumerator en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom(); IMMDeviceCollection devs; if (en.EnumAudioEndpoints(0, 1, out devs) != 0 || devs == null) return found;
        int n; devs.GetCount(out n); Guid iid = typeof(IAudioSessionManager2).GUID;
        for (int i = 0; i < n; i++)
        {
            IMMDevice d; string id; object o; IAudioSessionEnumerator e; int c;
            if (devs.Item(i, out d) != 0 || d.GetId(out id) != 0 || d.Activate(ref iid, 23, IntPtr.Zero, out o) != 0) continue;
            if (((IAudioSessionManager2)o).GetSessionEnumerator(out e) != 0 || e.GetCount(out c) != 0) continue;
            for (int k = 0; k < c; k++) { object s; if (e.GetSession(k, out s) != 0) continue; if (((IAudioSessionControl2)s).IsSystemSoundsSession() == 0) { found[id] = (ISimpleAudioVolume)s; break; } }
        }
        return found;
    }

    // users: the runs now relying on silence. before: endpoint id -> was it muted before the first of them began.
    static void Locked(Action<List<string>, Dictionary<string, bool>> work)
    {
        using (Mutex m = new Mutex(false, "Local\\GhostTestSystemSounds"))
        {
            try { if (!m.WaitOne(5000)) return; } catch (AbandonedMutexException) { }
            try
            {
                List<string> users = new List<string>(); Dictionary<string, bool> before = new Dictionary<string, bool>();
                if (File.Exists(file)) foreach (string line in File.ReadAllLines(file))
                {
                    if (line.StartsWith("user ") && Alive(line.Substring(5))) users.Add(line.Substring(5));
                    if (line.StartsWith("was ")) { string[] p = line.Split(new char[] { ' ' }, 3); before[p[2]] = p[1] == "muted"; }
                }
                if (users.Count == 0) { Restore(before); before.Clear(); }
                work(users, before);
                if (users.Count == 0) { Restore(before); File.Delete(file); return; }
                List<string> outLines = new List<string>(); foreach (string u in users) outLines.Add("user " + u); foreach (KeyValuePair<string, bool> b in before) outLines.Add("was " + (b.Value ? "muted " : "audible ") + b.Key);
                Directory.CreateDirectory(Path.GetDirectoryName(file)); File.WriteAllLines(file, outLines.ToArray());
            }
            finally { m.ReleaseMutex(); }
        }
    }

    static void Restore(Dictionary<string, bool> before)
    {
        if (before.Count == 0) return; foreach (KeyValuePair<string, ISimpleAudioVolume> s in Sessions()) { bool was; if (before.TryGetValue(s.Key, out was) && !was) s.Value.SetMute(false, IntPtr.Zero); }
    }

    void Silence()
    {
        Locked(delegate(List<string> users, Dictionary<string, bool> before)
        {
            if (!users.Contains(me)) users.Add(me);
            foreach (KeyValuePair<string, ISimpleAudioVolume> s in Sessions())
            { bool was; s.Value.GetMute(out was); if (!before.ContainsKey(s.Key)) before[s.Key] = was; if (!was) s.Value.SetMute(true, IntPtr.Zero); Active = true; }
        });
    }

    public void Start() { try { Silence(); } catch (Exception e) { Error = e.Message; } }
    // Again about once a second: headphones may be plugged in halfway through.
    public void Tick() { if (++ticks % 64 != 0) return; try { foreach (ISimpleAudioVolume v in Sessions().Values) { bool m; if (v.GetMute(out m) == 0 && !m) { Silence(); return; } } } catch (Exception e) { Error = e.Message; } }
    public void Finish() { try { Locked(delegate(List<string> users, Dictionary<string, bool> before) { users.Remove(me); }); } catch (Exception e) { Error = e.Message; } }
    public static void Repair() { try { if (File.Exists(file)) Locked(delegate(List<string> users, Dictionary<string, bool> before) { }); } catch { } }
}

// Mutes every audio session of the job the moment it is created, and meters what it would have played.
class AudioGuard
{
    class Tracked { public object Obj; public uint Pid; public bool WasMuted; public string Via; public double Peak, PeakL, PeakR, LoudBeforeMute; public bool EverActive; }
    readonly IntPtr job; readonly object gate = new object();
    readonly Dictionary<string, Tracked> sessions = new Dictionary<string, Tracked>();
    readonly Dictionary<string, IAudioSessionManager2> managers = new Dictionary<string, IAudioSessionManager2>();
    SessionSink sink; Thread thread; volatile bool stop; public volatile bool Ready; public string Error;
    double windowPeak;

    public AudioGuard(IntPtr j) { job = j; }

    public void Start()
    {
        sink = new SessionSink(this);
        thread = new Thread(Loop); thread.IsBackground = true; thread.Priority = ThreadPriority.Highest;
        thread.SetApartmentState(ApartmentState.MTA); thread.Start();
        for (int i = 0; i < 300 && !Ready; i++) Thread.Sleep(5);
    }

    void Attach()
    {
        IMMDeviceEnumerator en = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
        IMMDeviceCollection devs; if (en.EnumAudioEndpoints(0, 1, out devs) != 0 || devs == null) return;
        int n; devs.GetCount(out n);
        Guid iid = typeof(IAudioSessionManager2).GUID;
        for (int i = 0; i < n; i++)
        {
            IMMDevice d; if (devs.Item(i, out d) != 0 || d == null) continue;
            string id; d.GetId(out id);
            if (id == null || managers.ContainsKey(id)) continue;
            object o; if (d.Activate(ref iid, 23, IntPtr.Zero, out o) != 0 || o == null) continue;
            IAudioSessionManager2 m = (IAudioSessionManager2)o;
            m.RegisterSessionNotification(sink);
            managers[id] = m;
            IAudioSessionEnumerator e; int c; // enumerating once is what arms the notifications
            if (m.GetSessionEnumerator(out e) == 0 && e != null) e.GetCount(out c);
        }
    }

    void Loop()
    {
        try
        {
            Attach(); Ready = true;
            Stopwatch sw = Stopwatch.StartNew(); long lastAttach = 0, lastScan = -1000;
            while (!stop)
            {
                long now = sw.ElapsedMilliseconds;
                if (now - lastAttach > 1500) { lastAttach = now; Attach(); }
                if (now - lastScan > 40) { lastScan = now; Scan(); }
                Meter(); Thread.Sleep(8);
            }
        }
        catch (Exception ex) { Error = ex.Message; }
        Ready = true;
    }

    void Scan()
    {
        foreach (IAudioSessionManager2 m in new List<IAudioSessionManager2>(managers.Values))
        {
            IAudioSessionEnumerator e; if (m.GetSessionEnumerator(out e) != 0 || e == null) continue;
            int n; e.GetCount(out n);
            for (int i = 0; i < n; i++) { object s; if (e.GetSession(i, out s) == 0 && s != null) Consider(s, "scan"); }
        }
    }

    bool InJob(uint pid)
    {
        if (pid == 0) return false;
        IntPtr h = Native.OpenProcess(0x1000, false, pid); if (h == IntPtr.Zero) return false;
        try { bool r; return Native.IsProcessInJob(h, job, out r) && r; } finally { Native.CloseHandle(h); }
    }

    public void Consider(object s, string via)
    {
        IAudioSessionControl2 c = s as IAudioSessionControl2; if (c == null) return;
        uint pid; c.GetProcessId(out pid);
        ISimpleAudioVolume v = s as ISimpleAudioVolume; if (v == null) return;
        if (!InJob(pid)) return;
        string id; c.GetSessionInstanceIdentifier(out id); if (id == null) id = pid + "?";
        bool was = false; v.GetMute(out was);
        lock (gate)
        {
            if (sessions.ContainsKey(id)) { if (!was) v.SetMute(true, IntPtr.Zero); return; }
            float early = 0; IAudioMeterInformation mi = s as IAudioMeterInformation; if (mi != null && !was) mi.GetPeakValue(out early);
            v.SetMute(true, IntPtr.Zero);
            Tracked t = new Tracked(); t.Obj = s; t.Pid = pid; t.WasMuted = was; t.Via = via; t.LoudBeforeMute = early;
            sessions[id] = t;
        }
    }

    void Meter()
    {
        lock (gate) foreach (Tracked t in sessions.Values)
        {
            IAudioMeterInformation mi = t.Obj as IAudioMeterInformation; if (mi == null) continue;
            float p; if (mi.GetPeakValue(out p) != 0) continue;
            if (p > t.Peak) t.Peak = p; if (p > windowPeak) windowPeak = p;
            if (p > 0) t.EverActive = true;
            int n; if (mi.GetMeteringChannelCount(out n) == 0 && n >= 2)
            { float[] ch = new float[n]; if (mi.GetChannelsPeakValues(n, ch) == 0) { t.PeakL = Math.Max(t.PeakL, ch[0]); t.PeakR = Math.Max(t.PeakR, ch[1]); } }
        }
    }

    public Dictionary<string, object> Report(bool reset)
    {
        Dictionary<string, object> r = new Dictionary<string, object>(); ArrayList list = new ArrayList(); double peak = 0, l = 0, rr = 0, early = 0; bool allMuted = true;
        lock (gate)
        {
            foreach (Tracked t in sessions.Values)
            {
                bool m = true; ((ISimpleAudioVolume)t.Obj).GetMute(out m); if (!m) allMuted = false;
                Dictionary<string, object> d = new Dictionary<string, object>();
                d["pid"] = t.Pid; d["muted"] = m; d["caughtBy"] = t.Via; d["peak"] = Math.Round(t.Peak, 5); d["peakBeforeMute"] = Math.Round(t.LoudBeforeMute, 5);
                list.Add(d); peak = Math.Max(peak, t.Peak); l = Math.Max(l, t.PeakL); rr = Math.Max(rr, t.PeakR); early = Math.Max(early, t.LoudBeforeMute);
            }
            r["windowPeak"] = Math.Round(windowPeak, 5); if (reset) windowPeak = 0;
        }
        r["sessions"] = list; r["peak"] = Math.Round(peak, 5); r["leftPeak"] = Math.Round(l, 5); r["rightPeak"] = Math.Round(rr, 5);
        r["producedAudio"] = peak > 0.00001; r["allSessionsMuted"] = allMuted; r["peakBeforeMute"] = Math.Round(early, 5);
        r["devices"] = managers.Count; if (Error != null) r["error"] = Error;
        return r;
    }

    // Call after the app has exited: Windows persists mute per program, so put it back as it was.
    public int StopAndRestore()
    {
        stop = true; if (thread != null) thread.Join(500); int n = 0;
        foreach (IAudioSessionManager2 m in managers.Values) try { m.UnregisterSessionNotification(sink); } catch { }
        lock (gate) foreach (Tracked t in sessions.Values)
            if (!t.WasMuted) try { if (((ISimpleAudioVolume)t.Obj).SetMute(false, IntPtr.Zero) == 0) n++; } catch { }
        return n;
    }
}

// Clipboard contents are kept in this process's memory only: never logged, written to disk or reported.
class ClipGuard
{
    class Item { public uint Format; public byte[] Data; }
    const long Limit = 64L * 1024 * 1024; readonly bool allow; List<Item> saved; uint seq; bool first = true, dirty, incomplete; int restored, attempts;
    public ClipGuard(bool allowApp) { allow = allowApp; }

    static bool Open(IntPtr h) { for (int i = 0; i < 25; i++) { if (Native.OpenClipboard(h)) return true; Thread.Sleep(4); } return false; }
    static IntPtr Sink() { return Native.CreateWindowExW(0, "STATIC", "", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }

    public void Tick(Func<uint, bool> isApp)
    {
        uint now = Native.GetClipboardSequenceNumber(); if (!first && now == seq) return;
        uint pid = 0; IntPtr o = Native.GetClipboardOwner(); if (o != IntPtr.Zero) Native.GetWindowThreadProcessId(o, out pid);
        if (!first && isApp != null && pid != 0 && isApp(pid)) { attempts++; dirty = true; if (!allow) Restore(); else seq = now; return; }
        first = false; if (Snapshot()) { seq = now; dirty = false; }
    }

    bool Snapshot()
    {
        if (!Open(IntPtr.Zero)) return false; List<Item> l = new List<Item>(); long total = 0; incomplete = false;
        try
        {
            for (uint f = Native.EnumClipboardFormats(0); f != 0; f = Native.EnumClipboardFormats(f))
            {
                if (f == 2 || f == 3 || f == 9 || f == 14 || (f >= 0x80 && f <= 0x8F) || (f >= 0x200 && f <= 0x3FF)) continue; // GDI handles: images also exist as CF_DIB
                StringBuilder nm = new StringBuilder(128); if (f >= 0xC000 && Native.GetClipboardFormatNameW(f, nm, 128) > 0 && (nm.ToString() == "DataObject" || nm.ToString() == "Ole Private Data")) continue;
                IntPtr h = Native.GetClipboardData(f); if (h == IntPtr.Zero) continue; long n = (long)Native.GlobalSize(h).ToUInt64(); if (n <= 0) continue;
                if (total + n > Limit) { incomplete = true; continue; } IntPtr p = Native.GlobalLock(h); if (p == IntPtr.Zero) continue;
                byte[] b = new byte[n]; Marshal.Copy(p, b, 0, (int)n); Native.GlobalUnlock(h); total += n; Item it = new Item(); it.Format = f; it.Data = b; l.Add(it);
            }
        }
        finally { Native.CloseClipboard(); }
        saved = l; return true;
    }

    void Restore()
    {
        if (saved == null) return; IntPtr w = Sink();
        try
        {
            if (!Open(w)) return; // busy: the next tick tries again
            try
            {
                Native.EmptyClipboard(); foreach (Item it in saved) Set(it.Format, it.Data);
                if (saved.Count > 0) { Set(Native.RegisterClipboardFormatW("ExcludeClipboardContentFromMonitorProcessing"), new byte[4]); Set(Native.RegisterClipboardFormatW("CanIncludeInClipboardHistory"), new byte[4]); }
            }
            finally { Native.CloseClipboard(); }
            restored++; dirty = false; seq = Native.GetClipboardSequenceNumber();
        }
        // The owner window must not outlive this call: other programs would wait on it.
        finally { if (w != IntPtr.Zero) Native.DestroyWindow(w); }
    }

    static void Set(uint f, byte[] b)
    {
        IntPtr h = Native.GlobalAlloc(2, new UIntPtr((uint)Math.Max(1, b.Length))); IntPtr p = Native.GlobalLock(h); Marshal.Copy(b, 0, p, b.Length); Native.GlobalUnlock(h); Native.SetClipboardData(f, h);
    }

    public void Finish(Func<uint, bool> isApp) { Tick(isApp); for (int i = 0; i < 10 && dirty; i++) { Restore(); if (dirty) Thread.Sleep(50); } }
    public Dictionary<string, object> Report() { Dictionary<string, object> d = new Dictionary<string, object>(); d["mode"] = allow ? "allowed-then-restored" : "protected"; d["appChangedIt"] = attempts; d["restored"] = restored; d["intact"] = !dirty && !incomplete; return d; }

    // Self-test helpers; only used inside a private window station.
    public static void Put(string t) { IntPtr w = Sink(); if (Open(w)) { Native.EmptyClipboard(); if (t != null) Set(13, Encoding.Unicode.GetBytes(t + "\0")); Native.CloseClipboard(); } testOwner = w; }
    static IntPtr testOwner;
    public static string Get() { if (!Open(IntPtr.Zero)) return null; try { IntPtr h = Native.GetClipboardData(13); if (h == IntPtr.Zero) return null; string s = Marshal.PtrToStringUni(Native.GlobalLock(h)); Native.GlobalUnlock(h); return s; } finally { Native.CloseClipboard(); } }
}

static class Program
{
    static readonly JavaScriptSerializer Json = MakeJson();
    static IntPtr job = IntPtr.Zero, port = IntPtr.Zero, hProc = IntPtr.Zero, myDesk = IntPtr.Zero, inTerminal = IntPtr.Zero; static bool isTerminal;
    static int rootPid; static AudioGuard audio; static readonly object outLock = new object();
    static readonly ArrayList blockedLaunches = new ArrayList(), childLog = new ArrayList();
    static readonly Dictionary<string, Dictionary<string, object>> dialogs = new Dictionary<string, Dictionary<string, object>>();
    static volatile bool watch = true; static bool blockBrowsers; static string rootImage = "";
    static readonly Dictionary<string, AutomationElement> refs = new Dictionary<string, AutomationElement>(); static int refSeq;
    static readonly Stopwatch clock = Stopwatch.StartNew(); static double maxHungMs; static double hungSince = -1;

    static JavaScriptSerializer MakeJson() { JavaScriptSerializer j = new JavaScriptSerializer(); j.MaxJsonLength = 200000000; j.RecursionLimit = 400; return j; }

    [MTAThread]
    static int Main(string[] args)
    {
        try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        try
        {
            if (args.Length > 0 && args[0] == "launch") return Outer();
            if (args.Length > 0 && args[0] == "clip-selftest") return ClipSelfTest();
            if (args.Length > 0 && args[0] == "agent") return Agent(args[1], args[2]);
        }
        catch (Exception ex) { Console.Error.WriteLine("GhostHost: " + ex); return 3; }
        Console.Error.WriteLine("usage: GhostHost launch"); return 2;
    }

    // Stays on the user's desktop as a guardian while the agent and the app live on the private one.
    // (A private window station would also isolate the clipboard, but windows there never render.)
    static int Outer()
    {
        string name = "GhostTest_" + Guid.NewGuid().ToString("N").Substring(0, 12), jobName = "Local\\" + name, station = "WinSta0";
        IntPtr userDesk = Native.OpenDesktopW("Default", 0, false, 0x0041);
        IntPtr desk = Native.CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
        if (desk == IntPtr.Zero) { Console.Error.WriteLine("CreateDesktop failed: " + Marshal.GetLastWin32Error()); return 4; }
        string clipMode = Environment.GetEnvironmentVariable("GHOST_TEST_CLIPBOARD"); ClipGuard clip = clipMode == "off" ? null : new ClipGuard(clipMode == "allow");
        if (clip != null) clip.Tick(null);
        DingGuard ding = new DingGuard(); ding.Start();
        Native.STARTUPINFO si = new Native.STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.lpDesktop = station + "\\" + name;
        si.dwFlags = 0x100; si.hStdInput = Native.GetStdHandle(-10); si.hStdOutput = Native.GetStdHandle(-11); si.hStdError = Native.GetStdHandle(-12);
        foreach (IntPtr h in new IntPtr[] { si.hStdInput, si.hStdOutput, si.hStdError }) Native.SetHandleInformation(h, 1, 1);
        Native.PROCESS_INFORMATION pi; string self = Process.GetCurrentProcess().MainModule.FileName;
        if (!Native.CreateProcessW(self, new StringBuilder("\"" + self + "\" agent " + station + " " + jobName), IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero, null, ref si, out pi))
        { Console.Error.WriteLine("agent start failed: " + Marshal.GetLastWin32Error()); ding.Finish(); return 5; }
        // This process stays on the user's desktop with one duty: prove nothing from the app ever shows up there.
        PointerGuard pointer = new PointerGuard(desk, delegate() { return new HashSet<uint>(job == IntPtr.Zero ? new List<uint>() : JobPids()); }); if (clipMode != "off") pointer.Start();
        HashSet<string> seen = new HashSet<string>(); int tick = 0, modeResets = 0; string mode = DisplayMode();
        while (Native.WaitForSingleObject(pi.hProcess, 15) == 0x102)
        {
            if (job == IntPtr.Zero) job = Native.OpenJobObjectW(4, false, jobName);
            if (clip != null) clip.Tick(OwnedByJob);
            ding.Tick();
            if (++tick % 8 != 0 || job == IntPtr.Zero || userDesk == IntPtr.Zero) continue;
            // Resetting returns to the user's saved mode, so a change the user made themselves is unaffected.
            if (tick % 16 == 0 && mode != "" && DisplayMode() != mode) { Native.ChangeDisplaySettingsW(IntPtr.Zero, 0); modeResets++; mode = DisplayMode(); }
            foreach (IntPtr h in Tops(userDesk, new HashSet<uint>(JobPids()), true)) seen.Add(ClassOf(h) + ": " + TextOf(h));
        }
        if (clip != null) clip.Finish(OwnedByJob);
        ding.Finish(); pointer.Finish();
        uint code; Native.GetExitCodeProcess(pi.hProcess, out code); Native.CloseDesktop(desk);
        Dictionary<string, object> last = new Dictionary<string, object>(); last["leakedWindows"] = new List<string>(seen); last["displayModeResets"] = modeResets; last["systemSoundsSilenced"] = ding.Active; last["pointerLocksUndone"] = pointer.Undone; if (ding.Error != null) last["systemSoundsError"] = ding.Error; last["leakCheck"] = userDesk != IntPtr.Zero; if (clip != null) last["clipboard"] = clip.Report();
        StreamWriter wr = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)); wr.WriteLine(Json.Serialize(last)); wr.Flush();
        return (int)code;
    }

    // "width x height @ Hz" of the primary display, so a tested game cannot leave it in another mode.
    static string DisplayMode()
    {
        IntPtr m = Marshal.AllocHGlobal(256); try { for (int i = 0; i < 256; i++) Marshal.WriteByte(m, i, 0); Marshal.WriteInt16(m, 68, 220); if (!Native.EnumDisplaySettingsW(null, -1, m)) return ""; return Marshal.ReadInt32(m, 172) + "x" + Marshal.ReadInt32(m, 176) + "@" + Marshal.ReadInt32(m, 184); }
        finally { Marshal.FreeHGlobal(m); }
    }

    static readonly HashSet<uint> everInJob = new HashSet<uint>();
    static bool OwnedByJob(uint pid) { foreach (uint p in JobPids()) everInJob.Add(p); return everInJob.Contains(pid); }

    // Exercises ClipGuard inside a private window station, which has its own clipboard. Never touches the user's.
    static int ClipSelfTest()
    {
        IntPtr sta = Native.CreateWindowStationW(null, 0, 0x37F | 0xF0000, IntPtr.Zero);
        if (sta == IntPtr.Zero || !Native.SetProcessWindowStation(sta) || !DesktopName(Native.GetProcessWindowStation()).StartsWith("Service-")) { Console.WriteLine("SKIP no private station"); return 7; }
        IntPtr d = Native.CreateDesktopW("GhostClip" + Process.GetCurrentProcess().Id, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero); bool ok = true;
        Thread t = new Thread(delegate()
        {
            Native.SetThreadDesktop(d); bool isApp = false; Func<uint, bool> owner = delegate(uint pid) { return isApp; };
            Action<bool, string> check = delegate(bool c, string m) { Console.WriteLine((c ? "ok " : "FAIL ") + m); ok &= c; };
            ClipGuard.Put("first"); ClipGuard g = new ClipGuard(false); g.Tick(owner); isApp = true; ClipGuard.Put(null); g.Tick(owner); check(ClipGuard.Get() == "first", "restored after the app cleared it");
            ClipGuard.Put("from app"); g.Tick(owner); check(ClipGuard.Get() == "first", "restored after the app overwrote it");
            isApp = false; ClipGuard.Put("user copied \u00e9\u4e2d"); g.Tick(owner); check(ClipGuard.Get() == "user copied \u00e9\u4e2d", "a copy by the user is left alone"); isApp = true; ClipGuard.Put(null); g.Tick(owner); check(ClipGuard.Get() == "user copied \u00e9\u4e2d", "the newest user copy is what comes back");
            ClipGuard a = new ClipGuard(true); isApp = false; a.Tick(owner); isApp = true; ClipGuard.Put("app copy"); a.Tick(owner); check(ClipGuard.Get() == "app copy", "allow mode lets the app copy"); a.Finish(owner); check(ClipGuard.Get() == "user copied \u00e9\u4e2d", "allow mode restores at the end");
        });
        t.Start(); t.Join(); return ok ? 0 : 1;
    }

    static string DesktopName(IntPtr d) { StringBuilder sb = new StringBuilder(256); int n; Native.GetUserObjectInformationW(d, 2, sb, 512, out n); return sb.ToString(); }

    static string stationName, jobObjectName;
    static int Agent(string station, string jobName)
    {
        stationName = station; jobObjectName = jobName; myDesk = Native.GetThreadDesktop(Native.GetCurrentThreadId());
        string dn = DesktopName(myDesk);
        // Never run the agent on the user's own desktop, whatever goes wrong upstream.
        if (!dn.StartsWith("GhostTest_")) { Console.Error.WriteLine("refusing to run on desktop '" + dn + "'"); return 6; }
        Native.SetErrorMode(0x8003); // children inherit: no crash or missing-file popups
        Stream si = Console.OpenStandardInput(), so = Console.OpenStandardOutput();
        StreamReader rd = new StreamReader(si, new UTF8Encoding(false)); StreamWriter wr = new StreamWriter(so, new UTF8Encoding(false)); wr.AutoFlush = true;
        // Keeps the PC from going to sleep in the middle of a run. The monitor is left to the user.
        Native.SetThreadExecutionState(0x80000001); WatchDisplay();
        Dictionary<string, object> hello = new Dictionary<string, object>(); hello["ready"] = true; hello["displayOff"] = displayOff; hello["desktop"] = dn; hello["station"] = station; wr.WriteLine(Json.Serialize(hello));
        string line; bool quit = false; Stopwatch took = new Stopwatch();
        while (!quit && (line = rd.ReadLine()) != null)
        {
            if (line.Trim().Length == 0) continue;
            Dictionary<string, object> req = null, res; took.Restart();
            try
            {
                req = Json.Deserialize<Dictionary<string, object>>(line); string cmd = S(req, "cmd", "");
                if (cmd == "quit") { res = Shutdown(); quit = true; } else res = Handle(cmd, req);
                if (!res.ContainsKey("ok")) res["ok"] = true;
            }
            catch (Exception ex) { res = Err(ex.Message + (ex is NullReferenceException ? " " + ex.StackTrace : "")); }
            if (req != null && req.ContainsKey("id")) res["id"] = req["id"];
            res["tookMs"] = took.ElapsedMilliseconds; wr.WriteLine(Json.Serialize(res));
        }
        if (!quit) { Shutdown(); Thread.Sleep(300); DingGuard.Repair(); } // parent vanished
        return 0;
    }

    static Dictionary<string, object> Err(string m) { Dictionary<string, object> r = new Dictionary<string, object>(); r["ok"] = false; r["error"] = m; return r; }
    static string S(IDictionary<string, object> d, string k, string def) { object o; return d.TryGetValue(k, out o) && o != null ? Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture) : def; }
    static int I(IDictionary<string, object> d, string k, int def) { object o; return d.TryGetValue(k, out o) && o != null ? (int)Math.Round(Convert.ToDouble(o, System.Globalization.CultureInfo.InvariantCulture)) : def; }
    static bool B(IDictionary<string, object> d, string k, bool def) { object o; return d.TryGetValue(k, out o) && o != null ? Convert.ToBoolean(o) : def; }

    static Dictionary<string, object> Handle(string cmd, Dictionary<string, object> q)
    {
        switch (cmd)
        {
            case "launch": return Launch(q);
            case "state": return State();
            case "poll": return Poll();
            case "windows": { Dictionary<string, object> r = new Dictionary<string, object>(); r["windows"] = ListWindows(); return r; }
            case "screenshot": return Screenshot(q);
            case "tree": return Tree(q);
            case "look": return Look(q);
            case "find": return FindCmd(q);
            case "click": return Click(q);
            case "fill": return Fill(q);
            case "text": return TypeText(q);
            case "key": return Key(q);
            case "mouse": return Mouse(q);
            case "window": return WindowOp(q);
            case "audio": return audio == null ? Err("audio guard is off") : audio.Report(B(q, "reset", false));
            default: return Err("unknown command: " + cmd);
        }
    }

    // ------------------------------------------------------------------ process launch and lifetime
    static IntPtr OpenLog(string path)
    {
        Native.SECURITY_ATTRIBUTES sa = new Native.SECURITY_ATTRIBUTES(); sa.nLength = Marshal.SizeOf(sa); sa.bInheritHandle = 1;
        return Native.CreateFileW(path, 0x40000000, 7, ref sa, 2, 0x80, IntPtr.Zero);
    }

    static void SetJob(int cls, object info)
    {
        int n = Marshal.SizeOf(info); IntPtr p = Marshal.AllocHGlobal(n);
        try { Marshal.StructureToPtr(info, p, false); if (!Native.SetInformationJobObject(job, cls, p, n)) throw new Exception("SetInformationJobObject(" + cls + ") failed: " + Marshal.GetLastWin32Error()); }
        finally { Marshal.FreeHGlobal(p); }
    }

    /// True for a copy that another ghost-test run started on its own private desktop: the user does not have that one open.
    static bool InGhostTest(IntPtr h)
    {
        IntPtr b = Marshal.AllocHGlobal(48);
        try
        {
            int ret; if (Native.NtQueryInformationProcess(h, 0, b, 48, out ret) != 0) return false;
            int parent = Marshal.ReadIntPtr(b, 40).ToInt32();
            for (int depth = 0; depth < 12 && parent > 4; depth++)
            {
                IntPtr ph = Native.OpenProcess(0x1000, false, (uint)parent); if (ph == IntPtr.Zero) return false;
                try { if (string.Equals(Path.GetFileName(ImageName(ph)), "GhostHost.exe", StringComparison.OrdinalIgnoreCase)) return true; if (Native.NtQueryInformationProcess(ph, 0, b, 48, out ret) != 0) return false; parent = Marshal.ReadIntPtr(b, 40).ToInt32(); }
                finally { Native.CloseHandle(ph); }
            }
            return false;
        }
        catch { return false; }
        finally { Marshal.FreeHGlobal(b); }
    }

    static Dictionary<string, object> Launch(Dictionary<string, object> q)
    {
        if (hProc != IntPtr.Zero) return Err("already launched");
        // A single-instance app would hand over to the copy the user already has open, and pop that one up.
        string mineAlready = S(q, "refuseIfRunning", null);
        if (mineAlready != null) foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(mineAlready)))
        {
            IntPtr ph = Native.OpenProcess(0x1000, false, (uint)p.Id); if (ph == IntPtr.Zero) continue; string img = ImageName(ph); bool test = InGhostTest(ph); Native.CloseHandle(ph);
            if (!test && string.Equals(img, Path.GetFullPath(mineAlready), StringComparison.OrdinalIgnoreCase)) { Dictionary<string, object> r = Err("This app is already open on the user's screen (PID " + p.Id + "). Starting it again could bring that window forward, so ghost-test did not. Close it first, or pass --allow-running if the app supports several copies."); r["alreadyRunning"] = true; return r; }
        }
        job = Native.CreateJobObjectW(IntPtr.Zero, jobObjectName);
        Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION lim = new Native.JOBOBJECT_EXTENDED_LIMIT_INFORMATION(); lim.Basic.LimitFlags = 0x2000 | 0x400; // kill on close, die on unhandled
        SetJob(9, lim);
        // The clipboard, display mode, system settings and shutdown are shared with the user's desktop: wall them off.
        int ui = I(q, "uiLimits", 0); if (ui != 0) SetJob(4, ui);
        port = Native.CreateIoCompletionPort(new IntPtr(-1), IntPtr.Zero, IntPtr.Zero, 1);
        Native.JOBOBJECT_ASSOCIATE_COMPLETION_PORT acp = new Native.JOBOBJECT_ASSOCIATE_COMPLETION_PORT(); acp.CompletionKey = new IntPtr(1); acp.CompletionPort = port; SetJob(7, acp);
        blockBrowsers = B(q, "blockBrowsers", false); IsBrowserImage("");
        if (B(q, "mute", true)) { audio = new AudioGuard(job); audio.Start(); }

        Native.STARTUPINFO si = new Native.STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.lpDesktop = stationName + "\\" + DesktopName(myDesk);
        Native.SECURITY_ATTRIBUTES sa = new Native.SECURITY_ATTRIBUTES(); sa.nLength = Marshal.SizeOf(sa); sa.bInheritHandle = 1;
        si.dwFlags = 0x100; si.hStdInput = Native.CreateFileW(S(q, "stdin", "NUL"), 0x80000000, 7, ref sa, 3, 0, IntPtr.Zero);
        bool terminal = isTerminal = B(q, "terminal", false); // a console window brings its own input and output
        si.hStdOutput = OpenLog(S(q, "stdout", "NUL")); si.hStdError = OpenLog(S(q, "stderr", "NUL"));

        StringBuilder env = new StringBuilder(); object eo; List<string> keys = new List<string>();
        IntPtr envPtr = IntPtr.Zero;
        if (q.TryGetValue("env", out eo) && eo is Dictionary<string, object>)
        {
            Dictionary<string, object> ed = (Dictionary<string, object>)eo; keys.AddRange(ed.Keys); keys.Sort(StringComparer.OrdinalIgnoreCase);
            foreach (string k in keys) env.Append(k).Append('=').Append(Convert.ToString(ed[k])).Append('\0');
            env.Append('\0'); envPtr = Marshal.StringToHGlobalUni(env.ToString());
        }
        Native.PROCESS_INFORMATION pi; string cwd = S(q, "cwd", null); IntPtr[] std = { si.hStdInput, si.hStdOutput, si.hStdError };
        if (terminal) { si.dwFlags = 0; si.hStdInput = si.hStdOutput = si.hStdError = IntPtr.Zero; }
        bool ok = Native.CreateProcessW(null, new StringBuilder(S(q, "commandLine", "")), IntPtr.Zero, IntPtr.Zero, !terminal, 0x4u | 0x400u | (terminal ? 0u : 0x08000000u), envPtr, cwd, ref si, out pi);
        int err = Marshal.GetLastWin32Error();
        foreach (IntPtr f in std) Native.CloseHandle(f);
        if (!ok) { Dictionary<string, object> r = Err("Could not start: " + new System.ComponentModel.Win32Exception(err).Message + " (" + err + ")"); r["code"] = err; return r; }
        if (!Native.AssignProcessToJobObject(job, pi.hProcess))
        { err = Marshal.GetLastWin32Error(); Native.TerminateProcess(pi.hProcess, 1); return Err("Could not contain the process: " + err); }
        rootPid = pi.dwProcessId; hProc = pi.hProcess; rootImage = ImageName(hProc);
        Thread jt = new Thread(JobLoop); jt.IsBackground = true; jt.Priority = ThreadPriority.Highest; jt.Start();
        Thread wt = new Thread(WatchLoop); wt.IsBackground = true; wt.Start();
        Native.ResumeThread(pi.hThread); Native.CloseHandle(pi.hThread);
        Dictionary<string, object> res = new Dictionary<string, object>(); res["pid"] = rootPid; res["image"] = rootImage; return res;
    }

    static string ImageName(IntPtr h) { StringBuilder sb = new StringBuilder(1024); int n = 1024; return Native.QueryFullProcessImageNameW(h, 0, sb, ref n) ? sb.ToString() : ""; }

    static string CommandLineOf(IntPtr h)
    {
        int len = 65536, ret; IntPtr b = Marshal.AllocHGlobal(len);
        try
        {
            if (Native.NtQueryInformationProcess(h, 60, b, len, out ret) != 0) return "";
            Native.UNICODE_STRING us = (Native.UNICODE_STRING)Marshal.PtrToStructure(b, typeof(Native.UNICODE_STRING));
            return us.Buffer == IntPtr.Zero ? "" : Marshal.PtrToStringUni(us.Buffer, us.Length / 2);
        }
        finally { Marshal.FreeHGlobal(b); }
    }

    // An app that opens a web link would make the user's own browser pop up. Catch that at process creation.
    static string userBrowser;
    static bool IsBrowserImage(string img)
    {
        string f = Path.GetFileName(img).ToLowerInvariant();
        if (userBrowser == null)
        {
            StringBuilder sb = new StringBuilder(1024); int n = 1024; // the user's actual default browser, whatever it is
            userBrowser = Native.AssocQueryStringW(0x1000, 2, "https", "open", sb, ref n) == 0 ? Path.GetFileName(sb.ToString()).ToLowerInvariant() : "";
        }
        if (f.Length > 0 && f == userBrowser) return true;
        return Array.IndexOf(new string[] { "zen.exe", "librewolf.exe", "waterfox.exe", "chromium.exe", "thorium.exe", "floorp.exe", "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe", "iexplore.exe", "arc.exe" }, f) >= 0;
    }

    static void JobLoop()
    {
        while (watch)
        {
            uint msg; IntPtr key, ov; if (!Native.GetQueuedCompletionStatus(port, out msg, out key, out ov, 500)) continue;
            if (msg != 6) continue; // new process
            uint pid = (uint)ov.ToInt64(); if (pid == rootPid) continue;
            // In a terminal the first program after the terminal itself is the one being tested; its exit code is the one that counts.
            if (isTerminal && inTerminal == IntPtr.Zero && pid != rootPid) inTerminal = Native.OpenProcess(0x1000 | 0x100000, false, pid);
            IntPtr h = Native.OpenProcess(0x1000 | 0x0800 | 0x1, false, pid); if (h == IntPtr.Zero) continue;
            try
            {
                string img = ImageName(h);
                if (blockBrowsers && IsBrowserImage(img) && !IsBrowserImage(rootImage))
                {
                    Native.NtSuspendProcess(h); string cl = CommandLineOf(h);
                    if (cl.Contains("--headless") || cl.Contains("--remote-debugging") || cl.Contains("--type=")) Native.NtResumeProcess(h);
                    else { FreezeThenKill(pid); lock (blockedLaunches) { Dictionary<string, object> d = new Dictionary<string, object>(); d["image"] = img; d["commandLine"] = cl; blockedLaunches.Add(d); } continue; }
                }
                lock (childLog) if (childLog.Count < 100) childLog.Add(Path.GetFileName(img));
            }
            finally { Native.CloseHandle(h); }
        }
    }

    // Killing it at once would make the app's "open link" call report an error it would not see in real life.
    // Frozen, the browser cannot do anything, and the call succeeds.
    static void FreezeThenKill(uint pid)
    {
        ThreadPool.QueueUserWorkItem(delegate(object o) { IntPtr h = Native.OpenProcess(1, false, pid); Thread.Sleep(3000); if (h != IntPtr.Zero) { Native.TerminateProcess(h, 0); Native.CloseHandle(h); } });
    }

    static List<uint> JobPids()
    {
        List<uint> r = new List<uint>(); if (job == IntPtr.Zero) return r;
        int n = 8 + IntPtr.Size * 1024; IntPtr b = Marshal.AllocHGlobal(n);
        try
        {
            if (!Native.QueryInformationJobObject(job, 3, b, n, IntPtr.Zero)) return r;
            int c = Marshal.ReadInt32(b, 4); for (int i = 0; i < c; i++) r.Add((uint)Marshal.ReadIntPtr(b, 8 + i * IntPtr.Size).ToInt64());
        }
        finally { Marshal.FreeHGlobal(b); }
        return r;
    }

    // Windows ticks its refresh signal only about twice a second while the monitor is asleep, which slows
    // every v-synced program to a crawl. Callers need to know that; waking the monitor is not an option.
    static volatile bool displayOff; static Native.PowerSub powerSub; static IntPtr powerReg;
    static void WatchDisplay()
    {
        try
        {
            Guid g = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47"); powerSub = new Native.PowerSub();
            powerSub.cb = delegate(IntPtr c, uint t, IntPtr p) { displayOff = Marshal.ReadInt32(p, 20) == 0; return 0; };
            if (Native.PowerSettingRegisterNotification(ref g, 2, ref powerSub, out powerReg) == 0) for (int i = 0; i < 10 && !displayOff; i++) Thread.Sleep(10);
        }
        catch { }
    }

    // IsHungAppWindow alone also flags programs that merely draw slowly, so the window has to ignore a direct message too.
    static readonly HashSet<long> hungNow = new HashSet<long>();
    static bool Hung(IntPtr h)
    {
        IntPtr res; bool hung = Native.IsHungAppWindow(h) && Native.SendMessageTimeoutP(h, 0, IntPtr.Zero, IntPtr.Zero, 0, 2500, out res) == IntPtr.Zero;
        lock (hungNow) { if (hung) hungNow.Add(h.ToInt64()); else hungNow.Remove(h.ToInt64()); } return hung;
    }

    static void WatchLoop()
    {
        while (watch)
        {
            try
            {
                HashSet<uint> pids = new HashSet<uint>(JobPids()); bool hung = false;
                foreach (IntPtr h in Tops(myDesk, pids, true))
                {
                    if (Hung(h)) hung = true;
                    if (ClassOf(h) != "#32770") continue;
                    string k = h.ToInt64().ToString(); lock (dialogs) if (dialogs.ContainsKey(k)) continue;
                    Dictionary<string, object> d = new Dictionary<string, object>(); d["title"] = TextOf(h); d["atMs"] = clock.ElapsedMilliseconds; List<string> parts = new List<string>();
                    Native.EnumChildWindows(h, delegate(IntPtr c, IntPtr l) { string t = MessageText(c); if (t.Length > 0) parts.Add(t); return true; }, IntPtr.Zero);
                    d["text"] = string.Join(" | ", parts.ToArray()); lock (dialogs) dialogs[k] = d;
                }
                double now = clock.Elapsed.TotalMilliseconds;
                if (hung) { if (hungSince < 0) hungSince = now; maxHungMs = Math.Max(maxHungMs, now - hungSince + 5000); } else hungSince = -1;
            }
            catch { }
            Thread.Sleep(120);
        }
    }

    internal static int[] ClientOf(IntPtr h) { Native.RECT c; Native.POINT p; p.X = 0; p.Y = 0; Native.GetClientRect(h, out c); Native.ClientToScreen(h, ref p); return new int[] { p.X, p.Y, c.Right, c.Bottom }; }

    static Dictionary<string, object> Poll()
    {
        Dictionary<string, object> r = new Dictionary<string, object>(); uint code = 0; bool exited = hProc != IntPtr.Zero && Native.WaitForSingleObject(hProc, 0) == 0; if (exited) Native.GetExitCodeProcess(inTerminal != IntPtr.Zero && Native.WaitForSingleObject(inTerminal, 0) == 0 ? inTerminal : hProc, out code);
        r["exited"] = exited; r["exitCode"] = exited ? (object)(long)code : null; return r;
    }

    static Dictionary<string, object> State()
    {
        Dictionary<string, object> r = new Dictionary<string, object>(); List<uint> pids = JobPids(); uint code = 0;
        bool exited = hProc != IntPtr.Zero && Native.WaitForSingleObject(hProc, 0) == 0; if (exited) Native.GetExitCodeProcess(inTerminal != IntPtr.Zero && Native.WaitForSingleObject(inTerminal, 0) == 0 ? inTerminal : hProc, out code);
        r["exited"] = exited; r["exitCode"] = exited ? (object)(long)code : null; r["processCount"] = pids.Count;
        long ws = 0, cpu = 0; int handles = 0, threads = 0; long gdi = 0, user = 0; bool hung = false;
        foreach (uint pid in pids)
        {
            try
            {
                Process p = Process.GetProcessById((int)pid); ws += p.PrivateMemorySize64; handles += p.HandleCount; threads += p.Threads.Count; cpu += (long)p.TotalProcessorTime.TotalMilliseconds;
                IntPtr h = Native.OpenProcess(0x400, false, pid); if (h != IntPtr.Zero) { gdi += Native.GetGuiResources(h, 0); user += Native.GetGuiResources(h, 1); Native.CloseHandle(h); }
            }
            catch { }
        }
        ArrayList wins = ListWindows(); foreach (Dictionary<string, object> w in wins) if ((bool)w["visible"] && (bool)w["notResponding"]) hung = true;
        r["privateBytes"] = ws; r["cpuMs"] = cpu; r["handles"] = handles; r["threads"] = threads; r["gdiObjects"] = gdi; r["userObjects"] = user; r["notResponding"] = hung; r["maxNotRespondingMs"] = Math.Round(maxHungMs); r["displayOff"] = displayOff;
        r["windows"] = wins; lock (dialogs) r["dialogs"] = new ArrayList(dialogs.Values);
        lock (blockedLaunches) r["blockedLaunches"] = new ArrayList(blockedLaunches); lock (childLog) r["childProcesses"] = new ArrayList(childLog);
        if (audio != null) r["audio"] = audio.Report(false);
        return r;
    }

    static Dictionary<string, object> Shutdown()
    {
        Dictionary<string, object> r = hProc != IntPtr.Zero ? State() : new Dictionary<string, object>(); watch = false;
        if (job != IntPtr.Zero)
        {
            Native.TerminateJobObject(job, 1); for (int i = 0; i < 100 && JobPids().Count > 0; i++) Thread.Sleep(20);
            r["remainingProcesses"] = JobPids().Count;
        }
        if (audio != null) r["muteStatesRestored"] = audio.StopAndRestore();
        return r;
    }

    // ---------------------------------------------------------------------------------- windows
    internal static List<IntPtr> Tops(IntPtr desk, HashSet<uint> pids, bool visibleOnly)
    {
        List<IntPtr> r = new List<IntPtr>();
        Native.EnumDesktopWindows(desk, delegate(IntPtr h, IntPtr l) { uint p; Native.GetWindowThreadProcessId(h, out p); if (pids.Contains(p) && (!visibleOnly || Native.IsWindowVisible(h))) r.Add(h); return true; }, IntPtr.Zero);
        return r;
    }
    static string ClassOf(IntPtr h) { StringBuilder sb = new StringBuilder(256); Native.GetClassNameW(h, sb, 256); return sb.ToString(); }
    static string TextOf(IntPtr h) { StringBuilder sb = new StringBuilder(512); Native.InternalGetWindowText(h, sb, 512); return sb.ToString(); }
    static string MessageText(IntPtr h) { StringBuilder sb = new StringBuilder(4096); IntPtr res; Native.SendMessageTimeoutW(h, 0x0D, new IntPtr(4096), sb, 2, 400, out res); return sb.ToString().Trim(); }
    internal static int[] RectOf(IntPtr h) { Native.RECT r; Native.GetWindowRect(h, out r); return new int[] { r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top }; }

    static ArrayList ListWindows()
    {
        ArrayList a = new ArrayList(); HashSet<uint> pids = new HashSet<uint>(JobPids());
        foreach (IntPtr h in Tops(myDesk, pids, false))
        {
            bool vis = Native.IsWindowVisible(h); int[] rc = RectOf(h); if (!vis && (rc[2] <= 1 || TextOf(h).Length == 0)) continue;
            uint pid; Native.GetWindowThreadProcessId(h, out pid); Dictionary<string, object> d = new Dictionary<string, object>();
            d["hwnd"] = h.ToInt64(); d["pid"] = pid; d["title"] = TextOf(h); d["class"] = ClassOf(h); d["rect"] = rc; d["visible"] = vis; d["minimized"] = Native.IsIconic(h);
            d["enabled"] = Native.IsWindowEnabled(h); d["owner"] = Native.GetWindow(h, 4).ToInt64(); lock (hungNow) d["notResponding"] = hungNow.Contains(h.ToInt64()); a.Add(d);
        }
        return a;
    }

    // Largest visible window, or the one whose title contains q.window. Dialogs sit on top, so z-order breaks ties.
    static IntPtr PickWindow(Dictionary<string, object> q)
    {
        long hw = 0; object o; if (q.TryGetValue("hwnd", out o) && o != null) hw = Convert.ToInt64(o);
        HashSet<uint> pids = new HashSet<uint>(JobPids()); string title = S(q, "window", null); IntPtr best = IntPtr.Zero; long area = -1;
        foreach (IntPtr h in Tops(myDesk, pids, true))
        {
            if (hw != 0) { if (h.ToInt64() == hw) return h; continue; }
            if (title != null) { if (TextOf(h).IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) return h; continue; }
            int[] r = RectOf(h); long ar = (long)r[2] * r[3]; if (Native.IsWindowEnabled(h)) ar += 1L << 40; if (r[2] > 1 && r[3] > 1 && ar > area) { area = ar; best = h; }
        }
        if (best == IntPtr.Zero) throw new Exception(hw != 0 ? "window handle not found" : title != null ? "no visible window titled '" + title + "'" : "the app has no visible window");
        return best;
    }

    static Dictionary<string, object> WindowOp(Dictionary<string, object> q)
    {
        IntPtr h = PickWindow(q); string op = S(q, "op", ""); Dictionary<string, object> r = new Dictionary<string, object>();
        if (op == "close") Native.PostMessageW(h, 0x10, IntPtr.Zero, IntPtr.Zero);
        else if (op == "minimize") Native.ShowWindowAsync(h, 6);
        else if (op == "maximize") Native.ShowWindowAsync(h, 3);
        else if (op == "restore") Native.ShowWindowAsync(h, 9);
        // Foreground here means "on the private desktop": many games pause until they have it.
        else if (op == "activate") { uint pid; int tid = (int)Native.GetWindowThreadProcessId(h, out pid), me = Native.GetCurrentThreadId(); Native.AttachThreadInput(me, tid, true); Native.SetForegroundWindow(h); Native.AttachThreadInput(me, tid, false); }
        else if (op == "resize") Native.SetWindowPos(h, IntPtr.Zero, 0, 0, I(q, "width", 1280), I(q, "height", 720), 0x4016);
        else if (op == "move") Native.SetWindowPos(h, IntPtr.Zero, I(q, "x", 0), I(q, "y", 0), 0, 0, 0x4015);
        else return Err("unknown window op: " + op);
        Thread.Sleep(150); r["rect"] = Native.IsWindow(h) ? RectOf(h) : null; return r;
    }

    // ------------------------------------------------------------------------------- screenshots
    static Bitmap Grab(IntPtr h, out string how)
    {
        int[] r = OwnRect(h); int w = Math.Max(1, r[2]), hh = Math.Max(1, r[3]); Bitmap bmp = null; how = "none";
        foreach (uint flag in new uint[] { 2, 0 })
        {
            Bitmap b = new Bitmap(w, hh, PixelFormat.Format32bppRgb); bool ok;
            using (Graphics g = Graphics.FromImage(b)) { IntPtr dc = g.GetHdc(); ok = Native.PrintWindow(h, dc, flag); g.ReleaseHdc(dc); }
            string name = flag == 2 ? "full-content" : "wm-print";
            if (ok && ClientColors(h, b) > 1) { if (bmp != null) bmp.Dispose(); how = name; return b; }
            if (bmp == null) { bmp = b; if (ok) how = name; } else b.Dispose();
        }
        return bmp;
    }

    // The title bar is always drawn, so blankness is judged on the client area alone.
    static int ClientColors(IntPtr h, Bitmap b)
    {
        IntPtr old = Native.SetThreadDpiAwarenessContext(Native.GetWindowDpiAwarenessContext(h));
        try
        {
            Native.RECT c; Native.GetClientRect(h, out c); Native.POINT p; p.X = 0; p.Y = 0; Native.ClientToScreen(h, ref p); int[] w = RectOf(h);
            Rectangle r = Rectangle.Intersect(new Rectangle(p.X - w[0] + 2, p.Y - w[1] + 2, c.Right - 6, c.Bottom - 6), new Rectangle(0, 0, b.Width, b.Height));
            if (r.Width < 4 || r.Height < 4) return Colors(b); using (Bitmap part = b.Clone(r, PixelFormat.Format32bppRgb)) return Colors(part);
        }
        finally { if (old != IntPtr.Zero) Native.SetThreadDpiAwarenessContext(old); }
    }

    // Counts distinct sampled colours (up to 64), enough to tell a drawn window from a blank one.
    // One picture, several answers: text on screen, a pixel's colour, and a small fingerprint to detect change.
    static Dictionary<string, object> Look(Dictionary<string, object> q)
    {
        Dictionary<string, object> r = new Dictionary<string, object>(); string how; IntPtr h = PickWindow(q); if (Native.IsIconic(h)) { Native.ShowWindowAsync(h, 4); Thread.Sleep(250); }
        int[] region = null; object ro; if (q.TryGetValue("region", out ro) && ro is IList) { IList l = (IList)ro; if (l.Count != 4) return Err("region must be [x, y, width, height]"); region = new int[4]; for (int i = 0; i < 4; i++) region[i] = Convert.ToInt32(l[i]); }
        using (Bitmap b = Grab(h, out how))
        {
            r["width"] = b.Width; r["height"] = b.Height;
            if (B(q, "text", false))
            {
#if OCR
                r["lines"] = GhostOcr.Read(b, region);
#else
                return Err("text recognition is not available on this version of Windows");
#endif
            }
            if (q.ContainsKey("x")) { int x = I(q, "x", 0), y = I(q, "y", 0); if (x < 0 || y < 0 || x >= b.Width || y >= b.Height) return Err("point is outside the window"); Color c = b.GetPixel(x, y); r["color"] = new int[] { c.R, c.G, c.B }; }
            if (B(q, "fingerprint", false))
            {
                Rectangle a = new Rectangle(0, 0, b.Width, b.Height); if (region != null) a.Intersect(new Rectangle(region[0], region[1], region[2], region[3])); if (a.Width < 1 || a.Height < 1) return Err("region is outside the window");
                using (Bitmap t = new Bitmap(96, 54, PixelFormat.Format24bppRgb))
                {
                    using (Graphics g = Graphics.FromImage(t)) { g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear; g.DrawImage(b, new Rectangle(0, 0, 96, 54), a, GraphicsUnit.Pixel); }
                    byte[] p = new byte[96 * 54 * 3]; int i = 0; for (int y = 0; y < 54; y++) for (int x = 0; x < 96; x++) { Color c = t.GetPixel(x, y); p[i++] = c.R; p[i++] = c.G; p[i++] = c.B; } r["fingerprint"] = Convert.ToBase64String(p);
                }
            }
        }
        return r;
    }

    static int Colors(Bitmap b)
    {
        HashSet<int> s = new HashSet<int>(); int sx = Math.Max(1, b.Width / 97), sy = Math.Max(1, b.Height / 89);
        BitmapData d = b.LockBits(new Rectangle(0, 0, b.Width, b.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
        try { for (int y = 0; y < b.Height; y += sy) for (int x = 0; x < b.Width; x += sx) { s.Add(Marshal.ReadInt32(d.Scan0, y * d.Stride + x * 4) & 0xFFFFFF); if (s.Count >= 64) return 64; } }
        finally { b.UnlockBits(d); }
        return s.Count;
    }

    static Dictionary<string, object> Screenshot(Dictionary<string, object> q)
    {
        Dictionary<string, object> r = new Dictionary<string, object>(); string path = S(q, "path", null), how; Bitmap final;
        if (B(q, "all", false))
        {
            List<IntPtr> tops = Tops(myDesk, new HashSet<uint>(JobPids()), true); tops.Reverse(); Rectangle u = Rectangle.Empty; List<IntPtr> use = new List<IntPtr>();
            foreach (IntPtr h in tops) { int[] c = RectOf(h); if (c[2] <= 1 || c[3] <= 1 || Native.IsIconic(h)) continue; Rectangle x = new Rectangle(c[0], c[1], c[2], c[3]); u = use.Count == 0 ? x : Rectangle.Union(u, x); use.Add(h); }
            if (use.Count == 0) return Err("the app has no visible window");
            final = new Bitmap(Math.Min(u.Width, 7680), Math.Min(u.Height, 4320), PixelFormat.Format32bppRgb); how = "composite";
            using (Graphics g = Graphics.FromImage(final)) { g.Clear(Color.FromArgb(32, 34, 40)); foreach (IntPtr h in use) { string hw; int[] c = RectOf(h); using (Bitmap b = Grab(h, out hw)) g.DrawImage(b, new Rectangle(c[0] - u.X, c[1] - u.Y, c[2], c[3])); } }
            r["windowCount"] = use.Count;
        }
        else { IntPtr h = PickWindow(q); if (Native.IsIconic(h)) { Native.ShowWindowAsync(h, 4); Thread.Sleep(250); } final = Grab(h, out how); r["title"] = TextOf(h); r["contentColors"] = ClientColors(h, final); }
        using (final) { r["width"] = final.Width; r["height"] = final.Height; r["method"] = how; int c = Colors(final); r["distinctColors"] = c; r["blank"] = (r.ContainsKey("contentColors") ? (int)r["contentColors"] : c) <= 1; if (path != null) { final.Save(path, ImageFormat.Png); r["path"] = path; } }
        return r;
    }

    // -------------------------------------------------------------------------------- UI Automation
    static T Timed<T>(Func<T> f, int ms, string what)
    {
        T result = default(T); Exception ex = null; Thread t = new Thread(delegate() { try { result = f(); } catch (Exception e) { ex = e; } });
        t.IsBackground = true; t.SetApartmentState(ApartmentState.MTA); t.Start();
        if (!t.Join(ms)) throw new TimeoutException(what + " did not finish within " + ms + "ms (the app may be busy or not responding)");
        if (ex != null) throw new Exception(what + ": " + ex.Message, ex); return result;
    }

    // The window whose screenshot element rectangles are measured in.
    static IntPtr frame = IntPtr.Zero;
    static Dictionary<string, object> Describe(AutomationElement e, bool addRef)
    {
        Dictionary<string, object> d = new Dictionary<string, object>(); AutomationElement.AutomationElementInformation i = e.Current;
        d["type"] = i.ControlType == null ? "?" : i.ControlType.ProgrammaticName.Replace("ControlType.", ""); d["name"] = i.Name ?? "";
        if (!string.IsNullOrEmpty(i.AutomationId)) d["automationId"] = i.AutomationId;
        System.Windows.Rect rc = i.BoundingRectangle; if (!rc.IsEmpty && !double.IsInfinity(rc.Width)) { int[] f = frame == IntPtr.Zero ? new int[4] : RectOf(frame); double k = frame == IntPtr.Zero ? 1 : Scale(frame); d["rect"] = new int[] { (int)((rc.X - f[0]) / k), (int)((rc.Y - f[1]) / k), (int)(rc.Width / k), (int)(rc.Height / k) }; }
        if (!i.IsEnabled) d["enabled"] = false; if (i.IsOffscreen) d["offscreen"] = true; if (i.HasKeyboardFocus) d["focused"] = true; if (i.IsPassword) d["password"] = true;
        object p;
        if (!i.IsPassword && e.TryGetCurrentPattern(ValuePattern.Pattern, out p)) { string v = ((ValuePattern)p).Current.Value; if (!string.IsNullOrEmpty(v)) d["value"] = v.Length > 2000 ? v.Substring(0, 2000) : v; }
        else if (e.TryGetCurrentPattern(RangeValuePattern.Pattern, out p)) d["value"] = ((RangeValuePattern)p).Current.Value;
        else if (!i.IsPassword && i.ControlType == ControlType.Document && e.TryGetCurrentPattern(TextPattern.Pattern, out p)) d["value"] = ((TextPattern)p).DocumentRange.GetText(2000);
        if (e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) d["checked"] = ((TogglePattern)p).Current.ToggleState.ToString();
        if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) d["selected"] = ((SelectionItemPattern)p).Current.IsSelected;
        if (addRef) { string k = "e" + (++refSeq); refs[k] = e; d["ref"] = k; }
        return d;
    }

    static int nodes;
    static Dictionary<string, object> Walk(AutomationElement e, int depth, int max)
    {
        Dictionary<string, object> d; try { d = Describe(e, true); } catch (ElementNotAvailableException) { return null; }
        nodes++; if (depth <= 0 || nodes >= max) { d["truncated"] = true; return d; }
        ArrayList kids = new ArrayList(); AutomationElement c = null; try { c = TreeWalker.ControlViewWalker.GetFirstChild(e); } catch { }
        while (c != null && nodes < max) { Dictionary<string, object> k = Walk(c, depth - 1, max); if (k != null) kids.Add(k); try { c = TreeWalker.ControlViewWalker.GetNextSibling(c); } catch { c = null; } }
        if (kids.Count > 0) d["children"] = kids; return d;
    }

    static Dictionary<string, object> Tree(Dictionary<string, object> q)
    {
        int depth = I(q, "depth", 25), max = I(q, "maxNodes", 1500), ms = I(q, "timeoutMs", 15000);
        return Timed(delegate()
        {
            refs.Clear(); refSeq = 0; nodes = 0; ArrayList roots = new ArrayList(); Dictionary<string, object> r = new Dictionary<string, object>(); List<IntPtr> hs = new List<IntPtr>();
            if (q.ContainsKey("window") || q.ContainsKey("hwnd")) hs.Add(PickWindow(q)); else hs = Tops(myDesk, new HashSet<uint>(JobPids()), true);
            foreach (IntPtr h in hs) { int[] rc = RectOf(h); if (rc[2] <= 1 || rc[3] <= 1) continue; Dictionary<string, object> t = null; frame = h; try { t = Walk(AutomationElement.FromHandle(h), depth, max); } catch (ElementNotAvailableException) { } if (t != null) { t["hwnd"] = h.ToInt64(); roots.Add(t); } }
            r["windows"] = roots; r["nodeCount"] = nodes; r["truncated"] = nodes >= max; return r;
        }, ms, "Reading the UI tree");
    }

    static bool Matches(AutomationElement e, string name, string contains, string id, string type)
    {
        AutomationElement.AutomationElementInformation i = e.Current;
        if (id != null && i.AutomationId != id) return false;
        if (type != null && !string.Equals(i.ControlType.ProgrammaticName, "ControlType." + type, StringComparison.OrdinalIgnoreCase)) return false;
        string n = (i.Name ?? "");
        if (name != null && !string.Equals(n.Replace("&", "").Trim(), name.Replace("&", "").Trim(), StringComparison.OrdinalIgnoreCase)) return false;
        if (contains != null)
        {
            if (n.IndexOf(contains, StringComparison.OrdinalIgnoreCase) >= 0) return true; object p;
            if (i.IsPassword) return false;
            if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p) && (((ValuePattern)p).Current.Value ?? "").IndexOf(contains, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            if (e.TryGetCurrentPattern(TextPattern.Pattern, out p) && ((TextPattern)p).DocumentRange.GetText(100000).IndexOf(contains, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            return false;
        }
        return true;
    }

    static AutomationElement FindOne(Dictionary<string, object> q)
    {
        string rf = S(q, "ref", null); if (rf != null) { AutomationElement x; if (!refs.TryGetValue(rf, out x)) throw new Exception("unknown ref '" + rf + "' (take a new tree first)"); return x; }
        string name = S(q, "name", null), contains = S(q, "text", null), id = S(q, "automationId", null), type = S(q, "controlType", null); int index = I(q, "index", 0);
        if (name == null && contains == null && id == null && type == null) throw new Exception("give at least one of: name, text, automationId, controlType, ref");
        List<IntPtr> hs = new List<IntPtr>(); if (q.ContainsKey("window") || q.ContainsKey("hwnd")) hs.Add(PickWindow(q)); else hs = Tops(myDesk, new HashSet<uint>(JobPids()), true);
        foreach (IntPtr h in hs)
        {
            AutomationElement root; frame = h; try { root = AutomationElement.FromHandle(h); } catch { continue; }
            List<Condition> cs = new List<Condition>(); cs.Add(Condition.TrueCondition);
            if (id != null) cs.Add(new PropertyCondition(AutomationElement.AutomationIdProperty, id));
            Condition cond = cs.Count == 1 ? cs[0] : new AndCondition(cs.ToArray());
            foreach (AutomationElement e in root.FindAll(TreeScope.Subtree, cond)) try { if (Matches(e, name, contains, id, type) && index-- == 0) return e; } catch (ElementNotAvailableException) { }
        }
        return null;
    }

    static Dictionary<string, object> FindCmd(Dictionary<string, object> q)
    {
        return Timed(delegate() { AutomationElement e = FindOne(q); Dictionary<string, object> r = new Dictionary<string, object>(); r["found"] = e != null; if (e != null) r["element"] = Describe(e, true); return r; }, I(q, "timeoutMs", 8000), "Looking for the element");
    }

    static Dictionary<string, object> Click(Dictionary<string, object> q)
    {
        if (q.ContainsKey("x") && !q.ContainsKey("name") && !q.ContainsKey("ref")) return Mouse(q);
        AutomationElement e = Timed(delegate() { return FindOne(q); }, 8000, "Looking for the element"); if (e == null) return Err("Element not found");
        Dictionary<string, object> r = new Dictionary<string, object>(); r["element"] = Timed(delegate() { return Describe(e, false); }, 5000, "Reading the element");
        if (!e.Current.IsEnabled && !B(q, "force", false)) { r["ok"] = false; r["error"] = "Element is disabled"; return r; }
        string button = S(q, "button", "left"); bool dbl = B(q, "dblClick", false), viaMouse = B(q, "mouse", false) || button != "left" || dbl;
        // The built-in automation bridge for classic controls waits seconds for a foreground window it can never get here.
        if (!viaMouse && Classic(e) && !e.Current.BoundingRectangle.IsEmpty && !e.Current.IsOffscreen) viaMouse = true;
        if (!viaMouse)
        {
            // A click that opens a modal dialog can block until the dialog closes, so a slow return is fine.
            string how = null; Exception ex = null; Thread t = new Thread(delegate()
            {
                try
                {
                    object p;
                    if (e.TryGetCurrentPattern(InvokePattern.Pattern, out p)) { how = "invoke"; ((InvokePattern)p).Invoke(); }
                    else if (e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { how = "toggle"; ((TogglePattern)p).Toggle(); }
                    else if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { how = "select"; ((SelectionItemPattern)p).Select(); }
                    else if (e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) { how = "expand"; ExpandCollapsePattern x = (ExpandCollapsePattern)p; if (x.Current.ExpandCollapseState == ExpandCollapseState.Expanded) x.Collapse(); else x.Expand(); }
                }
                catch (Exception er) { ex = er; }
            });
            t.IsBackground = true; t.SetApartmentState(ApartmentState.MTA); t.Start(); bool done = t.Join(2500);
            if (how != null && ex == null) { r["method"] = how; if (!done) r["stillRunning"] = true; return r; }
        }
        if (e.Current.BoundingRectangle.IsEmpty) { r["ok"] = false; r["error"] = "Element has no position on screen"; return r; }
        AimAt(e, q); Dictionary<string, object> m = Mouse(q); m["element"] = r["element"]; return m;
    }

    static bool Classic(AutomationElement e) { string f = e.Current.FrameworkId; return f == "Win32" || f == "WinForm"; }
    static void AimAt(AutomationElement e, Dictionary<string, object> q)
    {
        System.Windows.Rect rc = e.Current.BoundingRectangle; q["screenX"] = rc.X + rc.Width / 2; q["screenY"] = rc.Y + rc.Height / 2; q["hwnd"] = NativeTop(e).ToInt64(); q["op"] = "click";
    }
    static void ClickAt(AutomationElement e) { Dictionary<string, object> q = new Dictionary<string, object>(); AimAt(e, q); Mouse(q); }

    static IntPtr NativeTop(AutomationElement e)
    {
        for (AutomationElement c = e; c != null && c != AutomationElement.RootElement; c = TreeWalker.RawViewWalker.GetParent(c))
        { int h = c.Current.NativeWindowHandle; if (h != 0) return Native.GetAncestor(new IntPtr(h), 2); }
        throw new Exception("element has no window");
    }

    // Apps that are not DPI aware are stretched by Windows. Screenshots and coordinates use the app's own
    // pixels; this is how many physical pixels one of them covers.
    static int[] OwnRect(IntPtr h)
    {
        IntPtr old = Native.SetThreadDpiAwarenessContext(Native.GetWindowDpiAwarenessContext(h)); try { return RectOf(h); } finally { if (old != IntPtr.Zero) Native.SetThreadDpiAwarenessContext(old); }
    }
    static double Scale(IntPtr h) { int[] a = RectOf(h), b = OwnRect(h); return b[2] > 0 && a[2] > 0 ? (double)a[2] / b[2] : 1; }

    static Dictionary<string, object> Fill(Dictionary<string, object> q)
    {
        AutomationElement e = Timed(delegate() { return FindOne(q); }, 8000, "Looking for the element"); if (e == null) return Err("Element not found");
        string v = S(q, "value", "");
        return Timed(delegate()
        {
            Dictionary<string, object> r = new Dictionary<string, object>(); object p; bool secret = e.Current.IsPassword; string want = v;
            if (!e.Current.IsEnabled) return Err("Element is disabled");
            if (e.TryGetCurrentPattern(TogglePattern.Pattern, out p) && (v == "true" || v == "false"))
            {
                TogglePattern t = (TogglePattern)p; bool classic = Classic(e); ToggleState goal = v == "true" ? ToggleState.On : ToggleState.Off; for (int i = 0; i < 3 && t.Current.ToggleState != goal; i++) { if (classic) ClickAt(e); else try { t.Toggle(); } catch (InvalidOperationException) { ClickAt(e); } Thread.Sleep(60); }
                r["method"] = "toggle"; r["value"] = t.Current.ToggleState.ToString(); r["ok"] = t.Current.ToggleState == goal; if (!(bool)r["ok"]) r["error"] = "Toggle did not change"; return r;
            }
            if (e.TryGetCurrentPattern(RangeValuePattern.Pattern, out p)) { RangeValuePattern rv = (RangeValuePattern)p; double n = double.Parse(v, System.Globalization.CultureInfo.InvariantCulture); rv.SetValue(n); r["method"] = "range"; r["value"] = rv.Current.Value; return r; }
            int native = Classic(e) ? e.Current.NativeWindowHandle : 0; string cls = native == 0 ? "" : ClassOf(new IntPtr(native)).ToUpperInvariant(); IntPtr nh = new IntPtr(native), rs;
            if (cls.Contains("COMBOBOX") || cls.Contains("LISTBOX"))
            {
                bool cb = cls.Contains("COMBOBOX"); Native.SendMessageTimeoutS(nh, cb ? 0x158u : 0x1A2u, new IntPtr(-1), v, 2, 3000, out rs); int at = rs.ToInt32();
                if (at < 0) return Err("Option not found: " + v); Native.SendMessageTimeoutP(nh, cb ? 0x14Eu : 0x186u, new IntPtr(at), IntPtr.Zero, 2, 3000, out rs);
                IntPtr parent = Native.GetAncestor(nh, 1); int cid = Native.GetDlgCtrlID(nh); Native.SendMessageTimeoutP(parent, 0x111, new IntPtr((1 << 16) | (cid & 0xFFFF)), nh, 2, 3000, out rs); r["method"] = "native-select"; r["value"] = v; return r;
            }
            if (cls.Contains("EDIT")) { Native.SendMessageTimeoutS(nh, 0x0C, IntPtr.Zero, v, 2, 3000, out rs); r["method"] = "wm-settext"; if (secret) { r["value"] = "[hidden]"; return r; } string now = MessageText(nh); r["value"] = now; if (now.Replace("\r\n", "\n") != v.Trim().Replace("\r\n", "\n")) { r["ok"] = false; r["error"] = "Value did not stick"; } return r; }
            ExpandCollapsePattern ec = e.Current.ControlType == ControlType.ComboBox && e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p) ? (ExpandCollapsePattern)p : null;
            if (e.Current.ControlType == ControlType.ComboBox || e.Current.ControlType == ControlType.List)
            {
                if (ec != null) { ec.Expand(); Thread.Sleep(150); }
                AutomationElement item = e.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.NameProperty, v));
                if (item != null && item.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) { ((SelectionItemPattern)p).Select(); if (ec != null) try { ec.Collapse(); } catch { } r["method"] = "select-item"; r["value"] = v; return r; }
                if (ec != null) try { ec.Collapse(); } catch { }
            }
            if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p) && !((ValuePattern)p).Current.IsReadOnly) { ((ValuePattern)p).SetValue(v); r["method"] = "value"; }
            else
            {
                int h = e.Current.NativeWindowHandle; if (h == 0) return Err("Element does not accept text"); IntPtr res;
                Native.SendMessageTimeoutS(new IntPtr(h), 0x0C, IntPtr.Zero, v, 2, 3000, out res); r["method"] = "wm-settext";
            }
            Thread.Sleep(60);
            if (!secret && e.TryGetCurrentPattern(ValuePattern.Pattern, out p))
            { string got = ((ValuePattern)p).Current.Value ?? ""; r["value"] = got; if (got.Replace("\r\n", "\n").TrimEnd('\n') != want.Replace("\r\n", "\n").TrimEnd('\n')) { r["ok"] = false; r["error"] = "Value did not stick"; } }
            else if (secret) r["value"] = "[hidden]";
            return r;
        }, I(q, "timeoutMs", 8000), "Filling the element");
    }

    // ------------------------------------------------------------------- keyboard and mouse messages
    static IntPtr FocusTarget(IntPtr top)
    {
        uint pid, tid = Native.GetWindowThreadProcessId(top, out pid); Native.GUITHREADINFO gi = new Native.GUITHREADINFO(); gi.cbSize = Marshal.SizeOf(gi);
        return Native.GetGUIThreadInfo(tid, ref gi) && gi.hwndFocus != IntPtr.Zero ? gi.hwndFocus : top;
    }

    static readonly Dictionary<string, int> VK = MakeVk();
    static Dictionary<string, int> MakeVk()
    {
        Dictionary<string, int> d = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        string[] n = { "Backspace", "Tab", "Enter", "Shift", "Control", "Ctrl", "Alt", "Escape", "Space", "PageUp", "PageDown", "End", "Home", "ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Insert", "Delete", "Left", "Up", "Right", "Down", "Esc", "Pause", "CapsLock" };
        int[] v = { 8, 9, 13, 16, 17, 17, 18, 27, 32, 33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 37, 38, 39, 40, 27, 19, 20 };
        for (int i = 0; i < n.Length; i++) d[n[i]] = v[i]; for (int i = 1; i <= 24; i++) d["F" + i] = 111 + i; return d;
    }

    static int VkOf(string k) { int v; if (VK.TryGetValue(k, out v)) return v; if (k.Length == 1) { char c = char.ToUpperInvariant(k[0]); if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) return c; short s = Native.VkKeyScanW(k[0]); if (s != -1) return s & 0xFF; } throw new Exception("unknown key: " + k); }

    static IntPtr KeyL(int vk, bool up, bool alt)
    {
        long sc = Native.MapVirtualKeyW((uint)vk, 0); long l = 1 | (sc << 16); if ((vk >= 33 && vk <= 46)) l |= 1 << 24; if (alt) l |= 1 << 29; if (up) l |= 0xC0000000L; return new IntPtr(unchecked((int)l));
    }

    static readonly HashSet<int> held = new HashSet<int>();
    static Dictionary<string, object> Key(Dictionary<string, object> q)
    {
        IntPtr top = PickWindow(q), h = FocusTarget(top); string op = S(q, "op", "press"); string[] parts; string raw = S(q, "key", "Enter"); parts = raw.Length > 1 ? raw.Split('+') : new string[] { raw };
        List<int> mods = new List<int>(); for (int i = 0; i < parts.Length - 1; i++) mods.Add(VkOf(parts[i])); int vk = VkOf(parts[parts.Length - 1]);
        bool alt = mods.Contains(18), ctrl = mods.Contains(17), shift = mods.Contains(16); uint pid; int tid = (int)Native.GetWindowThreadProcessId(h, out pid), me = Native.GetCurrentThreadId();
        // Posted keys do not update the app's own modifier state, so share an input state with it for the duration.
        bool attached = Native.AttachThreadInput(me, tid, true); byte[] ks = new byte[256], old = new byte[256]; Native.GetKeyboardState(old); Array.Copy(old, ks, 256);
        try
        {
            if (op != "up")
            {
                foreach (int m in mods) { ks[m] = 0x80; Native.SetKeyboardState(ks); Native.PostMessageW(h, alt ? 0x104u : 0x100u, new IntPtr(m), KeyL(m, false, alt)); }
                ks[vk] = 0x80; held.Add(vk); foreach (int k in held) ks[k] = 0x80; Native.SetKeyboardState(ks); Native.PostMessageW(h, alt ? 0x104u : 0x100u, new IntPtr(vk), KeyL(vk, false, alt));
                Settle(h);
            }
            if (op == "press" || op == "hold") { int ms = Math.Max(op == "hold" ? I(q, "durationMs", 500) : I(q, "holdMs", 20), 1); int rep = I(q, "repeatMs", 0); Stopwatch s = Stopwatch.StartNew(); while (s.ElapsedMilliseconds < ms) { Thread.Sleep((int)Math.Max(1, Math.Min(rep > 0 ? rep : ms, ms - s.ElapsedMilliseconds))); if (rep > 0 && s.ElapsedMilliseconds < ms) Native.PostMessageW(h, 0x100, new IntPtr(vk), new IntPtr(KeyL(vk, false, alt).ToInt32() | (1 << 30))); } }
            if (op != "down")
            {
                ks[vk] = 0; held.Remove(vk); Native.PostMessageW(h, alt ? 0x105u : 0x101u, new IntPtr(vk), KeyL(vk, true, alt)); mods.Reverse();
                foreach (int m in mods) Native.PostMessageW(h, 0x101, new IntPtr(m), KeyL(m, true, false)); Settle(h); foreach (int m in mods) ks[m] = 0; Native.SetKeyboardState(ks);
            }
        }
        finally { if (op != "down") Native.SetKeyboardState(old); if (attached) Native.AttachThreadInput(me, tid, false); }
        Dictionary<string, object> r = new Dictionary<string, object>(); r["key"] = raw; r["targetClass"] = ClassOf(h); return r;
    }

    // Waits until the app has worked through the messages posted so far.
    static void Settle(IntPtr h) { IntPtr res; Native.SendMessageTimeoutP(h, 0, IntPtr.Zero, IntPtr.Zero, 2, 1500, out res); Thread.Sleep(15); Native.SendMessageTimeoutP(h, 0, IntPtr.Zero, IntPtr.Zero, 2, 1500, out res); }

    static Dictionary<string, object> TypeText(Dictionary<string, object> q)
    {
        IntPtr h = FocusTarget(PickWindow(q)); string t = S(q, "value", ""); int d = I(q, "delayMs", 4); foreach (char c in t.Replace("\r\n", "\r").Replace('\n', '\r')) { Native.PostMessageW(h, 0x102, new IntPtr(c), new IntPtr(1)); if (d > 0) Thread.Sleep(d); }
        Settle(h); Dictionary<string, object> r = new Dictionary<string, object>(); r["length"] = t.Length; r["targetClass"] = ClassOf(h); return r;
    }

    static IntPtr Deepest(IntPtr top, int sx, int sy)
    {
        IntPtr cur = top; for (int i = 0; i < 30; i++) { Native.POINT p; p.X = sx; p.Y = sy; Native.ScreenToClient(cur, ref p); IntPtr c = Native.ChildWindowFromPointEx(cur, p, 1 | 4); if (c == IntPtr.Zero || c == cur) return cur; cur = c; } return cur;
    }
    static IntPtr Pack(int x, int y) { return new IntPtr(unchecked((int)(((uint)(ushort)y << 16) | (ushort)x))); }
    static double D(Dictionary<string, object> q, string k, double def) { object o; return q.TryGetValue(k, out o) && o != null ? Convert.ToDouble(o, System.Globalization.CultureInfo.InvariantCulture) : def; }

    // x / y are pixels in the window screenshot. screenX / screenY are absolute.
    static Dictionary<string, object> Mouse(Dictionary<string, object> q)
    {
        IntPtr top = PickWindow(q); int[] w = RectOf(top); string op = S(q, "op", "click"), btn = S(q, "button", "left");
        double k = Scale(top); int sx = (int)D(q, "screenX", w[0] + D(q, "x", w[2] / 2.0 / k) * k), sy = (int)D(q, "screenY", w[1] + D(q, "y", w[3] / 2.0 / k) * k); IntPtr h = Deepest(top, sx, sy);
        uint dn = btn == "right" ? 0x204u : btn == "middle" ? 0x207u : 0x201u; int mk = btn == "right" ? 2 : btn == "middle" ? 0x10 : 1; Native.POINT p; p.X = sx; p.Y = sy; Native.ScreenToClient(h, ref p); IntPtr l = Pack(p.X, p.Y);
        if (op == "wheel") { Native.PostMessageW(h, 0x20A, new IntPtr(I(q, "delta", -120) << 16), Pack(sx, sy)); }
        else
        {
            Native.PostMessageW(h, 0x200, IntPtr.Zero, l); int bvk = btn == "right" ? 2 : btn == "middle" ? 4 : 1, times = op == "click" && B(q, "dblClick", false) ? 2 : 1;
            uint pid; int tid = (int)Native.GetWindowThreadProcessId(h, out pid), me = Native.GetCurrentThreadId(); bool attached = Native.AttachThreadInput(me, tid, true); byte[] ks = new byte[256]; Native.GetKeyboardState(ks);
            // Some toolkits (Tk among them) ask whether the button is really down instead of trusting the message.
            Action<uint, bool> press = delegate(uint msg, bool down) { ks[bvk] = (byte)(down ? 0x80 : 0); if (attached) Native.SetKeyboardState(ks); Native.PostMessageW(h, msg, new IntPtr(down ? mk : 0), l); Settle(h); };
            try
            {
                if (op == "click") for (int n = 0; n < times; n++) { press(n == 0 ? dn : dn + 2, true); Thread.Sleep(n == 0 ? I(q, "holdMs", 30) : 10); press(dn + 1, false); }
                else if (op == "down") press(dn, true);
                else if (op == "up") press(dn + 1, false);
                else if (op == "drag")
                {
                    int tx = w[0] + (int)(D(q, "toX", 0) * k), ty = w[1] + (int)(D(q, "toY", 0) * k), steps = Math.Max(2, I(q, "steps", 12)); press(dn, true);
                    for (int i = 1; i <= steps; i++) { p.X = sx + (tx - sx) * i / steps; p.Y = sy + (ty - sy) * i / steps; Native.ScreenToClient(h, ref p); l = Pack(p.X, p.Y); Native.PostMessageW(h, 0x200, new IntPtr(mk), l); Thread.Sleep(12); }
                    press(dn + 1, false);
                }
                else if (op != "move") return Err("unknown mouse op: " + op);
            }
            finally { if (attached) Native.AttachThreadInput(me, tid, false); }
        }
        Settle(h); Dictionary<string, object> r = new Dictionary<string, object>(); r["method"] = "mouse-message"; r["targetClass"] = ClassOf(h); return r;
    }
}
