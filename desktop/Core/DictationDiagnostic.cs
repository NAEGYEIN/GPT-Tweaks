namespace GptTweaks.Core;

// Candidate metadata only. These states do not imply an actual recording or a
// verified profile. No provider name, value, transcript, path or raw identity is rendered.
public enum DiagnosticState { Unknown, Idle, Hidden, Visible }
public enum DiagnosticRole { Unknown, Button, Group, Pane, Custom, ToolBar, Document, Edit }
public enum DiagnosticLocale { Unknown, Korean, English, Mixed }
public enum DiagnosticPattern { Unknown, Invoke, ToggleOff, ToggleOn, ToggleUnknown, Conflict }
[Flags]
public enum DiagnosticEvents { None = 0, Foreground = 1, Structure = 2, Property = 4 }

public readonly record struct DiagnosticElement(DiagnosticRole Role, string? AutomationId)
{
    // Only exact, conventional static UI identifiers are eligible for display.
    // Even an identifier on a matching control can be user-derived. Do not
    // infer safety from its shape, trim it or print arbitrary provider strings.
    private static readonly HashSet<string> StaticIds = new(StringComparer.OrdinalIgnoreCase)
    {
        "composer", "chat-composer", "chatgpt-composer", "composer-root", "composer-body",
        "composer-actions", "composer-footer", "composer-toolbar", "prompt-textarea", "prompt-composer",
        "dictation", "dictation-group", "dictation-controls", "recording-group", "idle-group",
        "dictation-idle", "dictation-recording", "dictation-toolbar", "dictation-toggle",
        "dictation-start", "dictation-stop", "dictation-cancel",
        "start-dictation", "stop-dictation", "cancel-dictation", "dictate",
        "show-transcript", "hide-transcript", "show-dictation-text", "hide-dictation-text",
        "transcript-toggle", "waveform", "dictation-waveform"
    };

    private static readonly HashSet<string> ComposerIds = new(StringComparer.OrdinalIgnoreCase)
    {
        "composer", "chat-composer", "chatgpt-composer", "composer-root", "prompt-composer"
    };

    public static IReadOnlyList<string> ComposerIdentifiers { get; } = Array.AsReadOnly(ComposerIds.ToArray());

    public static string? AllowedId(string? id) =>
        id is not null && id.Length <= 40 && id.All(char.IsAscii) && StaticIds.Contains(id) ? id : null;

    public static bool IsComposerCandidate(DiagnosticElement element) =>
        (element.Role is DiagnosticRole.Group or DiagnosticRole.Pane or DiagnosticRole.Custom or DiagnosticRole.Document) &&
        AllowedId(element.AutomationId) is { } id && ComposerIds.Contains(id);

    public string Describe() =>
        $"{Role}:{AllowedId(AutomationId) ?? "ID 미확인"}";
}

// These keys are only compared in memory, never displayed or persisted. They
// are scoped to the observed foreground subscription and are not session proof.
public readonly record struct DiagnosticSnapshot(
    DiagnosticState State, DiagnosticLocale ProviderLocale, DiagnosticLocale LabelLocale,
    DiagnosticElement? Composer, DiagnosticElement? Group, DiagnosticElement? Start,
    DiagnosticElement? Stop, DiagnosticElement? Cancel, DiagnosticElement? Presentation,
    DiagnosticPattern Pattern, bool SharedGroup, string? OwnerKey, string? RecordingKey,
    bool Ambiguous);

/// <summary>
/// Strictly bounded, in-memory evidence for a human to inspect after an explicitly
/// started observation. It has no action/callback methods and cannot enable profiles.
/// </summary>
public sealed class DictationDiagnostic
{
    public const int Capacity = 8;
    private readonly Queue<string> _history = new(Capacity);
    private int _scope, _owner, _recording;
    private string? _currentOwner, _currentRecording, _last;
    private DiagnosticState _previous = DiagnosticState.Unknown;

    public void BreakScope()
    {
        _scope++;
        _owner = _recording = 0;
        BreakContinuity();
    }

    public void BreakContinuity()
    {
        _currentOwner = _currentRecording = _last = null;
        _previous = DiagnosticState.Unknown;
    }

    // Stage formatting and history mutation separately from accepted evidence.
    // If an event invalidates the sample meanwhile, discard the staged copy.
    public DictationDiagnostic Fork()
    {
        var copy = new DictationDiagnostic
        {
            _scope = _scope, _owner = _owner, _recording = _recording,
            _currentOwner = _currentOwner, _currentRecording = _currentRecording,
            _last = _last, _previous = _previous
        };
        foreach (string entry in _history) copy._history.Enqueue(entry);
        return copy;
    }

    public static bool UniqueOwnedComposer(int matchingOwners, bool identityMatches) =>
        matchingOwners == 1 && identityMatches;

    public static DiagnosticState Classify(int starts, int stops, int cancels, int presentations,
        bool uniqueOwner, bool identifiedGroup, bool sharedGroup, bool recordingIdentity, bool visibleLabel, DiagnosticPattern pattern)
    {
        if (!uniqueOwner) return DiagnosticState.Unknown;
        if (starts == 1 && stops == 0 && cancels == 0 && presentations == 0 && identifiedGroup)
            return DiagnosticState.Idle;
        if (starts != 0 || stops != 1 || cancels != 1 || presentations != 1 ||
            !identifiedGroup || !sharedGroup || !recordingIdentity)
            return DiagnosticState.Unknown;
        if (pattern != DiagnosticPattern.Invoke &&
            pattern != (visibleLabel ? DiagnosticPattern.ToggleOn : DiagnosticPattern.ToggleOff))
            return DiagnosticState.Unknown;
        return visibleLabel ? DiagnosticState.Visible : DiagnosticState.Hidden;
    }

    public string? Observe(Version? build, DiagnosticSnapshot snapshot, DiagnosticEvents events)
    {
        if (_scope == 0) BreakScope();
        if (snapshot.OwnerKey is null || snapshot.Composer is not { } owner || !DiagnosticElement.IsComposerCandidate(owner))
            snapshot = snapshot with { State = DiagnosticState.Unknown, OwnerKey = null, RecordingKey = null };
        else if (snapshot.Ambiguous || snapshot.Pattern is DiagnosticPattern.Conflict or DiagnosticPattern.ToggleUnknown)
            snapshot = snapshot with { State = DiagnosticState.Unknown, RecordingKey = null };
        bool sameOwner = snapshot.OwnerKey is not null && snapshot.OwnerKey == _currentOwner;
        if (!sameOwner)
        {
            if (snapshot.OwnerKey != _currentOwner)
            {
                _owner++;
                _currentRecording = null;
            }
            _currentOwner = snapshot.OwnerKey;
            _previous = DiagnosticState.Unknown;
        }

        bool recording = snapshot.State is DiagnosticState.Hidden or DiagnosticState.Visible;
        bool sameRecording = recording && snapshot.RecordingKey is not null &&
            snapshot.RecordingKey == _currentRecording;
        string transition = sameOwner && sameRecording && _previous != snapshot.State
            ? $"{_previous}→{snapshot.State} 후보"
            : sameOwner && _previous == DiagnosticState.Idle && recording && snapshot.RecordingKey is not null
                ? "Idle→녹음 후보"
                : sameOwner && (_previous is DiagnosticState.Hidden or DiagnosticState.Visible) &&
                    snapshot.State == DiagnosticState.Idle ? "녹음→Idle 후보" : "전이 미확인";
        if (recording && snapshot.RecordingKey is not null && !sameRecording) _recording++;
        _currentRecording = recording ? snapshot.RecordingKey : null;
        // Unknown/ambiguous observations cannot bridge a transition.
        _previous = snapshot.State;
        string frame = $"창 {_scope} · 작성창 후보 {(snapshot.OwnerKey is null ? "?" : _owner.ToString())} · 녹음 후보 {(recording && snapshot.RecordingKey is not null ? _recording.ToString() : "?")} · {snapshot.State}" +
            $" · 앱 빌드 {build?.ToString() ?? "미확인"} · UIA 언어 {snapshot.ProviderLocale} / 제어 라벨 {snapshot.LabelLocale}" +
            $"\n작성창 {Describe(snapshot.Composer)} · 그룹 {Describe(snapshot.Group)} · 공유 그룹 {(snapshot.SharedGroup ? "예" : "미확인")}" +
            $"\n시작 {Describe(snapshot.Start)} · 종료 {Describe(snapshot.Stop)} · 취소 {Describe(snapshot.Cancel)} · 표시 {Describe(snapshot.Presentation)} ({snapshot.Pattern})" +
            $"\n{(snapshot.Ambiguous ? "복수/불명확 후보 · " : "")}";
        // Repeated events for the same candidate do not create repeated history
        // entries. Event properties and their values are never retained.
        string eventLabel = $" · 이벤트 {events & (DiagnosticEvents.Foreground | DiagnosticEvents.Structure | DiagnosticEvents.Property)}";
        string description = frame + eventLabel;
        if (description == _last) return null;
        _last = description;
        string entry = frame + transition + eventLabel;
        if (_history.Count == Capacity) _history.Dequeue();
        _history.Enqueue(entry);
        return "읽기 전용 후보 (지원 미확인) · 공식 ChatGPT 패키지 · 화면 종류 미확인\n" +
            string.Join("\n\n", _history.Reverse());
    }

    private static string Describe(DiagnosticElement? element) =>
        element?.Describe() ?? "미확인";
}


/// <summary>A diagnostic sample is irrevocably invalid once stop, deadline,
/// focus, verified window identity or provider event generation changes.
/// Each potentially blocking provider read is bracketed; an in-flight COM
/// call cannot be cancelled by this guard.</summary>
public sealed class DiagnosticReadAbortedException : OperationCanceledException { }

public sealed class DiagnosticReadGuard(Func<bool> isCurrent)
{
    private bool _invalid;

    public void Check()
    {
        if (_invalid || !isCurrent())
        {
            _invalid = true;
            throw new DiagnosticReadAbortedException();
        }
    }

    public T Read<T>(Func<T> providerRead)
    {
        Check();
        T value = providerRead();
        Check();
        return value;
    }
}
