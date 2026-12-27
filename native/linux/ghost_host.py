#!/usr/bin/env python3
"""Isolation engine for Linux.

Runs one app on a private virtual screen (Xvfb) with a private, silent audio device, so it can neither appear
on the user's display nor be heard. Speaks JSON lines on stdin/stdout, the same protocol as GhostHost.exe.
Needs only the standard library, Xvfb, libX11 and libXtst.
"""
import base64
import ctypes
import ctypes.util
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib

W, H = 1920, 1080


def png(width, height, rgb):
    raw = b"".join(b"\0" + rgb[y * width * 3:(y + 1) * width * 3] for y in range(height))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")


class XImage(ctypes.Structure):
    _fields_ = [("width", ctypes.c_int), ("height", ctypes.c_int), ("xoffset", ctypes.c_int), ("format", ctypes.c_int),
                ("data", ctypes.POINTER(ctypes.c_char)), ("byte_order", ctypes.c_int), ("bitmap_unit", ctypes.c_int),
                ("bitmap_bit_order", ctypes.c_int), ("bitmap_pad", ctypes.c_int), ("depth", ctypes.c_int),
                ("bytes_per_line", ctypes.c_int), ("bits_per_pixel", ctypes.c_int)]


class XAttr(ctypes.Structure):
    _fields_ = [("x", ctypes.c_int), ("y", ctypes.c_int), ("width", ctypes.c_int), ("height", ctypes.c_int),
                ("border_width", ctypes.c_int), ("depth", ctypes.c_int), ("visual", ctypes.c_void_p), ("root", ctypes.c_ulong),
                ("c_class", ctypes.c_int), ("bit_gravity", ctypes.c_int), ("win_gravity", ctypes.c_int), ("backing_store", ctypes.c_int),
                ("backing_planes", ctypes.c_ulong), ("backing_pixel", ctypes.c_ulong), ("save_under", ctypes.c_int), ("colormap", ctypes.c_ulong),
                ("map_installed", ctypes.c_int), ("map_state", ctypes.c_int), ("all_event_masks", ctypes.c_long), ("your_event_mask", ctypes.c_long),
                ("do_not_propagate_mask", ctypes.c_long), ("override_redirect", ctypes.c_int), ("screen", ctypes.c_void_p)]


class XClientMessage(ctypes.Structure):
    _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int), ("display", ctypes.c_void_p),
                ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong), ("format", ctypes.c_int), ("data", ctypes.c_long * 5), ("pad", ctypes.c_long * 12)]


KEYS = {"enter": "Return", "return": "Return", "esc": "Escape", "escape": "Escape", "tab": "Tab", "space": "space", "backspace": "BackSpace",
        "delete": "Delete", "insert": "Insert", "home": "Home", "end": "End", "pageup": "Prior", "pagedown": "Next", "up": "Up", "down": "Down",
        "left": "Left", "right": "Right", "arrowup": "Up", "arrowdown": "Down", "arrowleft": "Left", "arrowright": "Right", "control": "Control_L",
        "ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "meta": "Super_L", "win": "Super_L"}


def keysym_name(key):
    if len(key) == 1:
        c = ord(key)
        if key.isalnum() and c < 128:
            return key
        return "U%04X" % c if c > 255 else {" ": "space"}.get(key, "U%04X" % c)
    low = key.lower()
    if re.fullmatch(r"f\d{1,2}", low):
        return low.upper()
    if low.startswith("key") and len(low) == 4:
        return low[3]
    return KEYS.get(low, key)


class X:
    def __init__(self, display):
        self.x = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
        self.t = ctypes.CDLL(ctypes.util.find_library("Xtst") or "libXtst.so.6")
        x = self.x
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XDefaultRootWindow.restype = ctypes.c_ulong
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x.XGetImage.restype = ctypes.POINTER(XImage)
        x.XGetImage.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_ulong, ctypes.c_int]
        x.XInternAtom.restype = ctypes.c_ulong
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x.XStringToKeysym.restype = ctypes.c_ulong
        x.XKeysymToKeycode.restype = ctypes.c_ubyte
        x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XQueryTree.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ulong)), ctypes.POINTER(ctypes.c_uint)]
        x.XGetWindowAttributes.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(XAttr)]
        x.XGetWindowProperty.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_long, ctypes.c_long, ctypes.c_int, ctypes.c_ulong,
                                         ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.c_ulong), ctypes.POINTER(ctypes.POINTER(ctypes.c_ubyte))]
        x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        for f in ("XSync", "XFree", "XDestroyImage", "XFlush"):
            getattr(x, f).argtypes = [ctypes.c_void_p] if f != "XSync" else [ctypes.c_void_p, ctypes.c_int]
        x.XSetInputFocus.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        x.XRaiseWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XMoveResizeWindow.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint]
        x.XChangeKeyboardMapping.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_ulong), ctypes.c_int]
        self.t.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.t.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
        self.t.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
        self.d = x.XOpenDisplay(display.encode())
        if not self.d:
            raise RuntimeError("cannot open the private display " + display)
        self.root = x.XDefaultRootWindow(self.d)
        # Windows vanish while they are being looked at; the default handler would end this program.
        self.handler = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)(lambda d, e: 0)
        x.XSetErrorHandler(self.handler)

    def atom(self, name):
        return self.x.XInternAtom(self.d, name.encode(), 0)

    def prop(self, w, name):
        t, f, n, left, p = ctypes.c_ulong(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.POINTER(ctypes.c_ubyte)()
        if self.x.XGetWindowProperty(self.d, w, self.atom(name), 0, 1024, 0, 0, t, f, n, left, p) != 0 or not p:
            return None
        size = {8: 1, 16: 2, 32: ctypes.sizeof(ctypes.c_long)}.get(f.value, 0)
        data = ctypes.string_at(p, n.value * size)
        self.x.XFree(p)
        return data

    def windows(self):
        out = []

        def visit(w, depth):
            r, parent, kids, n = ctypes.c_ulong(), ctypes.c_ulong(), ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
            if not self.x.XQueryTree(self.d, w, r, parent, kids, n):
                return
            ids = [kids[i] for i in range(n.value)]
            if kids:
                self.x.XFree(kids)
            for k in ids:
                a = XAttr()
                if not self.x.XGetWindowAttributes(self.d, k, a):
                    continue
                title = (self.prop(k, "_NET_WM_NAME") or self.prop(k, "WM_NAME") or b"").decode("utf-8", "replace")
                if (title or depth == 0) and a.c_class == 1 and a.map_state == 2 and a.width > 1 and a.height > 1:
                    pid = self.prop(k, "_NET_WM_PID")
                    out.append({"hwnd": k, "title": title, "class": (self.prop(k, "WM_CLASS") or b"").split(b"\0")[0].decode("utf-8", "replace"), "rect": [a.x, a.y, a.width, a.height],
                                "pid": struct.unpack("L", pid)[0] if pid and len(pid) == ctypes.sizeof(ctypes.c_long) else None, "visible": True, "minimized": False, "enabled": True, "notResponding": False,
                                "dialog": self.prop(k, "WM_TRANSIENT_FOR") is not None})
                elif depth < 2:
                    visit(k, depth + 1)

        visit(self.root, 0)
        out.reverse()  # topmost first
        return out

    def grab(self, w, width, height):
        img = self.x.XGetImage(self.d, w, 0, 0, width, height, 0xFFFFFFFF, 2)
        if not img:
            raise RuntimeError("the window could not be captured")
        i = img.contents
        raw = ctypes.string_at(i.data, i.bytes_per_line * i.height)
        self.x.XFree(i.data)
        i.data = None
        self.x.XFree(img)
        if i.bits_per_pixel != 32:
            raise RuntimeError("unexpected pixel format")
        rgb = bytearray(width * height * 3)
        px = b"".join(raw[y * i.bytes_per_line:y * i.bytes_per_line + width * 4] for y in range(height))
        rgb[0::3], rgb[1::3], rgb[2::3] = px[2::4], px[1::4], px[0::4]
        return bytes(rgb)

    def code(self, name):
        sym = self.x.XStringToKeysym(name.encode())
        if not sym:
            raise ValueError("unknown key: " + name)
        c = self.x.XKeysymToKeycode(self.d, sym)
        if not c:  # characters missing from the layout borrow an unused key
            c = 255
            self.x.XChangeKeyboardMapping(self.d, c, 1, (ctypes.c_ulong * 1)(sym), 1)
            self.x.XSync(self.d, 0)
            time.sleep(0.03)
        return c

    def key(self, name, down):
        self.t.XTestFakeKeyEvent(self.d, self.code(name), 1 if down else 0, 0)
        self.x.XSync(self.d, 0)

    def move(self, x, y):
        self.t.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        self.x.XSync(self.d, 0)

    def button(self, b, down):
        self.t.XTestFakeButtonEvent(self.d, b, 1 if down else 0, 0)
        self.x.XSync(self.d, 0)

    def close(self, w):
        e = XClientMessage(type=33, window=w, message_type=self.atom("WM_PROTOCOLS"), format=32)
        e.data[0] = self.atom("WM_DELETE_WINDOW")
        self.x.XSendEvent(self.d, w, 0, 0, ctypes.byref(e))
        self.x.XSync(self.d, 0)


class Host:
    def __init__(self):
        self.app = None
        self.xvfb = None
        self.sink = None
        self.meter = None
        self.peak = self.window_peak = 0.0
        self.dialogs = {}
        self.tmp = tempfile.mkdtemp(prefix="ghost-test-x-")
        r, w = os.pipe()
        self.xvfb = subprocess.Popen(["Xvfb", "-displayfd", str(w), "-screen", "0", "%dx%dx24" % (W, H), "-nolisten", "tcp", "+extension", "GLX", "+extension", "RANDR", "-dpi", "96"],
                                     pass_fds=[w], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(w)
        num = b""
        while not num.endswith(b"\n"):
            c = os.read(r, 16)
            if not c:
                raise RuntimeError("Xvfb did not start")
            num += c
        os.close(r)
        self.display = ":" + num.decode().strip()
        self.x = X(self.display)

    # --- sound: a private device that goes nowhere, whose monitor tells how loud the app would have been
    def start_audio(self, env):
        # Programs that talk to ALSA or PipeWire directly get a device that goes nowhere, whatever happens below.
        env["ALSA_CONFIG_PATH"] = os.path.join(os.path.dirname(os.path.abspath(__file__)), "alsa-null.conf")
        env["PIPEWIRE_REMOTE"] = "ghost-test-none"
        env["SDL_AUDIODRIVER"] = env.get("SDL_AUDIODRIVER") or ("pulseaudio" if shutil.which("pactl") else "dummy")
        if not shutil.which("pactl"):
            return
        name = "ghosttest_%d" % os.getpid()
        r = subprocess.run(["pactl", "load-module", "module-null-sink", "sink_name=" + name, "sink_properties=device.description=ghost-test"], capture_output=True, text=True)
        if r.returncode != 0:
            env["PULSE_SERVER"] = "unix:/nonexistent"  # no private device, so no sound at all
            return
        self.sink = r.stdout.strip()
        env["PULSE_SINK"] = name
        if shutil.which("parec"):
            self.meter = subprocess.Popen(["parec", "-d", name + ".monitor", "--format=s16le", "--rate=22050", "--channels=2", "--latency-msec=30"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            threading.Thread(target=self.read_meter, daemon=True).start()

    def read_meter(self):
        while True:
            b = self.meter.stdout.read(2048)
            if not b:
                return
            s = struct.unpack("<%dh" % (len(b) // 2), b[:len(b) // 2 * 2])
            p = max(abs(v) for v in s) / 32768.0
            self.peak = max(self.peak, p)
            self.window_peak = max(self.window_peak, p)

    def audio(self, q):
        out = {"producedAudio": self.peak > 0.00002, "peak": round(self.peak, 5), "windowPeak": round(self.window_peak, 5), "allSessionsMuted": True, "metered": self.meter is not None}
        if q.get("reset"):
            self.window_peak = 0.0
        return out

    # --- processes: everything the app starts shares its session id
    def pids(self):
        out = []
        for n in os.listdir("/proc"):
            if n.isdigit():
                try:
                    with open("/proc/%s/stat" % n) as f:
                        s = f.read().rsplit(")", 1)[1].split()
                    if self.app and int(s[3]) == self.app.pid and s[0] != "Z":
                        out.append(int(n))
                except (OSError, IndexError):
                    pass
        return out

    def launch(self, q):
        if self.app:
            raise RuntimeError("already launched")
        env = {k: str(v) for k, v in (q.get("env") or os.environ).items()}
        env["DISPLAY"] = self.display
        for k in ("WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"):
            env.pop(k, None)  # the user's screen and desktop session are out of reach
        env.update({"GDK_BACKEND": "x11", "XDG_SESSION_TYPE": "x11", "QT_QPA_PLATFORM": "xcb", "SDL_VIDEODRIVER": "x11", "APPIMAGE_EXTRACT_AND_RUN": "1", "BROWSER": "true"})
        self.start_audio(env)
        # xdg-open is what apps use to open links; this one only takes note of them.
        links = os.path.join(self.tmp, "links")
        for n in ("xdg-open", "gio", "x-www-browser", "sensible-browser"):
            with open(os.path.join(self.tmp, n), "w") as f:
                f.write("#!/bin/sh\necho \"$@\" >> '%s'\n" % links)
            os.chmod(os.path.join(self.tmp, n), 0o755)
        env["PATH"] = self.tmp + os.pathsep + env.get("PATH", "/usr/bin:/bin")
        with open(q.get("stdout") or os.devnull, "wb") as o, open(q.get("stderr") or os.devnull, "wb") as e:
            self.app = subprocess.Popen([q["command"]] + list(q.get("args") or []), cwd=q.get("cwd"), env=env, stdin=open(q["stdin"], "rb") if q.get("stdin") else subprocess.DEVNULL, stdout=o, stderr=e, start_new_session=True)
        return {"pid": self.app.pid}

    def state(self, q=None):
        code = self.app.poll() if self.app else None
        wins = self.x.windows()
        for w in wins:
            if w["dialog"]:
                self.dialogs.setdefault(w["hwnd"], {"title": w["title"], "text": w["title"]})
        rss = cpu = handles = 0
        kids = []
        for p in self.pids():
            try:
                with open("/proc/%d/statm" % p) as f:
                    rss += int(f.read().split()[1]) * 4096
                with open("/proc/%d/stat" % p) as f:
                    s = f.read().rsplit(")", 1)[1].split()
                cpu += (int(s[11]) + int(s[12])) * 1000 // os.sysconf("SC_CLK_TCK")
                handles += len(os.listdir("/proc/%d/fd" % p))
                if p != self.app.pid:
                    kids.append(os.readlink("/proc/%d/exe" % p))
            except OSError:
                pass
        try:
            with open(os.path.join(self.tmp, "links")) as f:
                links = [{"commandLine": s.strip()} for s in f]
        except OSError:
            links = []
        return {"exited": code is not None, "exitCode": code, "windows": wins, "dialogs": list(self.dialogs.values()), "processCount": len(self.pids()), "childProcesses": kids, "privateBytes": rss, "cpuMs": cpu,
                "handles": handles, "gdiObjects": 0, "notResponding": False, "maxNotRespondingMs": 0, "audio": self.audio({}), "blockedLaunches": links}

    def pick(self, q):
        wins = self.x.windows()
        if q.get("hwnd"):
            wins = [w for w in wins if w["hwnd"] == q["hwnd"]]
        elif q.get("window"):
            wins = [w for w in wins if str(q["window"]).lower() in w["title"].lower()]
        wins = [w for w in wins if w["rect"][2] > 20 and w["rect"][3] > 20] or wins
        if not wins:
            raise RuntimeError("no visible window" + (" named '%s'" % q["window"] if q.get("window") else ""))
        return wins[0]

    def capture(self, q):
        if q.get("all"):
            return W, H, self.x.grab(self.x.root, W, H), "virtual screen"
        w = self.pick(q)
        x, y, cw, ch = w["rect"]
        x0, y0, x1, y1 = max(0, x), max(0, y), min(W, x + cw), min(H, y + ch)
        self.x.x.XRaiseWindow(self.x.d, w["hwnd"])
        self.x.x.XSync(self.x.d, 0)
        full = self.x.grab(self.x.root, W, H)
        rgb = b"".join(full[(r * W + x0) * 3:(r * W + x1) * 3] for r in range(y0, y1))
        return x1 - x0, y1 - y0, rgb, w["title"]

    def screenshot(self, q):
        w, h, rgb, title = self.capture(q)
        colors = {rgb[i:i + 3] for i in range(0, len(rgb) - 2, 3 * 101)}
        if q.get("path"):
            with open(q["path"], "wb") as f:
                f.write(png(w, h, rgb))
        return {"width": w, "height": h, "title": title, "method": "virtual-screen", "distinctColors": min(64, len(colors)), "contentColors": min(64, len(colors)), "blank": len(colors) <= 1, "path": q.get("path")}

    def look(self, q):
        w, h, rgb, _ = self.capture(q)
        r = {"width": w, "height": h}
        rx, ry, rw, rh = q.get("region") or [0, 0, w, h]
        if q.get("text"):
            if not shutil.which("tesseract"):
                return {"ok": False, "error": "reading text on screen needs tesseract (package tesseract-ocr)"}
            f = os.path.join(self.tmp, "ocr.png")
            with open(f, "wb") as o:
                o.write(png(w, h, rgb))
            tsv = subprocess.run(["tesseract", f, "stdout", "--psm", "11", "tsv"], capture_output=True, text=True).stdout
            lines = {}
            for row in tsv.splitlines()[1:]:
                c = row.split("\t")
                if len(c) < 12 or not c[11].strip() or float(c[10]) < 30:
                    continue
                box = [int(v) for v in c[6:10]]
                if box[0] < rx or box[1] < ry or box[0] + box[2] > rx + rw or box[1] + box[3] > ry + rh:
                    continue
                lines.setdefault(tuple(c[1:5]), []).append({"text": c[11], "rect": box})
            r["lines"] = []
            for ws in lines.values():
                x, y = min(o["rect"][0] for o in ws), min(o["rect"][1] for o in ws)
                r["lines"].append({"text": " ".join(o["text"] for o in ws), "words": ws, "rect": [x, y, max(o["rect"][0] + o["rect"][2] for o in ws) - x, max(o["rect"][1] + o["rect"][3] for o in ws) - y]})
        if q.get("x") is not None:
            i = (int(q["y"]) * w + int(q["x"])) * 3
            r["color"] = list(rgb[i:i + 3])
        if q.get("fingerprint"):
            out = bytearray()
            for j in range(54):
                for k in range(96):
                    i = ((ry + j * rh // 54) * w + rx + k * rw // 96) * 3
                    out += rgb[i:i + 3]
            r["fingerprint"] = base64.b64encode(bytes(out)).decode()
        return r

    def focus(self, w):
        self.x.x.XRaiseWindow(self.x.d, w["hwnd"])
        self.x.x.XSetInputFocus(self.x.d, w["hwnd"], 1, 0)
        self.x.x.XSync(self.x.d, 0)

    def need_position(self, q):
        if q.get("x") is None and any(q.get(k) for k in ("name", "text", "automationId", "ref", "controlType")):
            raise RuntimeError("finding controls by name is not available on Linux; use screenText or x and y")

    def mouse(self, q):
        self.need_position(q)
        w = self.pick(q)
        ox, oy = max(0, w["rect"][0]), max(0, w["rect"][1])
        x, y = ox + float(q.get("x", w["rect"][2] / 2)), oy + float(q.get("y", w["rect"][3] / 2))
        b = {"left": 1, "middle": 2, "right": 3}[q.get("button", "left")]
        op = q.get("op", "click")
        self.focus(w)
        self.x.move(x, y)
        if op == "click":
            for _ in range(2 if q.get("dblClick") else 1):
                self.x.button(b, True)
                time.sleep(q.get("holdMs", 30) / 1000)
                self.x.button(b, False)
        elif op in ("down", "up"):
            self.x.button(b, op == "down")
        elif op == "drag":
            tx, ty, n = ox + float(q.get("toX", 0)), oy + float(q.get("toY", 0)), max(2, int(q.get("steps", 12)))
            self.x.button(b, True)
            for i in range(1, n + 1):
                self.x.move(x + (tx - x) * i / n, y + (ty - y) * i / n)
                time.sleep(0.012)
            self.x.button(b, False)
        elif op == "wheel":
            d = int(q.get("delta", -120))
            for _ in range(max(1, abs(d) // 120)):
                self.x.button(4 if d > 0 else 5, True)
                self.x.button(4 if d > 0 else 5, False)
        elif op != "move":
            raise RuntimeError("unknown mouse op: " + op)
        time.sleep(0.03)
        return {"method": "xtest"}

    def key(self, q):
        raw = q.get("key", "Enter")
        parts = raw.split("+") if len(raw) > 1 else [raw]
        op = q.get("op", "press")
        self.focus(self.pick(q))
        names = [keysym_name(p) for p in parts]
        if op != "up":
            for n in names:
                self.x.key(n, True)
        if op in ("press", "hold"):
            time.sleep((q.get("durationMs", 500) if op == "hold" else q.get("holdMs", 20)) / 1000)
        if op != "down":
            for n in reversed(names):
                self.x.key(n, False)
        return {"key": raw}

    def text(self, q):
        self.focus(self.pick(q))
        for c in q.get("value", ""):
            shift = c.isupper() or c in '~!@#$%^&*()_+{}|:"<>?'
            n = "Return" if c == "\n" else keysym_name(c)
            if shift:
                self.x.key("Shift_L", True)
            self.x.key(n, True)
            self.x.key(n, False)
            if shift:
                self.x.key("Shift_L", False)
            time.sleep(q.get("delayMs", 5) / 1000)
        return {"typed": len(q.get("value", ""))}

    def window(self, q):
        w = self.pick(q)
        op = q.get("op")
        if op == "close":
            self.x.close(w["hwnd"])
        elif op == "activate":
            self.focus(w)
        elif op in ("resize", "maximize"):
            x, y = w["rect"][:2]
            self.x.x.XMoveResizeWindow(self.x.d, w["hwnd"], 0 if op == "maximize" else x, 0 if op == "maximize" else y, W if op == "maximize" else int(q["width"]), H if op == "maximize" else int(q["height"]))
            self.x.x.XSync(self.x.d, 0)
        elif op == "move":
            self.x.x.XMoveResizeWindow(self.x.d, w["hwnd"], int(q["x"]), int(q["y"]), w["rect"][2], w["rect"][3])
        else:
            return {"ok": False, "error": "%s is not available without a window manager" % op}
        return {"rect": w["rect"]}

    def handle(self, cmd, q):
        if cmd == "launch":
            return self.launch(q)
        if cmd == "poll":
            code = self.app.poll() if self.app else None
            return {"exited": code is not None, "exitCode": code}
        if cmd == "windows":
            return {"windows": self.x.windows()}
        if cmd == "tree":
            return {"windows": [], "nodeCount": 0}
        if cmd == "find":
            t = str(q.get("text") or q.get("name") or "").lower()
            hit = next((w for w in self.x.windows() if t and t in w["title"].lower()), None)
            return {"found": bool(hit), "element": hit}
        if cmd == "fill":
            if q.get("x") is None:
                self.need_position(q)
            self.mouse(q)
            self.key({"key": "Control+a"})
            return self.text(q)
        fn = {"state": self.state, "screenshot": self.screenshot, "look": self.look, "click": self.mouse, "mouse": self.mouse, "key": self.key, "text": self.text, "window": self.window, "audio": self.audio}.get(cmd)
        if not fn:
            return {"ok": False, "error": "unknown command: %s" % cmd}
        return fn(q)

    def stop(self):
        last = {}
        try:
            last = self.state()
        except Exception:
            pass
        left = 0
        if self.app:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                for p in self.pids():
                    try:
                        os.kill(p, sig)
                    except OSError:
                        pass
                end = time.time() + 1.5
                while self.pids() and time.time() < end:
                    self.app.poll()
                    time.sleep(0.05)
            left = len(self.pids())
        if self.meter:
            self.meter.kill()
        if self.sink:
            subprocess.run(["pactl", "unload-module", self.sink], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if self.xvfb:
            self.xvfb.terminate()
        shutil.rmtree(self.tmp, ignore_errors=True)
        last.update({"remainingProcesses": left, "leakedWindows": [], "leakCheck": True, "clipboard": {"mode": "private-display", "intact": True}, "isolation": {"method": "virtual-display"}})
        return last


def main():
    host = Host()

    def bye(*_):
        host.stop()
        os._exit(0)

    signal.signal(signal.SIGTERM, bye)
    signal.signal(signal.SIGINT, bye)

    def send(o):
        sys.stdout.write(json.dumps(o) + "\n")
        sys.stdout.flush()

    send({"ready": True, "desktop": host.display})
    for line in sys.stdin:
        if not line.strip():
            continue
        t0, q = time.time(), {}
        try:
            q = json.loads(line)
            res = host.stop() if q.get("cmd") == "quit" else host.handle(q.get("cmd"), q)
        except Exception as e:  # reported to the caller, which decides what it means
            res = {"ok": False, "error": str(e) or type(e).__name__}
        res.setdefault("ok", True)
        res["id"] = q.get("id")
        res["tookMs"] = int((time.time() - t0) * 1000)
        send(res)
        if q.get("cmd") == "quit":
            return
    host.stop()


if __name__ == "__main__":
    main()
