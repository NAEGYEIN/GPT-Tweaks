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

var candidateIdle = new DiagnosticSnapshot(DiagnosticState.Idle, DiagnosticLocale.Korean, DiagnosticLocale.Korean,
    new(DiagnosticRole.Group, "chat-composer"), new(DiagnosticRole.Group, "idle-group"),
    new(DiagnosticRole.Button, "start-dictation"), null, null, null, DiagnosticPattern.Unknown,
    false, "opaque-composer-runtime-key", null, false);
var candidateHidden = candidateIdle with
{
    State = DiagnosticState.Hidden, Group = new(DiagnosticRole.Group, "recording-group"),
    Start = null, Stop = new(DiagnosticRole.Button, "stop-dictation"), Cancel = new(DiagnosticRole.Button, "cancel-dictation"),
    Presentation = new(DiagnosticRole.Button, "show-transcript"), Pattern = DiagnosticPattern.ToggleOff,
    SharedGroup = true, RecordingKey = "opaque-recording-runtime-key"
};
var candidateVisible = candidateHidden with
{
    State = DiagnosticState.Visible, Pattern = DiagnosticPattern.ToggleOn,
    Presentation = new(DiagnosticRole.Button, "hide-transcript")
};
var observedBuild = new Version(1, 2, 3, 4);

await Run("diagnostic classifies only unique, owned controls and compatible presentation states", () =>
{
    Require(DictationDiagnostic.Classify(1, 0, 0, 0, true, true, false, false, false, DiagnosticPattern.Unknown) == DiagnosticState.Idle);
    Require(DictationDiagnostic.Classify(1, 0, 0, 0, true, false, false, false, false, DiagnosticPattern.Unknown) == DiagnosticState.Unknown);
    Require(DictationDiagnostic.Classify(0, 1, 1, 1, true, true, true, true, false, DiagnosticPattern.ToggleOff) == DiagnosticState.Hidden);
    Require(DictationDiagnostic.Classify(0, 1, 1, 1, true, true, true, true, true, DiagnosticPattern.ToggleOn) == DiagnosticState.Visible);
    Require(DictationDiagnostic.Classify(0, 1, 1, 1, true, true, true, true, true, DiagnosticPattern.Invoke) == DiagnosticState.Visible);
    foreach (var (startCount, stopCount, cancelCount, presentationCount) in new[]
        { (1, 1, 1, 1), (0, 2, 1, 1), (0, 1, 0, 1), (0, 1, 1, 2), (0, 0, 0, 0) })
        Require(DictationDiagnostic.Classify(startCount, stopCount, cancelCount, presentationCount,
            true, true, true, true, false, DiagnosticPattern.ToggleOff) == DiagnosticState.Unknown);
    foreach (var (group, shared, identity) in new[] { (false, true, true), (true, false, true), (true, true, false) })
        Require(DictationDiagnostic.Classify(0, 1, 1, 1, true, group, shared, identity, false, DiagnosticPattern.Invoke) == DiagnosticState.Unknown);
    foreach (var pattern in new[] { DiagnosticPattern.Unknown, DiagnosticPattern.Conflict, DiagnosticPattern.ToggleUnknown, DiagnosticPattern.ToggleOn })
        Require(DictationDiagnostic.Classify(0, 1, 1, 1, true, true, true, true, false, pattern) == DiagnosticState.Unknown);
    foreach (int owners in new[] { 0, 2 })
    {
        bool unique = DictationDiagnostic.UniqueOwnedComposer(owners, true);
        Require(!unique);
        Require(DictationDiagnostic.Classify(1, 0, 0, 0, unique, true, false, false, false, DiagnosticPattern.Unknown) == DiagnosticState.Unknown);
        Require(DictationDiagnostic.Classify(0, 1, 1, 1, unique, true, true, true, false, DiagnosticPattern.ToggleOff) == DiagnosticState.Unknown);
    }
    Require(!DictationDiagnostic.UniqueOwnedComposer(1, false));
    Require(DictationDiagnostic.UniqueOwnedComposer(1, true));
    return Task.CompletedTask;
});

await Run("diagnostic guard aborts after an in-flight provider call returns past cancellation, without any later query or report", async () =>
{
    using var entered = new ManualResetEventSlim(false);
    using var release = new ManualResetEventSlim(false);
    int canceled = 0, reads = 0, reports = 0;
    var guard = new DiagnosticReadGuard(() => Volatile.Read(ref canceled) == 0);
    Task pending = Task.Run(() =>
    {
        try
        {
            guard.Read(() =>
            {
                Interlocked.Increment(ref reads);
                entered.Set();
                if (!release.Wait(TimeSpan.FromSeconds(5))) throw new TimeoutException();
                return "provider result";
            });
            guard.Read(() => Interlocked.Increment(ref reads));
            Interlocked.Increment(ref reports);
            throw new InvalidOperationException("expected invalid sample");
        }
        catch (DiagnosticReadAbortedException) { }
    });
    try
    {
        Require(entered.Wait(TimeSpan.FromSeconds(5)), "provider was never entered");
        Volatile.Write(ref canceled, 1);
        Require(!pending.IsCompleted, "an in-flight provider call must not be assumed canceled");
    }
    finally { release.Set(); }
    await pending.WaitAsync(TimeSpan.FromSeconds(5));
    Require(reads == 1 && reports == 0);
    // Returning to a nominally valid environment cannot revive the old sample.
    Volatile.Write(ref canceled, 0);
    await Reject<DiagnosticReadAbortedException>(() => { guard.Read(() => Interlocked.Increment(ref reads)); return Task.CompletedTask; });
    Require(reads == 1 && reports == 0);
});

await Run("diagnostic guard refuses stale deadline, focus, foreground identity and event epochs before and after each read", async () =>
{
    foreach (string invalid in new[] { "deadline", "focus", "foreground", "epoch" })
    foreach (bool invalidateDuringRead in new[] { false, true })
    {
        bool timeValid = true, focusValid = true, foregroundValid = true, epochValid = true;
        int reads = 0, reports = 0;
        var guard = new DiagnosticReadGuard(() => timeValid && focusValid && foregroundValid && epochValid);
        void Invalidate()
        {
            switch (invalid)
            {
                case "deadline": timeValid = false; break;
                case "focus": focusValid = false; break;
                case "foreground": foregroundValid = false; break;
                case "epoch": epochValid = false; break;
            }
        }
        if (!invalidateDuringRead) Invalidate();
        await Reject<DiagnosticReadAbortedException>(() =>
        {
            guard.Read(() => { reads++; Invalidate(); return 1; });
            guard.Read(() => ++reads);
            reports++;
            return Task.CompletedTask;
        });
        Require(reads == (invalidateDuringRead ? 1 : 0) && reports == 0, invalid);
    }
    var healthy = new DiagnosticReadGuard(() => true);
    Require(healthy.Read(() => 42) == 42);
});

await Run("discarded staged diagnostic evidence does not persist or change accepted transition history", () =>
{
    var journal = new DictationDiagnostic();
    journal.Observe(observedBuild, candidateIdle, DiagnosticEvents.Structure);
    var staged = journal.Fork();
    staged.Observe(observedBuild, candidateHidden, DiagnosticEvents.Property);
    // A provider epoch change before commit discards the staged candidate.
    journal.BreakContinuity();
    string actual = journal.Observe(observedBuild, candidateVisible, DiagnosticEvents.Property)!;
    Require(!actual.Contains("Hidden") && actual.Contains("전이 미확인"));
    Require(!actual.Contains("Hidden→Visible 후보"));
    return Task.CompletedTask;
});

await Run("diagnostic journal fail-closes optimistic snapshots that lack a unique identified composer", () =>
{
    foreach (var snapshot in new[] {
        candidateHidden with { OwnerKey = null },
        candidateHidden with { Composer = null },
        candidateHidden with { Composer = new(DiagnosticRole.Group, "unknown-root") }
    })
    {
        string report = new DictationDiagnostic().Observe(observedBuild, snapshot, DiagnosticEvents.Property)!;
        Require(report.Contains(" · Unknown") && report.Contains("전이 미확인") && !report.Contains(" · Hidden"));
    }
    return Task.CompletedTask;
});

await Run("diagnostic renders only allowlisted static identifiers, roles, language and opaque generations", () =>
{
    var journal = new DictationDiagnostic();
    var unsafeSnapshot = candidateHidden with
    {
        Group = new(DiagnosticRole.Group, "private-draft-123"),
        Start = new(DiagnosticRole.Button, "C:\\private\\memo.txt"),
        Stop = new(DiagnosticRole.Button, "stop-dictation\nsecret")
    };
    string result = journal.Observe(observedBuild, unsafeSnapshot, DiagnosticEvents.Property)!;
    Require(result.Contains("앱 빌드 1.2.3.4") && result.Contains("Korean") && result.Contains("ToggleOff"));
    Require(result.Contains("chat-composer") && result.Contains("show-transcript") && result.Contains("ID 미확인"));
    Require(result.Contains("지원 미확인") && result.Contains("화면 종류 미확인"));
    foreach (string secret in new[] { "private-draft", "memo.txt", "secret", "opaque-composer-runtime-key", "opaque-recording-runtime-key" })
        Require(!result.Contains(secret), "diagnostic leaked a provider or runtime identifier");
    Require(DiagnosticElement.AllowedId("show-transcript") == "show-transcript");
    Require(DiagnosticElement.AllowedId("show-transcript ") is null);
    Require(DiagnosticElement.IsComposerCandidate(new(DiagnosticRole.Group, "chat-composer")));
    Require(!DiagnosticElement.IsComposerCandidate(new(DiagnosticRole.Button, "chat-composer")));
    Require(!DiagnosticElement.IsComposerCandidate(new(DiagnosticRole.Group, "chat-composer-user123")));
    return Task.CompletedTask;
});

await Run("diagnostic retains idle, hidden, visible, manual hide and separate recording candidates", () =>
{
    var journal = new DictationDiagnostic();
    string Latest(string value) => value.Split("\n\n")[0];
    Require(!journal.Observe(observedBuild, candidateIdle, DiagnosticEvents.Structure)!.Contains("Idle→녹음 후보"));
    string began = journal.Observe(observedBuild, candidateHidden, DiagnosticEvents.Structure)!;
    Require(Latest(began).Contains("Idle→녹음 후보") && Latest(began).Contains("녹음 후보 1"));
    string shown = journal.Observe(observedBuild, candidateVisible, DiagnosticEvents.Property)!;
    Require(Latest(shown).Contains("Hidden→Visible 후보") && Latest(shown).Contains("녹음 후보 1"));
    Require(journal.Observe(observedBuild, candidateVisible, DiagnosticEvents.Property) is null, "duplicate evidence");
    string hiddenAgain = journal.Observe(observedBuild, candidateHidden, DiagnosticEvents.Property)!;
    Require(Latest(hiddenAgain).Contains("Visible→Hidden 후보"));
    Require(Latest(journal.Observe(observedBuild, candidateIdle, DiagnosticEvents.Structure)!).Contains("녹음→Idle 후보"));
    string next = journal.Observe(observedBuild, candidateHidden, DiagnosticEvents.Structure)!;
    Require(Latest(next).Contains("Idle→녹음 후보") && Latest(next).Contains("녹음 후보 2"));
    return Task.CompletedTask;
});

await Run("diagnostic never bridges an unverified observation, changed owner, recording or foreground scope", () =>
{
    foreach (var breakKind in new[] { "ambiguous", "conflict", "scope", "owner", "recording", "unstable", "missing-owner" })
    {
        var journal = new DictationDiagnostic();
        journal.Observe(observedBuild, candidateIdle, DiagnosticEvents.Structure);
        journal.Observe(observedBuild, candidateHidden, DiagnosticEvents.Property);
        var next = candidateVisible;
        switch (breakKind)
        {
            case "ambiguous":
                journal.Observe(observedBuild, candidateHidden with { Ambiguous = true }, DiagnosticEvents.Property);
                break;
            case "conflict":
                journal.Observe(observedBuild, candidateHidden with { Pattern = DiagnosticPattern.Conflict }, DiagnosticEvents.Property);
                break;
            case "scope": journal.BreakScope(); break;
            case "owner": next = next with { OwnerKey = "different" }; break;
            case "recording": next = next with { RecordingKey = "different" }; break;
            case "unstable": journal.BreakContinuity(); break;
            case "missing-owner": next = next with { OwnerKey = null }; break;
        }
        string latest = journal.Observe(observedBuild, next, DiagnosticEvents.Property)!.Split("\n\n")[0];
        Require(latest.Contains("전이 미확인"), "misclassified transition after " + breakKind);
        Require(!latest.Contains("Hidden→Visible 후보"), "bridged invalid observation");
    }
    return Task.CompletedTask;
});

await Run("diagnostic history is bounded, starts fresh in a new observation and never asserts support", () =>
{
    var journal = new DictationDiagnostic();
    string? last = null;
    for (int i = 1; i <= 20; i++)
    {
        journal.BreakScope();
        last = journal.Observe(observedBuild, candidateIdle, DiagnosticEvents.Foreground);
    }
    Require(last is not null);
    Require(last!.Split("\n\n").Length == DictationDiagnostic.Capacity);
    Require(last.Contains("창 20 ·") && !last.Contains("창 1 ·"));
    Require(last.Contains("지원 미확인"));
    var fresh = new DictationDiagnostic().Observe(null, default, DiagnosticEvents.None)!;
    Require(fresh.Contains("창 1 ·") && fresh.Contains("앱 빌드 미확인") && fresh.Contains("Unknown"));
    Require(!fresh.Contains("chat-composer") && !fresh.Contains("창 20 ·"));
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
