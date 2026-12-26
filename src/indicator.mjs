import { spawn } from "node:child_process";

/**
 * Spawns a tiny, click-through, non-focus-stealing corner badge across OSes
 * while ghost-test is active, and terminates it automatically when done.
 *
 * - Windows: WinForms with WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_TRANSPARENT
 * - macOS: JXA (`osascript -l JavaScript`) native Cocoa non-activating, click-through NSPanel
 * - Linux: Python 3 + Tkinter override-redirect topmost pill (when DISPLAY/WAYLAND_DISPLAY is set)
 */
export function startCornerIndicator({ label = "GHOST-TEST ACTIVE · muted", enabled = true } = {}) {
  if (!enabled) {
    return {
      active: false,
      platform: process.platform,
      mode: "disabled",
      stop: () => {},
    };
  }

  const safeLabel = String(label).slice(0, 48);

  if (process.platform === "darwin") {
    const jsLabel = JSON.stringify(safeLabel);
    const jxaScript = `
ObjC.import('Cocoa');
const app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyProhibited);

const screen = $.NSScreen.mainScreen.visibleFrame;
const w = 250, h = 30;
const rect = $.NSMakeRect(
  screen.origin.x + screen.size.width - w - 14,
  screen.origin.y + screen.size.height - h - 14,
  w,
  h
);
const style = (1 << 7) | 0; // NSWindowStyleMaskNonactivatingPanel | NSWindowStyleMaskBorderless
const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
  rect,
  style,
  $.NSBackingStoreBuffered,
  false
);
panel.setLevel($.NSFloatingWindowLevel);
panel.setOpaque(false);
panel.setAlphaValue(0.88);
panel.setIgnoresMouseEvents(true);
panel.setHidesOnDeactivate(false);
panel.setCollectionBehavior((1 << 0) | (1 << 4)); // CanJoinAllSpaces | Stationary
panel.setBackgroundColor($.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.07, 0.086, 0.11, 1.0));

const text = $.NSTextField.labelWithString($("● " + ${jsLabel}));
text.setTextColor($.NSColor.colorWithCalibratedRedGreenBlueAlpha(0.9, 0.94, 0.92, 1.0));
text.setFont($.NSFont.boldSystemFontOfSize(11));
text.setFrame($.NSMakeRect(10, 6, w - 20, 18));
panel.contentView.addSubview(text);
panel.orderFrontRegardless;

// Auto-exit safety timeout (5 min)
$.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(300.0, false, function() {
  app.terminate(null);
});
app.run;
`;
    let child = null;
    try {
      child = spawn("osascript", ["-l", "JavaScript", "-e", jxaScript], {
        stdio: "ignore",
        detached: false,
      });
      child.unref?.();
      child.on("error", () => {});
    } catch {
      child = null;
    }
    return {
      active: Boolean(child && child.pid),
      pid: child?.pid ?? null,
      platform: "darwin",
      mode: "macos-jxa-nspanel",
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
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      return {
        active: false,
        platform: "linux",
        mode: "no-display",
        stop: () => {},
      };
    }
    const pyLabel = JSON.stringify(safeLabel);
    const pyScript = `
import sys
try:
    import tkinter as tk
except Exception:
    sys.exit(0)
root = tk.Tk()
root.overrideredirect(True)
root.attributes("-topmost", True)
try:
    root.attributes("-alpha", 0.88)
except Exception:
    pass
root.configure(bg="#12161c")
w, h = 250, 30
sw = root.winfo_screenwidth()
root.geometry(f"{w}x{h}+{max(0, sw - w - 14)}+14")
lbl = tk.Label(root, text="● " + ${pyLabel}, fg="#e6f0eb", bg="#12161c", font=("Sans", 9, "bold"), anchor="w", padx=10)
lbl.pack(fill="both", expand=True)
root.after(300000, root.destroy)
root.mainloop()
`;
    let child = null;
    try {
      child = spawn("python3", ["-c", pyScript], {
        stdio: "ignore",
        detached: false,
      });
      child.unref?.();
      child.on("error", () => {});
    } catch {
      child = null;
    }
    return {
      active: Boolean(child && child.pid),
      pid: child?.pid ?? null,
      platform: "linux",
      mode: "linux-tkinter-overlay",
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

  if (process.platform !== "win32") {
    return {
      active: false,
      platform: process.platform,
      mode: "unsupported-platform",
      stop: () => {},
    };
  }

  const psLabel = safeLabel.replace(/'/g, "''");

  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class GhostPillForm : Form {
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WS_EX_TOOLWINDOW = 0x00000080;
    private const int WS_EX_TOPMOST = 0x00000008;
    private const int WS_EX_TRANSPARENT = 0x00000020;

    protected override bool ShowWithoutActivation {
        get { return true; }
    }

    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_TRANSPARENT;
            return cp;
        }
    }
}
"@ -ReferencedAssemblies System.Windows.Forms,System.Drawing

$form = New-Object GhostPillForm
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.BackColor = [System.Drawing.Color]::FromArgb(18, 22, 28)
$form.ForeColor = [System.Drawing.Color]::FromArgb(230, 240, 235)
$form.Opacity = 0.88
$form.TopMost = $true
$form.ShowInTaskbar = $false
$form.Height = 30
$form.Width = 250

$dot = New-Object System.Windows.Forms.Label
$dot.Text = [char]0x25CF
$dot.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
$dot.ForeColor = [System.Drawing.Color]::FromArgb(52, 211, 153)
$dot.Location = New-Object System.Drawing.Point(10, 5)
$dot.AutoSize = $true
$form.Controls.Add($dot)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = '${psLabel}'
$lbl.Font = New-Object System.Drawing.Font('Segoe UI', 8.5, [System.Drawing.FontStyle]::Bold)
$lbl.ForeColor = [System.Drawing.Color]::FromArgb(230, 240, 235)
$lbl.Location = New-Object System.Drawing.Point(28, 7)
$lbl.AutoSize = $true
$form.Controls.Add($lbl)

$screen = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($screen.Right - $form.Width - 14), ($screen.Top + 14))

# Safety auto-exit timer (5 min max) in case parent dies unexpectedly
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 300000
$timer.Add_Tick({ $form.Close() })
$timer.Start()

[System.Windows.Forms.Application]::Run($form)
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
    platform: process.platform,
    stop: () => {
      if (!child) return;
      try {
        if (!child.killed) {
          child.kill("SIGTERM");
        }
      } catch {
        // ignore
      }
      child = null;
    },
  };
}
