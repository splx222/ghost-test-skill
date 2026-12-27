// WPF drops its GPU frames when a window is not on the displayed desktop. In software mode it paints
// normally, so ghost-test asks WPF for software mode inside the tested process only.
//   .NET Core / 5+   : loaded through the documented DOTNET_STARTUP_HOOKS variable (StartupHook.Initialize)
//   .NET Framework   : "GhostWpfHook.exe <app.exe> [args]" runs the app with its own folder and config
// No system or user setting is changed.
using System;
using System.IO;
using System.Reflection;

internal class StartupHook
{
    public static void Initialize()
    {
        foreach (Assembly a in AppDomain.CurrentDomain.GetAssemblies()) Apply(a);
        AppDomain.CurrentDomain.AssemblyLoad += delegate(object s, AssemblyLoadEventArgs e) { Apply(e.LoadedAssembly); };
    }

    static void Apply(Assembly a)
    {
        try
        {
            if (a.GetName().Name != "PresentationCore") return;
            Type options = a.GetType("System.Windows.Media.RenderOptions"); PropertyInfo mode = options.GetProperty("ProcessRenderMode");
            mode.SetValue(null, Enum.ToObject(mode.PropertyType, 1), null); // RenderMode.SoftwareOnly
        }
        catch { }
    }
}

public class DomainSetup : MarshalByRefObject { public void Hook() { StartupHook.Initialize(); } }

static class Loader
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length == 0) return 2;
        string exe = Path.GetFullPath(args[0]), self = Assembly.GetExecutingAssembly().Location; string[] rest = new string[args.Length - 1]; Array.Copy(args, 1, rest, 0, rest.Length);
        AppDomainSetup s = new AppDomainSetup(); s.ApplicationBase = Path.GetDirectoryName(exe); if (File.Exists(exe + ".config")) s.ConfigurationFile = exe + ".config";
        AppDomain d = AppDomain.CreateDomain(Path.GetFileName(exe), null, s);
        ((DomainSetup)d.CreateInstanceFromAndUnwrap(self, "DomainSetup")).Hook();
        return d.ExecuteAssembly(exe, rest);
    }
}
