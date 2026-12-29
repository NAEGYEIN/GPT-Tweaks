using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace GptTweaks.Windows;

internal static class Native
{
    internal const int HotkeyMessage = 0x0312;
    internal const uint MOD_ALT = 1, MOD_CONTROL = 2, MOD_SHIFT = 4, MOD_NOREPEAT = 0x4000;
    internal const uint EventSystemForeground = 3, WineventOutOfContext = 0, WineventSkipOwnProcess = 2;

    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool RegisterHotKey(nint window, int id, uint modifiers, uint virtualKey);
    [DllImport("user32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool UnregisterHotKey(nint window, int id);
    [DllImport("user32.dll")]
    internal static extern nint GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(nint window, out uint processId);
    [DllImport("user32.dll", SetLastError = true)]
    internal static extern nint SetWinEventHook(uint min, uint max, nint module, WinEventDelegate callback,
        uint process, uint thread, uint flags);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)]
    internal static extern bool UnhookWinEvent(nint hook);
    private static readonly int CurrentSession = ReadCurrentSession();
    private static int ReadCurrentSession()
    {
        using var own = Process.GetCurrentProcess();
        return own.SessionId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetPackageFamilyName(SafeProcessHandle process, ref uint length, StringBuilder familyName);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetPackageFullName(SafeProcessHandle process, ref uint length, StringBuilder fullName);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder name, ref uint length);

    internal delegate void WinEventDelegate(nint hook, uint @event, nint window, int obj, int child, uint eventThread, uint time);

    internal static AppWindow? VerifiedForeground()
    {
        nint hwnd = GetForegroundWindow();
        if (hwnd == 0 || GetWindowThreadProcessId(hwnd, out uint pid) == 0 || pid == Environment.ProcessId)
            return null;
        try
        {
            using var process = Process.GetProcessById(checked((int)pid));
            if (process.SessionId != CurrentSession)
                return null;
            using var handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (handle.IsInvalid) return null;
            var family = new StringBuilder(256);
            uint length = (uint)family.Capacity;
            if (GetPackageFamilyName(handle, ref length, family) != 0 ||
                !family.ToString().Equals("OpenAI.Codex_2p2nqsd0c76g0", StringComparison.OrdinalIgnoreCase))
                return null;
            var executable = new StringBuilder(4096);
            length = (uint)executable.Capacity;
            if (!QueryFullProcessImageName(handle, 0, executable, ref length) ||
                !System.IO.Path.GetFileName(executable.ToString()).Equals("ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
                return null;
            var package = new StringBuilder(512);
            length = (uint)package.Capacity;
            if (GetPackageFullName(handle, ref length, package) != 0 || hwnd != GetForegroundWindow())
                return null;
            return new(hwnd, pid, package.ToString());
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }
}

internal readonly record struct AppWindow(nint Handle, uint Pid, string Package);
