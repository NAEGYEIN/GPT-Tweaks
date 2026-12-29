using System.Reflection;
using System.Windows.Forms;

namespace GptTweaks.Windows;

internal static class Program
{
    internal static string Version => typeof(Program).Assembly
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion.Split('+')[0] ?? "0.10.0";

    [STAThread]
    private static void Main()
    {
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        // One UIA controller/hotkey owner per interactive Windows session.
        using var singleInstance = new Mutex(false, "Local\\GPT-Tweaks-Desktop-7E0D210F");
        bool owns;
        try { owns = singleInstance.WaitOne(0); }
        catch (AbandonedMutexException) { owns = true; }
        if (!owns)
        {
            MessageBox.Show("이미 실행 중입니다. 작업 표시줄 알림 영역에서 GPT Tweaks를 여세요.",
                "GPT Tweaks", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }
        try { Application.Run(new MainForm()); }
        finally { singleInstance.ReleaseMutex(); }
    }
}
