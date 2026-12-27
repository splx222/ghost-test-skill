// A tiny moddable game used to test "ghost-test test <mod>". It has a harmless bug of its own, writes a save
// file on every start, and loads each folder in Mods that contains mod.txt.
using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

class ModGame : Form
{
    static string log;
    static void Log(string s) { File.AppendAllText(log, s + "\r\n"); }

    [STAThread]
    static void Main(string[] args)
    {
        string home = AppDomain.CurrentDomain.BaseDirectory, mods = Path.Combine(home, "Mods");
        for (int i = 0; i + 1 < args.Length; i++) if (args[i] == "--mods-path") mods = args[i + 1];
        log = Path.Combine(home, "game.log"); File.WriteAllText(log, "ModGame started " + DateTime.Now + "\r\n");
        Log("[Error  :  Core] sound bank " + Environment.TickCount + " is missing"); // the game's own bug
        Directory.CreateDirectory(Path.Combine(home, "saves")); File.WriteAllText(Path.Combine(home, "saves", "slot1.sav"), "overwritten by the game");
        File.WriteAllText(Path.Combine(home, "saves", "autosave.sav"), "new");
        ModGame g = new ModGame(); g.Text = "ModGame"; g.ClientSize = new Size(500, 260); g.Font = new Font("Segoe UI", 14);
        int y = 20; Label title = new Label(); title.Text = "Main Menu"; title.AutoSize = true; title.Location = new Point(20, y); g.Controls.Add(title);
        if (Directory.Exists(mods)) foreach (string d in Directory.GetDirectories(mods))
        {
            string f = Path.Combine(d, "mod.txt"); if (!File.Exists(f)) continue; string body = File.ReadAllText(f).Trim(), name = Path.GetFileName(d);
            if (body.Contains("boom")) { Log("[Error  : Loader] NullReferenceException while loading " + name); continue; }
            Log("[Info   : Loader] Loaded " + name); y += 40; Label l = new Label(); l.Text = body; l.AutoSize = true; l.Location = new Point(20, y); g.Controls.Add(l);
        }
        Application.Run(g);
    }
}
