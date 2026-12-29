namespace GptTweaks.Core;

/// <summary>All input is capability metadata; never clipboard, transcript or audio.</summary>
public enum TextPresentation { Unknown, Hidden, Visible }
public enum DictationDecision { DoNothing, ShowOnce }

public readonly record struct DictationObservation(
    bool IdentityVerified, bool TargetForeground, bool Recording, string? Session,
    bool UniqueTarget, bool Callable, TextPresentation Presentation);

public sealed class DictationSession
{
    private string? _session;
    private bool _settled;

    public DictationDecision Observe(DictationObservation value)
    {
        if (!value.IdentityVerified || !value.TargetForeground || string.IsNullOrWhiteSpace(value.Session))
            return DictationDecision.DoNothing;
        if (!value.Recording)
        {
            Reset();
            return DictationDecision.DoNothing;
        }
        if (!StringComparer.Ordinal.Equals(_session, value.Session))
        {
            _session = value.Session;
            _settled = false;
        }
        if (_settled || !value.UniqueTarget || !value.Callable)
            return DictationDecision.DoNothing;
        if (value.Presentation == TextPresentation.Visible)
        {
            _settled = true;
            return DictationDecision.DoNothing;
        }
        if (value.Presentation == TextPresentation.Hidden)
        {
            _settled = true;
            return DictationDecision.ShowOnce;
        }
        return DictationDecision.DoNothing;
    }

    public void Reset() { _session = null; _settled = false; }
}
