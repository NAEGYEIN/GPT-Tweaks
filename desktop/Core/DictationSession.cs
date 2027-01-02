namespace GptTweaks.Core;

/// <summary>Capability metadata only; no clipboard, transcript or audio.</summary>
public enum TextPresentation { Unknown, Hidden, Visible }
public enum DictationDecision { DoNothing, ShowOnce }

public readonly record struct DictationObservation(
    bool CapabilityVerified, bool IdentityVerified, bool TargetForeground, bool Recording,
    string? RecordingId, string? TargetId, bool UniqueTarget, bool Callable, TextPresentation Presentation);

public sealed class DictationSession
{
    private bool _sawIdle, _settled;
    private string? _recording;
    private DictationObservation? _offered;
    private string? _awaitingRecording;

    private static bool InScope(DictationObservation value) =>
        value.CapabilityVerified && value.IdentityVerified && value.TargetForeground && value.UniqueTarget;

    /// <summary>Arm only from a positively identified idle state, never on attach mid-recording.</summary>
    public DictationDecision Observe(DictationObservation value)
    {
        if (!InScope(value))
        {
            Reset();
            return DictationDecision.DoNothing;
        }
        if (!value.Recording)
        {
            Reset();
            _sawIdle = true;
            return DictationDecision.DoNothing;
        }
        if (!_sawIdle || string.IsNullOrWhiteSpace(value.RecordingId) ||
            (_recording is not null && !StringComparer.Ordinal.Equals(_recording, value.RecordingId)))
        {
            Reset(); // A remount/change without a confirmed idle is not a new recording.
            return DictationDecision.DoNothing;
        }
        _recording = value.RecordingId;
        if (_settled) return DictationDecision.DoNothing;
        if (value.Presentation == TextPresentation.Visible)
        {
            _settled = true; // Respect any subsequent user hide in the same recording.
            return DictationDecision.DoNothing;
        }
        if (value.Presentation != TextPresentation.Hidden || !value.Callable || string.IsNullOrWhiteSpace(value.TargetId))
            return DictationDecision.DoNothing;
        _settled = true;
        _offered = value;
        return DictationDecision.ShowOnce;
    }

    /// <summary>A fresh observation must match the offer; even a rejected offer is consumed.</summary>
    public bool TryBegin(DictationObservation fresh)
    {
        DictationObservation? offered = _offered;
        _offered = null;
        if (offered is null || offered.Value != fresh || !InScope(fresh) || !fresh.Recording ||
            !fresh.Callable || fresh.Presentation != TextPresentation.Hidden)
            return false;
        _awaitingRecording = fresh.RecordingId;
        return true;
    }

    public bool AwaitingResult => _awaitingRecording is not null;

    /// <summary>Provider invocation is not success; only a fresh visible observation of the same recording is.</summary>
    public bool TryConfirm(DictationObservation current)
    {
        if (_awaitingRecording is null) return false;
        if (!InScope(current) || !current.Recording ||
            !StringComparer.Ordinal.Equals(_awaitingRecording, current.RecordingId))
        {
            EndAttempt(); // The old recording is not allowed to return and satisfy this attempt.
            return false;
        }
        if (current.Presentation != TextPresentation.Visible) return false;
        EndAttempt();
        return true;
    }

    public void EndAttempt() { _offered = null; _awaitingRecording = null; }

    public void Reset()
    {
        _sawIdle = _settled = false;
        _recording = null;
        EndAttempt();
    }
}
