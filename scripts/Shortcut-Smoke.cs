using System;
using System.IO;
using System.Runtime.InteropServices;

internal static class ShortcutSmoke
{
    [STAThread]
    private static void Main(string[] args)
    {
        string desktop = Directory.CreateDirectory(Path.Combine(args[0], "模拟 Desktop")).FullName;
        string oldSite = Directory.CreateDirectory(Path.Combine(args[0], "Old release", "launcher")).FullName;
        string newSite = Directory.CreateDirectory(Path.Combine(args[0], "新版本 with spaces", "launcher")).FullName;
        string oldLauncher = Path.Combine(oldSite, "OpenBotQQLauncher.exe");
        string newLauncher = Path.Combine(newSite, "OpenBotQQLauncher.exe");
        string official = Path.Combine(args[0], "Official folder", "OpenBot.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(official));
        File.Copy(Path.Combine(args[0], "OpenBot.exe"), official);
        string manage = Path.Combine(desktop, "IM 管理中心.lnk");
        string both = Path.Combine(desktop, "OpenBot（含 QQ 桥接）.lnk");
        string legacy = Path.Combine(desktop, "QQ 桥接管理.lnk");
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
        try
        {
            ShortcutInstaller.Install(desktop, oldLauncher, null);
            Check(shell, manage, oldLauncher, "--manage");
            if (File.Exists(both)) throw new Exception("Unexpected official shortcut.");
            Write(shell, both, Path.Combine(args[0], "Start-OpenBot-QQ.cmd"), "\"" + official + "\"");
            Write(shell, legacy, Path.Combine(args[0], "node.exe"), "\"" + Path.Combine(args[0], "独立桥接", "manager", "server.mjs") + "\"");
            File.SetAttributes(legacy, File.GetAttributes(legacy) | FileAttributes.Hidden);
            ShortcutInstaller.Install(desktop, newLauncher, null);
            Check(shell, both, newLauncher, "--both \"" + official + "\"");
            ShortcutInstaller.Install(desktop, newLauncher, official);
            ShortcutInstaller.Install(desktop, newLauncher, official);
            Check(shell, manage, newLauncher, "--manage");
            Check(shell, legacy, newLauncher, "--manage");
            Check(shell, both, newLauncher, "--both \"" + official + "\"");
            if ((File.GetAttributes(legacy) & FileAttributes.Hidden) == 0) throw new Exception("The legacy link became visible.");
            File.Delete(both);
            Write(shell, both, Path.Combine(args[0], "unrelated.exe"), "");
            try
            {
                ShortcutInstaller.Install(desktop, oldLauncher, official);
                throw new Exception("An unrelated link was not rejected.");
            }
            catch (IOException) { }
            Check(shell, manage, newLauncher, "--manage");
            Check(shell, both, Path.Combine(args[0], "unrelated.exe"), "");
        }
        finally { Marshal.FinalReleaseComObject(shell); }
        Console.WriteLine("Fresh install, optional OpenBot, legacy migration, relocation, repeat install and collision protection verified.");
    }

    private static void Write(dynamic shell, string path, string target, string argv)
    {
        dynamic link = shell.CreateShortcut(path);
        try { link.TargetPath = target; link.Arguments = argv; link.Save(); }
        finally { Marshal.FinalReleaseComObject(link); }
    }

    private static void Check(dynamic shell, string path, string target, string argv)
    {
        dynamic link = shell.CreateShortcut(path);
        try
        {
            if (link.TargetPath != target || link.Arguments != argv) throw new Exception("Shortcut target or arguments do not match.");
        }
        finally { Marshal.FinalReleaseComObject(link); }
    }
}
