using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class StartBridge
{
    private const string Title = "IM 管理中心";

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        try
        {
            if (args.Length == 1 && args[0] == "--install") return ShortcutInstaller.Prompt();
            bool both = args.Length == 2 && args[0] == "--both";
            bool manage = args.Length == 1 && args[0] == "--manage";
            if (!both && !manage) return Error("请从桌面的 OpenBot（含 QQ 桥接）或 IM 管理中心启动。");

            string root = AppDomain.CurrentDomain.BaseDirectory;
            string node = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            string worker = Path.Combine(root, "background.mjs");
            if (!File.Exists(node) || !File.Exists(worker)) return Error("找不到 Node.js 或桥接启动文件。请检查安装路径。");

            if (both)
            {
                string official = args[1];
                if (!Path.IsPathRooted(official) || !File.Exists(official)) return Error("找不到官方 OpenBot。请检查快捷方式中的路径。");
                Process.Start(new ProcessStartInfo(official) { UseShellExecute = true, WorkingDirectory = Path.GetDirectoryName(official) });
            }

            var workerStart = new ProcessStartInfo(node, "\"" + worker + "\" " + (manage ? "manage" : "start"))
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                WorkingDirectory = root
            };
            using (var child = Process.Start(workerStart))
            {
                try
                {
                    child.BeginErrorReadLine();
                    Task<string> ready = child.StandardOutput.ReadLineAsync();
                    if (!ready.Wait(TimeSpan.FromSeconds(45)))
                    {
                        child.StandardInput.Close();
                        return Error("QQ 桥接启动超时，请稍后重试。");
                    }
                    switch (ready.Result)
                    {
                        case "REUSED": return 0;
                        case "OPEN_FAILED": return Error("未能打开 IM 管理中心。请确认桥接仍在运行、默认浏览器可用，再重试。");
                        case "OWNED_OPEN_FAILED":
                            Error("QQ 桥接已启动，但未能打开管理页。请检查默认浏览器后重试。");
                            break;
                        case "OWNED": break;
                        default: return Error("QQ 桥接未能启动。请检查 Node.js 24、桥接文件和当前 Windows 用户的资料目录。");
                    }
                    using (var tray = new BridgeTray(child)) Application.Run(tray);
                }
                finally { child.StandardInput.Close(); }
            }
            return 0;
        }
        catch (Exception)
        {
            return Error("启动失败。请检查快捷方式、官方 OpenBot 和桥接安装路径。");
        }
    }

    internal static int Error(string text)
    {
        MessageBox.Show(text, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return 1;
    }

    private sealed class BridgeTray : ApplicationContext
    {
        private readonly Process child;
        private readonly NotifyIcon icon;
        private readonly ContextMenuStrip menu;
        private readonly Timer timer;
        private readonly ToolStripMenuItem stop;
        private bool stopping;

        internal BridgeTray(Process child)
        {
            this.child = child;
            menu = new ContextMenuStrip();
            menu.Items.Add("打开 IM 管理中心", null, (sender, args) => OpenManager());
            stop = new ToolStripMenuItem("停止 QQ 桥接", null, (sender, args) => StopBridge());
            menu.Items.Add(stop);
            icon = new NotifyIcon { Icon = SystemIcons.Application, Text = "IM 管理中心 · QQ 桥接", ContextMenuStrip = menu, Visible = true };
            icon.DoubleClick += (sender, args) => OpenManager();
            timer = new Timer { Interval = 500 };
            timer.Tick += (sender, args) =>
            {
                if (!child.HasExited) return;
                timer.Stop();
                icon.Visible = false;
                ExitThread();
                if (!stopping || child.ExitCode != 0) Error("QQ 桥接已退出。需要时可从桌面重新启动。");
            };
            timer.Start();
        }

        private static void OpenManager()
        {
            try { Process.Start(Application.ExecutablePath, "--manage"); }
            catch (Exception) { Error("无法打开管理入口。请从桌面重新启动。"); }
        }

        private void StopBridge()
        {
            if (stopping || child.HasExited) return;
            if (MessageBox.Show("停止后 QQ 不再转发消息，已交给 OpenBot 的工作可能继续。确定停止？",
                Title, MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            stopping = true;
            stop.Enabled = false;
            try { child.StandardInput.Close(); }
            catch (IOException)
            {
                stopping = false;
                stop.Enabled = true;
                Error("未能发出停止请求。请确认桥接当前状态。");
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                timer.Dispose();
                icon.Dispose();
                menu.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
