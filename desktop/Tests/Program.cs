using System.Buffers.Binary;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using GptTweaks.Core;

int passed = 0;
using var temp = new TestDirectory();

await Run("original ZIP stores bytes and preserves order, including duplicate names", async () =>
{
    string a = temp.Input("a/그림.png", [137, 80, 78, 71, 1]);
    string b = temp.Input("b/그림.png", [255, 216, 1, 4]);
    string output = temp.PathTo("original.zip");
    LocalResult result = await LocalFiles.WriteZipAsync(output, [a, b], split: false);
    Require(result.Originals == 2 && result.Slices == 0 && result.Bytes == new FileInfo(output).Length);
    var zip = File.ReadAllBytes(output);
    Require(BinaryPrimitives.ReadUInt16LittleEndian(zip.AsSpan(8, 2)) == 0, "first ZIP member is not STORE");
    using var file = ZipFile.OpenRead(output);
    Require(file.Entries.Select(e => e.FullName).SequenceEqual(["그림.png", "그림-2.png"]));
    SameBytes(file.Entries[0], File.ReadAllBytes(a));
    SameBytes(file.Entries[1], File.ReadAllBytes(b));
});

await Run("text writes UTF-8 without adding a BOM or changing line endings", async () =>
{
    string output = temp.PathTo("saved.txt");
    const string text = " 첫 줄\r\n둘째 줄\n\t😄 ";
    await LocalFiles.WriteTextAsync(output, text);
    Require(File.ReadAllBytes(output).SequenceEqual(Encoding.UTF8.GetBytes(text)));
});

await Run("split keeps original SHA and normalized full-width ordered coordinates", async () =>
{
    string input = temp.Input("tall.png", PngHeader(690, 2000));
    string output = temp.PathTo("tall.zip");
    var codec = new FixtureCodec();
    LocalResult result = await LocalFiles.WriteZipAsync(output, [input], split: true, codec);
    Require(result.Slices == 2 && codec.Opens == 1);
    using var file = ZipFile.OpenRead(output);
    SameBytes(file.GetEntry("original/tall.png")!, File.ReadAllBytes(input));
    Require(file.Entries.Select(e => e.FullName).SequenceEqual([
        "original/tall.png", "tiles/0001/001.png", "tiles/0001/002.png", "manifest.json"]));
    using var json = JsonDocument.Parse(file.GetEntry("manifest.json")!.Open());
    Require(json.RootElement.GetProperty("mode").GetString() == "split" && json.RootElement.GetProperty("version").GetInt32() == 1);
    var image = json.RootElement.GetProperty("files")[0];
    Require(image.GetProperty("original").GetString() == "original/tall.png");
    Require(image.GetProperty("sha256").GetString() == Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(input))));
    var tiles = image.GetProperty("tiles");
    Require(tiles[0].GetProperty("x").GetInt32() == 0 && tiles[0].GetProperty("y").GetInt32() == 0);
    Require(tiles[0].GetProperty("width").GetInt32() == 690 && tiles[0].GetProperty("height").GetInt32() == 1533);
    Require(tiles[1].GetProperty("y").GetInt32() == 1533 && tiles[1].GetProperty("height").GetInt32() == 467);
    Require(tiles[1].GetProperty("path").GetString() == "tiles/0001/002.png");
});

await Run("width and aspect boundaries do not change original ZIP behavior", async () =>
{
    Require(!LocalFiles.IsLongImage(689, 2000));
    Require(!LocalFiles.IsLongImage(690, 1533));
    Require(LocalFiles.IsLongImage(690, 1534));
    Require(LocalFiles.TileHeight(1000) == 2048);
    string source = temp.Input("short.png", PngHeader(689, 2000));
    string output = temp.PathTo("not-created.zip");
    await Reject<InvalidDataException>(() => LocalFiles.WriteZipAsync(output, [source], true, new FixtureCodec()));
    Require(!File.Exists(output) && !temp.HasPartial());
});

await Run("decode bound precedes codec call and never publishes a partial", async () =>
{
    string source = temp.Input("huge.png", PngHeader(4000, 12000));
    string output = temp.PathTo("huge.zip");
    var codec = new FixtureCodec();
    await Reject<InvalidDataException>(() => LocalFiles.WriteZipAsync(output, [source], true, codec));
    Require(codec.Opens == 0 && !File.Exists(output) && !temp.HasPartial());
});

await Run("a malformed PNG or JPEG fails split without affecting the user source", async () =>
{
    string broken = temp.Input("broken.jpg", [255, 216, 255, 192, 0, 7, 8, 0]);
    string output = temp.PathTo("broken.zip");
    await Reject<InvalidDataException>(() => LocalFiles.WriteZipAsync(output, [broken], true, new FixtureCodec()));
    Require(!File.Exists(output) && !temp.HasPartial() && new FileInfo(broken).Length == 8);
});

await Run("during-job cancellation removes the temporary output", async () =>
{
    using var stop = new CancellationTokenSource();
    string source = temp.Input("cancel.png", PngHeader(690, 2000));
    string output = temp.PathTo("cancel.zip");
    await Reject<OperationCanceledException>(() => LocalFiles.WriteZipAsync(output, [source], true,
        new FixtureCodec(stop.Cancel), stop.Token));
    Require(!File.Exists(output) && !temp.HasPartial() && File.Exists(source));
});

await Run("existing output including the original cannot be overwritten", async () =>
{
    string path = temp.Input("same.txt", [1, 2, 3, 4]);
    await Reject<IOException>(() => LocalFiles.WriteTextAsync(path, "new"));
    Require(File.ReadAllBytes(path).SequenceEqual(new byte[] { 1, 2, 3, 4 }));
});

await Run("JPEG SOF is parsed and EXIF orientation coordinate maps are bijective", () =>
{
    using var stream = new MemoryStream([255, 216, 255, 192, 0, 8, 8, 7, 208, 2, 178, 1, 255, 217]);
    Require(ImageHeaders.TryRead(stream) == new RawImageSize(690, 2000));
    for (int orientation = 1; orientation <= 8; orientation++)
    {
        var geometry = new OrientedGeometry(3, 2, orientation);
        var all = new HashSet<(int, int)>();
        for (int y = 0; y < geometry.Height; y++)
        for (int x = 0; x < geometry.Width; x++)
        {
            var (rx, ry) = geometry.ToRaw(x, y);
            Require(rx is >= 0 and < 3 && ry is >= 0 and < 2 && all.Add((rx, ry)));
        }
    }
    Require(new OrientedGeometry(3, 2, 6).ToRaw(1, 2) == (2, 0));
    Require(new OrientedGeometry(3, 2, 8).ToRaw(1, 2) == (0, 1));
    return Task.CompletedTask;
});

var hidden = new DictationObservation(true, true, true, true, "recording-A", "show-A",
    true, true, TextPresentation.Hidden);
var idle = hidden with
{
    Recording = false, RecordingId = null, TargetId = null, Callable = false, Presentation = TextPresentation.Unknown
};

await Run("dictation will not arm from an unverified profile or attach mid-recording", () =>
{
    var control = new DictationSession();
    Require(control.Observe(hidden) == DictationDecision.DoNothing);
    Require(control.Observe(idle with { CapabilityVerified = false }) == DictationDecision.DoNothing);
    Require(control.Observe(hidden) == DictationDecision.DoNothing);
    Require(control.Observe(idle) == DictationDecision.DoNothing);
    Require(control.Observe(hidden with { CapabilityVerified = false }) == DictationDecision.DoNothing);
    Require(!control.TryBegin(hidden));
    return Task.CompletedTask;
});

await Run("dictation rejects wrong focus, identity, missing controls and unknown state", () =>
{
    foreach (var observation in new[] { hidden with { TargetForeground = false }, hidden with { IdentityVerified = false },
        hidden with { Callable = false }, hidden with { UniqueTarget = false }, hidden with { RecordingId = null },
        hidden with { TargetId = null }, hidden with { Presentation = TextPresentation.Unknown } })
    {
        var control = new DictationSession();
        Require(control.Observe(idle) == DictationDecision.DoNothing);
        Require(control.Observe(observation) == DictationDecision.DoNothing);
        Require(!control.TryBegin(hidden));
    }
    return Task.CompletedTask;
});

await Run("dictation requires matching fresh target and consumes a rejected offer", () =>
{
    foreach (var fresh in new[] { hidden with { TargetId = "replaced" }, hidden with { RecordingId = "new-owner" },
        hidden with { Presentation = TextPresentation.Visible }, hidden with { TargetForeground = false },
        hidden with { UniqueTarget = false }, idle })
    {
        var control = new DictationSession();
        control.Observe(idle);
        Require(control.Observe(hidden) == DictationDecision.ShowOnce);
        Require(!control.TryBegin(fresh));
        Require(!control.TryBegin(hidden));
        Require(control.Observe(hidden) == DictationDecision.DoNothing);
    }
    return Task.CompletedTask;
});

await Run("dictation confirms same-recording visibility separately and never repeats the write", () =>
{
    var control = new DictationSession();
    control.Observe(idle);
    Require(control.Observe(hidden) == DictationDecision.ShowOnce);
    Require(control.TryBegin(hidden) && control.AwaitingResult);
    Require(!control.TryBegin(hidden));
    Require(!control.TryConfirm(hidden));
    Require(control.TryConfirm(hidden with { TargetId = "hide-A", Presentation = TextPresentation.Visible }));
    Require(!control.AwaitingResult);
    Require(control.Observe(hidden) == DictationDecision.DoNothing);
    return Task.CompletedTask;
});

await Run("dictation readback rejects an old recording reappearing after scope changes", () =>
{
    foreach (var changed in new[] { hidden with { RecordingId = "other", Presentation = TextPresentation.Visible },
        hidden with { TargetForeground = false, Presentation = TextPresentation.Visible }, idle })
    {
        var control = new DictationSession();
        control.Observe(idle);
        Require(control.Observe(hidden) == DictationDecision.ShowOnce);
        Require(control.TryBegin(hidden));
        Require(!control.TryConfirm(changed) && !control.AwaitingResult);
        Require(!control.TryConfirm(hidden with { Presentation = TextPresentation.Visible }));
        Require(control.Observe(hidden) == DictationDecision.DoNothing);
    }
    return Task.CompletedTask;
});

await Run("dictation timeout, remount and foreground loss do not rearm a recording", () =>
{
    var control = new DictationSession();
    control.Observe(idle);
    Require(control.Observe(hidden) == DictationDecision.ShowOnce);
    Require(control.TryBegin(hidden));
    control.EndAttempt();
    Require(!control.TryConfirm(hidden with { Presentation = TextPresentation.Visible }));
    Require(control.Observe(hidden) == DictationDecision.DoNothing);
    var replaced = hidden with { RecordingId = "remounted" };
    Require(control.Observe(replaced) == DictationDecision.DoNothing);
    Require(control.Observe(replaced with { TargetForeground = false }) == DictationDecision.DoNothing);
    Require(control.Observe(replaced) == DictationDecision.DoNothing);
    control.Observe(idle);
    Require(control.Observe(replaced) == DictationDecision.ShowOnce);
    Require(control.TryBegin(replaced));
    return Task.CompletedTask;
});

await Run("already-visible transcript suppresses reshows for the recording", () =>
{
    var control = new DictationSession();
    control.Observe(idle);
    Require(control.Observe(hidden with { Callable = false, Presentation = TextPresentation.Visible }) == DictationDecision.DoNothing);
    Require(control.Observe(hidden) == DictationDecision.DoNothing);
    Require(!control.TryBegin(hidden));
    return Task.CompletedTask;
});

Console.WriteLine($"{passed} checks passed.");

async Task Run(string name, Func<Task> test)
{
    await test();
    Console.WriteLine($"PASS {name}");
    passed++;
}

static void Require(bool condition, string reason = "assertion failed")
{
    if (!condition) throw new InvalidOperationException(reason);
}

static async Task Reject<T>(Func<Task> run) where T : Exception
{
    try { await run(); }
    catch (T) { return; }
    throw new InvalidOperationException($"Expected {typeof(T).Name}");
}

static byte[] PngHeader(int w, int h)
{
    byte[] bytes = [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,0,0,0,0,0];
    BinaryPrimitives.WriteInt32BigEndian(bytes.AsSpan(16), w);
    BinaryPrimitives.WriteInt32BigEndian(bytes.AsSpan(20), h);
    return bytes;
}

static void SameBytes(ZipArchiveEntry entry, byte[] expected)
{
    using var input = entry.Open();
    using var output = new MemoryStream();
    input.CopyTo(output);
    Require(output.ToArray().SequenceEqual(expected));
}

sealed class TestDirectory : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("gpt-tweaks-tests-").FullName;
    public string PathTo(string relative) => Path.Combine(_root, relative);
    public string Input(string name, byte[] bytes)
    {
        string path = PathTo(name);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path, bytes);
        return path;
    }
    public bool HasPartial() => Directory.EnumerateFiles(_root, "*.partial").Any();
    public void Dispose() => Directory.Delete(_root, recursive: true);
}

sealed class FixtureCodec(Action? duringWrite = null) : IImageTileCodec
{
    public int Opens { get; private set; }
    public ITileImage Open(Stream input, RawImageSize header)
    {
        Opens++;
        return new FixtureImage(header, duringWrite);
    }
    private sealed class FixtureImage(RawImageSize header, Action? duringWrite) : ITileImage
    {
        public int Width => header.Width;
        public int Height => header.Height;
        public void WritePngSlice(Stream output, int y, int height, CancellationToken cancellation)
        {
            duringWrite?.Invoke();
            cancellation.ThrowIfCancellationRequested();
            output.Write(Encoding.ASCII.GetBytes($"mock pixel slice {y}:{height}"));
        }
        public void Dispose() { }
    }
}
