using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class ShortcutInstaller
{
    private const string Marker = "XGCC666/openbot-qq-bridge";
    private const string Both = "OpenBot（含 QQ 桥接）.lnk";
    private const string Manage = "IM 管理中心.lnk";
    private const string Legacy = "QQ 桥接管理.lnk";

    internal static int Prompt()
    {
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string official = RegisteredOpenBot();
        using (var picker = new OpenFileDialog { Title = "为一键启动选择官方 OpenBot.exe（取消则只创建管理入口）", Filter = "OpenBot.exe|OpenBot.exe", CheckFileExists = true, Multiselect = false })
        {
            if (official != null) picker.InitialDirectory = Path.GetDirectoryName(official);
            if (picker.ShowDialog() == DialogResult.OK)
            {
                if (!IsOpenBotExecutable(picker.FileName)) return StartBridge.Error("请选择官方安装目录中的 OpenBot.exe。");
                official = picker.FileName;
            }
            else official = null;
        }
        bool update = MessageBox.Show("将在当前 Windows 用户的桌面创建或更新桥接快捷方式。正在运行的桥接不会重启。是否继续？",
            "IM 管理中心", MessageBoxButtons.OKCancel, MessageBoxIcon.Question) == DialogResult.OK;
        if (!update) return 0;
        try { Install(desktop, Application.ExecutablePath, official); }
        catch (IOException) { return StartBridge.Error("未能写入快捷方式；也可能有同名的其他快捷方式。请检查桌面目录和权限。"); }
        MessageBox.Show("桌面入口已就绪。如有旧桥接，正常停止后再从新入口启动，才能看到新版页面。",
            "IM 管理中心", MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 0;
    }

    private static string RegisteredOpenBot()
    {
        using (var key = Registry.ClassesRoot.OpenSubKey(@"openbot\shell\open\command"))
        {
            string command = key == null ? null : key.GetValue(null) as string;
            var match = Regex.Match(command ?? "", "^\"([^\"]+\\.exe)\"", RegexOptions.IgnoreCase);
            return match.Success && IsOpenBotExecutable(match.Groups[1].Value) ? match.Groups[1].Value : null;
        }
    }

    private static bool IsOpenBotExecutable(string path)
    {
        return Path.IsPathRooted(path) && File.Exists(path) && Path.GetFileName(path).Equals("OpenBot.exe", StringComparison.OrdinalIgnoreCase)
            && string.Equals(FileVersionInfo.GetVersionInfo(path).ProductName, "OpenBot", StringComparison.OrdinalIgnoreCase);
    }

    internal static void Install(string desktop, string launcher, string official)
    {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell", true));
        try
        {
            string manage = Path.Combine(desktop, Manage);
            string both = Path.Combine(desktop, Both);
            string legacy = Path.Combine(desktop, Legacy);
            CheckExisting(shell, manage, Manage);
            if (official != null) CheckExisting(shell, both, Both);
            bool updateLegacy = File.Exists(legacy) && IsBridgeShortcut(shell, legacy, Legacy);
            string oneClick = official ?? ExistingOfficial(shell, both);
            Save(shell, manage, launcher, "--manage", launcher);
            if (oneClick != null) Save(shell, both, launcher, "--both \"" + oneClick + "\"", oneClick);
            if (updateLegacy) Save(shell, legacy, launcher, "--manage", launcher);
        }
        finally { Marshal.FinalReleaseComObject(shell); }
    }

    private static string ExistingOfficial(dynamic shell, string path)
    {
        if (!File.Exists(path) || !IsBridgeShortcut(shell, path, Both)) return null;
        dynamic shortcut = shell.CreateShortcut(path);
        try
        {
            var match = Regex.Match((string)shortcut.Arguments, "^(?:--both )?\"([^\"]+)\"$");
            return match.Success && IsOpenBotExecutable(match.Groups[1].Value) ? match.Groups[1].Value : null;
        }
        finally { Marshal.FinalReleaseComObject(shortcut); }
    }

    private static void CheckExisting(dynamic shell, string path, string name)
    {
        if (File.Exists(path) && !IsBridgeShortcut(shell, path, name)) throw new IOException("Unrelated shortcut exists.");
    }

    private static bool IsBridgeShortcut(dynamic shell, string path, string name)
    {
        dynamic shortcut = shell.CreateShortcut(path);
        try
        {
            string target = shortcut.TargetPath;
            string argv = shortcut.Arguments;
            if (string.Equals((string)shortcut.Description, Marker, StringComparison.Ordinal)) return true;
            string executable = Path.GetFileName(target);
            if (executable.Equals("OpenBotQQLauncher.exe", StringComparison.OrdinalIgnoreCase))
            {
                string folder = Path.GetDirectoryName(target);
                return folder != null && string.Equals(Path.GetFileName(folder), "launcher", StringComparison.OrdinalIgnoreCase)
                    && (name == Both ? argv.StartsWith("--both ", StringComparison.Ordinal) : argv == "--manage");
            }
            if (name == Both) return executable.Equals("Start-OpenBot-QQ.cmd", StringComparison.OrdinalIgnoreCase);
            return name == Legacy && executable.Equals("node.exe", StringComparison.OrdinalIgnoreCase)
                && argv.Trim('"').EndsWith(@"\独立桥接\manager\server.mjs", StringComparison.OrdinalIgnoreCase);
        }
        finally { Marshal.FinalReleaseComObject(shortcut); }
    }

    private static void Save(dynamic shell, string path, string launcher, string args, string icon)
    {
        bool hidden = File.Exists(path) && (File.GetAttributes(path) & FileAttributes.Hidden) != 0;
        string temporary = Path.Combine(Path.GetDirectoryName(path), Guid.NewGuid().ToString("N") + ".lnk");
        try
        {
            dynamic shortcut = shell.CreateShortcut(temporary);
            try
            {
                shortcut.TargetPath = launcher;
                shortcut.Arguments = args;
                shortcut.WorkingDirectory = Path.GetDirectoryName(launcher);
                shortcut.IconLocation = icon + ",0";
                shortcut.Description = Marker;
                shortcut.Save();
            }
            finally { Marshal.FinalReleaseComObject(shortcut); }
            if (File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
            if (hidden) File.SetAttributes(path, File.GetAttributes(path) | FileAttributes.Hidden);
        }
        finally { File.Delete(temporary); }
    }
}
