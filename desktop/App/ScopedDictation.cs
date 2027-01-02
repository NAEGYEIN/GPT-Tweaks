using System.Diagnostics;
using FlaUI.Core.AutomationElements;
using FlaUI.Core.Conditions;
using FlaUI.Core.Definitions;
using FlaUI.UIA3;
using GptTweaks.Core;

namespace GptTweaks.Windows;

internal sealed class ScopedDictation : IDisposable
{
    private readonly bool _observeOnly;
    private readonly Action<string> _status, _evidence;
    private readonly Action _finished;
    private readonly AutoResetEvent _wake = new(false);
    private readonly ManualResetEvent _stop = new(false);
    private readonly Native.WinEventDelegate _foregroundCallback;
    private readonly nint _foregroundHook;
    private readonly Thread _worker;
    private int _disposed;
    private long _focusEpoch, _eventEpoch;

    // Each entry requires real, separate recording/visibility evidence for this exact package build
    // and localized composer/control contract. The generic read-only probe is never such evidence.
    private static readonly VerifiedProfile[] Profiles = [];
    internal static bool HasVerifiedProfiles => Profiles.Length != 0;

    private static readonly ProbeNames DiagnosticNames = new(
        ["Start dictation", "Dictate", "받아쓰기 시작"],
        ["Stop dictation", "받아쓰기 중지", "받아쓰기 종료"],
        ["Cancel dictation", "받아쓰기 취소"],
        ["Show transcript", "Show dictation text", "전사 표시", "받아쓰기 텍스트 표시"],
        ["Hide transcript", "Hide dictation text", "전사 숨기기", "받아쓰기 텍스트 숨기기"]);

    internal ScopedDictation(bool observeOnly, Action<string> status, Action<string> evidence, Action finished)
    {
        _observeOnly = observeOnly;
        _status = status;
        _evidence = evidence;
        _finished = finished;
        _foregroundCallback = (_, _, _, _, _, _, _) =>
        {
            Interlocked.Increment(ref _focusEpoch);
            SignalChange();
        };
        // Explicit opt-in only. No polling, keyboard/mouse hook or background window enumeration.
        _foregroundHook = Native.SetWinEventHook(Native.EventSystemForeground, Native.EventSystemForeground, 0,
            _foregroundCallback, 0, 0, Native.WineventOutOfContext);
        if (_foregroundHook == 0)
        {
            _wake.Dispose();
            _stop.Dispose();
            throw new InvalidOperationException("전경 창 변경 알림을 등록하지 못했습니다.");
        }
        try
        {
            _worker = new Thread(Run) { IsBackground = true, Name = "GPT Tweaks scoped UIA" };
            _worker.SetApartmentState(ApartmentState.MTA);
            _worker.Start();
        }
        catch
        {
            Native.UnhookWinEvent(_foregroundHook);
            _wake.Dispose();
            _stop.Dispose();
            throw;
        }
        SignalChange();
    }

    private bool Stopped => Volatile.Read(ref _disposed) != 0;
    private long FocusEpoch => Volatile.Read(ref _focusEpoch);
    private long EventEpoch => Volatile.Read(ref _eventEpoch);

    private void SignalChange()
    {
        if (Stopped) return;
        Interlocked.Increment(ref _eventEpoch);
        try { _wake.Set(); } catch (ObjectDisposedException) { }
    }

    private void Run()
    {
        UIA3Automation? automation = null;
        AutomationElement? root = null;
        IDisposable? structure = null, properties = null;
        AppWindow? window = null;
        var session = new DictationSession();
        long subscriptionGeneration = 0, focus = 0, confirmBy = 0;
        var waits = new WaitHandle[] { _stop, _wake };
        string? lastStatus = null, lastEvidence = null;

        void Status(string message)
        {
            if (!Stopped && message != lastStatus)
            {
                lastStatus = message;
                _status(message);
            }
        }

        void Clear()
        {
            Interlocked.Increment(ref subscriptionGeneration);
            confirmBy = 0;
            session.Reset();
            Release(ref properties);
            Release(ref structure);
            root = null;
            window = null;
            try { automation?.Dispose(); } catch (Exception) { }
            automation = null;
        }

        try
        {
            while (!Stopped)
            {
                int timeout = confirmBy == 0 ? Timeout.Infinite : (int)Math.Clamp(confirmBy - Environment.TickCount64, 0, 1_250);
                int signaled = WaitHandle.WaitAny(waits, timeout);
                if (signaled == 0 || Stopped) break;
                if (signaled == 1)
                {
                    // Coalesce event bursts only after a signal. A pending write has one bounded
                    // readback timer; it never schedules another write.
                    int coalesce = confirmBy == 0 ? 180 : (int)Math.Clamp(confirmBy - Environment.TickCount64, 0, 180);
                    if (_stop.WaitOne(coalesce)) break;
                    _wake.WaitOne(0);
                }

                try
                {
                    long checkedFocus = FocusEpoch;
                    AppWindow? next = Native.VerifiedForeground();
                    if (next != window || checkedFocus != focus) Clear();
                    focus = checkedFocus;
                    if (next is not { } current)
                    {
                        Status(_observeOnly ? "관찰 대기 · 공식 ChatGPT 앱을 전경에 두세요." : "대기 · 공식 ChatGPT 앱이 전경일 때만 확인");
                        continue;
                    }
                    string build = BuildLabel(current);
                    VerifiedProfile? profile = _observeOnly ? null : Profiles.SingleOrDefault(p =>
                        p.PackageFullName.Equals(current.Package, StringComparison.OrdinalIgnoreCase));
                    if (!_observeOnly && profile is null)
                    {
                        Status($"자동 표시 미지원 · {build}의 호환성이 확인되지 않았습니다.");
                        continue;
                    }

                    if (root is null)
                    {
                        automation = new UIA3Automation();
                        root = automation.FromHandle(current.Handle);
                        if (root.Properties.ProcessId.ValueOrDefault != current.Pid || !Current(current, checkedFocus))
                        {
                            Clear();
                            Status("미지원 · 대상 창을 확인하지 못했습니다.");
                            continue;
                        }
                        window = current;
                        long subscription = Interlocked.Increment(ref subscriptionGeneration);
                        structure = root.RegisterStructureChangedEvent(TreeScope.Descendants, (_, _, _) =>
                        {
                            if (Volatile.Read(ref subscriptionGeneration) == subscription) SignalChange();
                        });
                        // The changed value is never inspected, retained or logged.
                        properties = root.RegisterPropertyChangedEvent(TreeScope.Descendants, (_, _, _) =>
                        {
                            if (Volatile.Read(ref subscriptionGeneration) == subscription) SignalChange();
                        }, root.Automation.PropertyLibrary.Element.Name, root.Automation.PropertyLibrary.Element.IsEnabled,
                            root.Automation.PropertyLibrary.Toggle.ToggleState);
                    }

                    Observation? snapshot = Probe(root, profile);
                    if (!Current(current, checkedFocus)) { Clear(); continue; }
                    if (_observeOnly)
                    {
                        string? evidence = snapshot switch
                        {
                            { Recording: false } => $"{build} · 시작 버튼 후보",
                            { Recording: true } reading =>
                                $"{build} · {(reading.Presentation == TextPresentation.Visible ? "글 표시 후보" : "글 숨김 후보")} · {reading.Pattern} (호환성 미검증)",
                            _ => null
                        };
                        if (evidence is not null)
                        {
                            if (evidence != lastEvidence && !Stopped)
                            {
                                lastEvidence = evidence;
                                _evidence(evidence);
                            }
                            Status("관찰 중 · 아래는 마지막으로 확인한 후보입니다.");
                        }
                        else Status($"관찰 · {build} · 받아쓰기 상태를 확인하지 못했습니다.");
                        continue;
                    }
                    if (snapshot is not { } found)
                    {
                        session.Reset();
                        confirmBy = 0;
                        Status("조작 안 함 · 컨트롤 또는 상태가 분명하지 않습니다.");
                        continue;
                    }
                    DictationObservation observed = found.AsDecision();

                    if (session.AwaitingResult)
                    {
                        if (session.TryConfirm(observed))
                        {
                            confirmBy = 0;
                            Status("표시 확인 · 같은 녹음에서 전환됨");
                        }
                        else if (!session.AwaitingResult || Environment.TickCount64 >= confirmBy)
                        {
                            session.EndAttempt();
                            confirmBy = 0;
                            if (!found.Recording) session.Observe(observed);
                            Status("표시 미확인 · 같은 녹음에서 다시 누르지 않습니다.");
                        }
                        continue;
                    }

                    DictationDecision decision = session.Observe(observed);
                    if (!found.Recording)
                    {
                        Status("대기 · 사용자가 받아쓰기를 시작하면 확인합니다.");
                        continue;
                    }
                    if (decision != DictationDecision.ShowOnce)
                    {
                        Status(found.Presentation == TextPresentation.Visible ? "글 표시 중 · 자동 조작 없음" :
                            "조작 안 함 · 새 녹음 또는 실행 상태가 확인되지 않았습니다.");
                        continue;
                    }

                    long freshEpoch = EventEpoch;
                    Observation? refreshed = Probe(root, profile);
                    if (!Current(current, checkedFocus) || freshEpoch != EventEpoch ||
                        refreshed is not { Act: { } act } ready || !session.TryBegin(ready.AsDecision()))
                    {
                        session.EndAttempt();
                        Status("조작 안 함 · 창·녹음·컨트롤 또는 표시 상태가 바뀌었습니다.");
                        continue;
                    }
                    if (Stopped || checkedFocus != FocusEpoch || freshEpoch != EventEpoch)
                    {
                        session.EndAttempt();
                        continue;
                    }

                    try
                    {
                        act();
                        confirmBy = Environment.TickCount64 + 1_250;
                        Status("읽기 전용 표시 확인 대기 · 다시 누르지 않습니다.");
                    }
                    catch (Exception e) when (e is not OutOfMemoryException and not StackOverflowException)
                    {
                        session.EndAttempt();
                        Status("표시 실행 미확인 · 같은 녹음에서 다시 누르지 않습니다.");
                    }
                }
                catch (Exception e) when (e is not OutOfMemoryException and not StackOverflowException)
                {
                    Clear();
                    Status("미지원 · UI Automation 응답을 확인하지 못했습니다.");
                }
            }
        }
        finally
        {
            Clear();
            _wake.Dispose();
            _stop.Dispose();
            _finished();
        }
    }

    private bool Current(AppWindow window, long focus) =>
        !Stopped && focus == FocusEpoch && Native.VerifiedForeground() == window && focus == FocusEpoch && !Stopped;

    private static string BuildLabel(AppWindow current)
    {
        var fields = current.Package.Split('_');
        return fields.Length >= 2 && Version.TryParse(fields[1], out Version? version) ? $"앱 빌드 {version}" : "앱 빌드 미확인";
    }

    private static Observation? Probe(AutomationElement root, VerifiedProfile? profile)
    {
        var factory = root.Automation.ConditionFactory;
        AutomationElement owner = root;
        // Only the read-only probe may look for generic label candidates under the app root.
        // A verified profile must prove the owner within that window before any write is possible.
        if (profile is not null)
        {
            var composers = root.FindAllDescendants(new AndCondition(factory.ByAutomationId(profile.ComposerAutomationId),
                factory.ByControlType(profile.ComposerType)));
            if (composers.Length != 1 || !Active(composers[0]) || Identity(composers[0]) is null) return null;
            owner = composers[0];
        }
        ProbeNames names = profile?.Names ?? DiagnosticNames;
        var allNames = names.Start.Concat(names.Stop).Concat(names.Cancel).Concat(names.Show).Concat(names.Hide);
        ConditionBase match = new OrCondition(allNames.Select(s => (ConditionBase)factory.ByName(s)).ToArray());
        var buttons = owner.FindAllDescendants(new AndCondition(factory.ByControlType(ControlType.Button), match))
            .Where(Active).Select(element => (Element: element, Name: element.Properties.Name.ValueOrDefault ?? "")).ToArray();
        var start = buttons.Where(b => names.Start.Contains(b.Name, StringComparer.Ordinal)).ToArray();
        var stop = buttons.Where(b => names.Stop.Contains(b.Name, StringComparer.Ordinal)).ToArray();
        var cancel = buttons.Where(b => names.Cancel.Contains(b.Name, StringComparer.Ordinal)).ToArray();
        var presentation = buttons.Where(b => names.Show.Contains(b.Name, StringComparer.Ordinal) ||
            names.Hide.Contains(b.Name, StringComparer.Ordinal)).ToArray();

        if (stop.Length == 0 && cancel.Length == 0 && presentation.Length == 0 && start.Length == 1 &&
            (profile is null || StringComparer.Ordinal.Equals(start[0].Element.Parent?.Properties.AutomationId.ValueOrDefault, profile.IdleGroupAutomationId)))
            return new(false, TextPresentation.Unknown, null, null, "미확인", null);
        if (start.Length != 0 || stop.Length != 1 || cancel.Length != 1 || presentation.Length != 1) return null;

        var toggle = presentation[0].Element;
        var parent = toggle.Parent;
        string? ownerId = Identity(owner);
        string? group = Identity(parent);
        string? target = Identity(toggle);
        string? stopId = Identity(stop[0].Element);
        string? cancelId = Identity(cancel[0].Element);
        if (ownerId is null || group is null || target is null || stopId is null || cancelId is null ||
            group != Identity(stop[0].Element.Parent) || group != Identity(cancel[0].Element.Parent) ||
            (profile is not null && !StringComparer.Ordinal.Equals(parent?.Properties.AutomationId.ValueOrDefault, profile.RecordingGroupAutomationId)))
            return null;

        var display = names.Hide.Contains(presentation[0].Name, StringComparer.Ordinal) ? TextPresentation.Visible : TextPresentation.Hidden;
        string? pattern = null;
        Action? call = null;
        if (toggle.Patterns.Toggle.TryGetPattern(out var togglePattern))
        {
            if (!togglePattern.ToggleState.TryGetValue(out var state) ||
                state != (display == TextPresentation.Hidden ? ToggleState.Off : ToggleState.On))
                return null;
            pattern = "Toggle";
            if (profile?.Pattern == Activation.Toggle) call = togglePattern.Toggle;
        }
        else if (toggle.Patterns.Invoke.TryGetPattern(out var invoke))
        {
            pattern = "Invoke";
            if (profile?.Pattern == Activation.Invoke) call = invoke.Invoke;
        }
        if (profile is not null && call is null) return null;
        return new(true, display, $"{ownerId}|{group}|{stopId}|{cancelId}", target, pattern ?? "패턴 미확인", call);
    }

    private static bool Active(AutomationElement element) =>
        element.Properties.IsEnabled.TryGetValue(out bool enabled) && enabled &&
        element.Properties.IsOffscreen.TryGetValue(out bool offscreen) && !offscreen;

    private static string? Identity(AutomationElement? element) =>
        element?.Properties.RuntimeId.ValueOrDefault is { Length: > 0 } id ? string.Join(",", id) : null;

    private static void Release(ref IDisposable? resource)
    {
        try { resource?.Dispose(); } catch (Exception) { }
        resource = null;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        Native.UnhookWinEvent(_foregroundHook);
        try { _stop.Set(); } catch (ObjectDisposedException) { }
        // The UI thread never waits on a provider's cross-process COM call.
    }

    private enum Activation { Toggle, Invoke }
    private sealed record ProbeNames(string[] Start, string[] Stop, string[] Cancel, string[] Show, string[] Hide);
    private sealed record VerifiedProfile(string PackageFullName, string ComposerAutomationId, ControlType ComposerType,
        string IdleGroupAutomationId, string RecordingGroupAutomationId, ProbeNames Names, Activation Pattern);
    private readonly record struct Observation(bool Recording, TextPresentation Presentation,
        string? RecordingId, string? TargetId, string Pattern, Action? Act)
    {
        // Called only from the exact, verified-profile branch after the current foreground recheck.
        internal DictationObservation AsDecision() =>
            new(true, true, true, Recording, RecordingId, TargetId, true, Act is not null, Presentation);
    }
}
