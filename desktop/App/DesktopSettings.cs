using System.IO;
using System.Text.Json;

namespace GptTweaks.Windows;

internal sealed record DesktopSettings(bool ClipboardHotkey = false, bool Dictation = false)
{
    private record Storage(int Schema, bool ClipboardHotkey, bool Dictation);
    private static readonly string DirectoryPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GPT-Tweaks", "Desktop");
    private static readonly string FilePath = Path.Combine(DirectoryPath, "settings.json");

    internal static DesktopSettings Load()
    {
        try
        {
            if (!File.Exists(FilePath) || new FileInfo(FilePath).Length > 8192) return new();
            return JsonSerializer.Deserialize<Storage>(File.ReadAllText(FilePath)) is { Schema: 1 } result
                ? new(result.ClipboardHotkey, result.Dictation) : new();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
        {
            return new();
        }
    }

    internal static void Save(DesktopSettings current)
    {
        Directory.CreateDirectory(DirectoryPath);
        string temp = Path.Combine(DirectoryPath, $"settings-{Guid.NewGuid():N}.tmp");
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(output, new Storage(1, current.ClipboardHotkey, current.Dictation));
                output.Flush(flushToDisk: true);
            }
            File.Move(temp, FilePath, overwrite: true);
        }
        finally
        {
            if (File.Exists(temp))
            {
                try { File.Delete(temp); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }
}
