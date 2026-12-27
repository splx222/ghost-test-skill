// Small WinForms app used as a fixture: button, text box, checkbox, menu shortcut, dialog, sound, crash.
using System; using System.Drawing; using System.IO; using System.Media; using System.Windows.Forms;
static class P { [STAThread] static void Main(string[] a) { Application.EnableVisualStyles(); Application.Run(new F(a)); } }
class F : Form {
  TextBox name = new TextBox(); Label outp = new Label(); CheckBox cb = new CheckBox(); ComboBox combo = new ComboBox(); Panel pad = new Panel(); int n;
  public F(string[] a) {
    Text = "Ghost Fixture"; ClientSize = new Size(520, 360); KeyPreview = true;
    name.Name = "nameBox"; name.AccessibleName = "Name"; name.SetBounds(20, 20, 200, 24);
    Button b = new Button(); b.Name = "greet"; b.Text = "Greet"; b.SetBounds(230, 18, 90, 28); b.Click += delegate { n++; outp.Text = "Hello " + name.Text + " #" + n; Console.WriteLine(outp.Text); };
    Button d = new Button(); d.Text = "Dialog"; d.SetBounds(330, 18, 90, 28); d.Click += delegate { MessageBox.Show("Something broke", "Oops"); outp.Text = "dialog closed"; };
    Button c = new Button(); c.Text = "Crash"; c.SetBounds(430, 18, 80, 28); c.Click += delegate { Environment.FailFast("boom"); };
    Button s = new Button(); s.Text = "Sound"; s.SetBounds(20, 90, 90, 28); s.Click += delegate { Play(0.001); };
    Button cp = new Button(); cp.Text = "Copy"; cp.SetBounds(120, 90, 90, 28); cp.Click += delegate { try { Clipboard.SetText("GHOST-LEAK"); outp.Text = "copied"; } catch (Exception e) { outp.Text = "copy blocked: " + e.GetType().Name; } };
    Button web = new Button(); web.Text = "Web"; web.SetBounds(220, 90, 90, 28); web.Click += delegate { System.Diagnostics.Process.Start("https://example.invalid/ghost"); outp.Text = "web"; };
    Button hang = new Button(); hang.Text = "Hang"; hang.SetBounds(320, 90, 90, 28); hang.Click += delegate { System.Threading.Thread.Sleep(8000); };
    cb.Text = "Agree"; cb.SetBounds(20, 55, 90, 24); combo.Name = "color"; combo.DropDownStyle = ComboBoxStyle.DropDownList; combo.Items.AddRange(new object[]{"Red","Green","Blue"}); combo.SetBounds(120, 55, 100, 24);
    outp.Name = "out"; outp.SetBounds(20, 130, 480, 24); outp.Text = "ready";
    pad.SetBounds(20, 170, 480, 170); pad.BackColor = Color.SteelBlue; pad.MouseDown += delegate(object o, MouseEventArgs e) { outp.Text = "pad " + e.Button + " " + e.X + "," + e.Y; }; pad.MouseUp += delegate(object o, MouseEventArgs e) { outp.Text += " up " + e.X + "," + e.Y; };
    KeyDown += delegate(object o, KeyEventArgs e) { if (e.Control && e.KeyCode == Keys.S) { outp.Text = "saved via ctrl+s"; e.SuppressKeyPress = true; } };
    Controls.AddRange(new Control[]{ name, b, d, c, s, cp, web, hang, cb, combo, outp, pad });
    if (Array.IndexOf(a, "--autosound") >= 0) Play(0.001);
    if (Array.IndexOf(a, "--steal") >= 0) { Timer t = new Timer(); t.Interval = 100; t.Tick += delegate { TopMost = true; Activate(); BringToFront(); }; t.Start(); }
  }
  static SoundPlayer keep;
  static void Play(double amp) { int sr = 44100, sec = 3; MemoryStream m = new MemoryStream(); BinaryWriter w = new BinaryWriter(m); int len = sr * sec * 2;
    w.Write(new char[]{'R','I','F','F'}); w.Write(36 + len); w.Write(new char[]{'W','A','V','E','f','m','t',' '}); w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(sr); w.Write(sr * 2); w.Write((short)2); w.Write((short)16); w.Write(new char[]{'d','a','t','a'}); w.Write(len);
    for (int i = 0; i < sr * sec; i++) w.Write((short)(amp * 32767 * Math.Sin(i * 2 * Math.PI * 440 / sr))); m.Position = 0; keep = new SoundPlayer(m); keep.Play(); }
}
