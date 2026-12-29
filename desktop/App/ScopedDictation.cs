using FlaUI.Core.AutomationElements;
using FlaUI.Core.Conditions;
using FlaUI.Core.Definitions;
using FlaUI.UIA3;
using GptTweaks.Core;

namespace GptTweaks.Windows;

internal sealed class ScopedDictation : IDisposable
{
    private readonly Action<string> _status;
    private readonly AutoResetEvent _wake = new(false);
    private readonly ManualResetEvent _stop = new(false);
    private readonly Native.WinEventDelegate _foregroundCallback;
    private readonly nint _foregroundHook;
    private readonly Thread _worker;
    private int _disposed;

    // Exact semantic names only. The official app's actual UIA labels are unconfirmed;
    // the recording controls, role, ownership, visible state and callable pattern
    // must all match at runtime. This is not an assertion of supported builds.
    private static readonly string[] StartNames = ["Start dictation", "Dictate", "받아쓰기 시작"];
    private static readonly string[] StopNames = ["Stop dictation", "받아쓰기 중지", "받아쓰기 종료"];
    private static readonly string[] CancelNames = ["Cancel dictation", "받아쓰기 취소"];
    private static readonly string[] ShowNames = ["Show transcript", "Show dictation text", "전사 표시", "받아쓰기 텍스트 표시"];
    private static readonly string[] HideNames = ["Hide transcript", "Hide dictation text", "전사 숨기기", "받아쓰기 텍스트 숨기기"];

    internal ScopedDictation(Action<string> status)
    {
        _status = status;
        _foregroundCallback = (_, _, _, _, _, _, _) => Signal();
        // User opt-in only. No keyboard/mouse hooks, polling or background window enumeration.
        _foregroundHook = Native.SetWinEventHook(Native.EventSystemForeground, Native.EventSystemForeground, 0,
            _foregroundCallback, 0, 0, Native.WineventOutOfContext);
        if (_foregroundHook == 0)
        {
            _wake.Dispose();
            _stop.Dispose();
            throw new InvalidOperationException("전경 창 변경 알림을 등록하지 못했습니다.");
        }
        _worker = new Thread(Run) { IsBackground = true, Name = "GPT Tweaks scoped UIA" };
        _worker.SetApartmentState(ApartmentState.MTA);
        _worker.Start();
        Signal();
    }

    private bool Stopped => Volatile.Read(ref _disposed) != 0;

    private void Signal()
    {
        if (Stopped) return;
        try { _wake.Set(); } catch (ObjectDisposedException) { }
    }

    private void Run()
    {
        UIA3Automation? auto = null;
        AutomationElement? root = null;
        IDisposable? structure = null, properties = null;
        AppWindow? window = null;
        var sessions = new Dictionary<AppWindow, WindowSession>();
        long generation = 0;
        var waits = new WaitHandle[] { _stop, _wake };
        string? lastStatus = null;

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
            Interlocked.Increment(ref generation);
            Release(ref properties);
            Release(ref structure);
            root = null;
            window = null;
            try { auto?.Dispose(); } catch (Exception) { }
            auto = null;
        }

        try
        {
            while (WaitHandle.WaitAny(waits) == 1)
            {
                // Coalesce event bursts from the active window; sleep only after a signal.
                if (_stop.WaitOne(180)) break;
                _wake.WaitOne(0);

                try
                {
                    AppWindow? next = Native.VerifiedForeground();
                    if (next != window) Clear();
                    if (next is not { } current)
                    {
                        Status("대기 · 공식 ChatGPT 앱이 전경일 때만 확인");
                        continue;
                    }
                    if (root is null)
                    {
                        auto = new UIA3Automation();
                        root = auto.FromHandle(current.Handle);
                        if (root.Properties.ProcessId.ValueOrDefault != current.Pid)
                        {
                            Clear();
                            Status("미지원 · 대상 프로세스를 확인하지 못했습니다");
                            continue;
                        }
                        window = current;
                        long subscription = Interlocked.Increment(ref generation);
                        structure = root.RegisterStructureChangedEvent(TreeScope.Descendants, (_, _, _) =>
                        {
                            if (Volatile.Read(ref generation) == subscription) Signal();
                        });
                        // No value is retained or logged. Names are filtered in the later, scoped query.
                        properties = root.RegisterPropertyChangedEvent(TreeScope.Descendants, (_, _, _) =>
                        {
                            if (Volatile.Read(ref generation) == subscription) Signal();
                        }, root.Automation.PropertyLibrary.Element.Name, root.Automation.PropertyLibrary.Element.IsEnabled,
                            root.Automation.PropertyLibrary.Toggle.ToggleState);
                    }

                    if (!sessions.TryGetValue(current, out var session))
                    {
                        if (sessions.Count >= 32)
                        {
                            Status("미지원 · 창 상태 한도에 도달했습니다. 기능을 다시 켜세요");
                            continue;
                        }
                        sessions.Add(current, session = new());
                    }
                    Observation? snapshot = Probe(root);
                    if (snapshot is not { } found)
                    {
                        Status("미지원 · 받아쓰기 컨트롤·표시 상태가 확인되지 않았습니다");
                        continue;
                    }
                    if (!found.Recording)
                    {
                        session.MarkIdle();
                        Status("대기 · 사용자 받아쓰기 시작 대기");
                        continue;
                    }
                    if (session.AwaitingResult)
                    {
                        if (found.Presentation == TextPresentation.Visible && found.RecordingIdentity == session.PendingRecording)
                        {
                            session.AwaitingResult = false;
                            Status("표시 확인 · 현재 녹음");
                        }
                        continue;
                    }
                    if (Stopped || Native.VerifiedForeground() != current) continue;
                    if (session.State.Observe(new(true, true, true, session.Token, true,
                            found.Presentation == TextPresentation.Visible || found.Act is not null, found.Presentation))
                        != DictationDecision.ShowOnce)
                    {
                        Status(found.Presentation == TextPresentation.Visible ? "문자 표시 중" : "대기 · 이미 처리했거나 표시 동작을 확인하지 못했습니다");
                        continue;
                    }

                    // Re-resolve and re-read before the only write. Do not target a formerly active node.
                    Observation? refreshed = Probe(root);
                    if (Stopped || Native.VerifiedForeground() != current || refreshed is not
                        { Recording: true, Presentation: TextPresentation.Hidden, Act: { } act }
                        || refreshed.Value.Identity != found.Identity)
                    {
                        Status("조작 안 함 · 녹음 또는 표시 상태가 바뀌었습니다");
                        continue;
                    }
                    session.AwaitingResult = true;
                    session.PendingRecording = refreshed.Value.RecordingIdentity;
                    act();
                    Observation? after = Native.VerifiedForeground() == current ? Probe(root) : null;
                    if (after is { Recording: true, Presentation: TextPresentation.Visible }
                        && after.Value.RecordingIdentity == session.PendingRecording)
                    {
                        session.AwaitingResult = false;
                        Status("표시 확인 · 현재 녹음");
                    }
                    else Status("표시 확인 대기 · 같은 녹음에서는 재조작하지 않습니다");
                }
                catch (Exception e) when (e is not OutOfMemoryException and not StackOverflowException)
                {
                    Clear();
                    Status("미지원 · UI Automation 공급자 응답을 확인하지 못했습니다");
                }
            }
        }
        finally
        {
            Clear();
            _wake.Dispose();
            _stop.Dispose();
        }
    }

    private static Observation? Probe(AutomationElement root)
    {
        var factory = root.Automation.ConditionFactory;
        ConditionBase names = new OrCondition(StartNames.Concat(StopNames).Concat(CancelNames).Concat(ShowNames).Concat(HideNames)
            .Select(s => (ConditionBase)factory.ByName(s)).ToArray());
        var supported = root.FindAllDescendants(new AndCondition(factory.ByControlType(ControlType.Button), names));
        var buttons = supported.Where(b => b.Properties.IsEnabled.TryGetValue(out bool enabled) && enabled
            && b.Properties.IsOffscreen.TryGetValue(out bool offscreen) && !offscreen).ToArray();
        string Name(AutomationElement b) => b.Properties.Name.ValueOrDefault ?? "";
        var stop = buttons.Where(b => StopNames.Contains(Name(b), StringComparer.Ordinal)).ToArray();
        var cancel = buttons.Where(b => CancelNames.Contains(Name(b), StringComparer.Ordinal)).ToArray();
        var presentation = buttons.Where(b => ShowNames.Contains(Name(b), StringComparer.Ordinal) ||
            HideNames.Contains(Name(b), StringComparer.Ordinal)).ToArray();
        if (stop.Length == 0 && cancel.Length == 0 && presentation.Length == 0 &&
            buttons.Count(b => StartNames.Contains(Name(b), StringComparer.Ordinal)) == 1)
            return new(false, TextPresentation.Unknown, "", "", null);
        if (stop.Length != 1 || cancel.Length != 1 || presentation.Length != 1) return null;

        var toggle = presentation[0];
        string? group = Identity(toggle.Parent);
        string? target = Identity(toggle);
        string? stopId = Identity(stop[0]);
        string? cancelId = Identity(cancel[0]);
        if (group is null || target is null || stopId is null || cancelId is null ||
            group != Identity(stop[0].Parent) || group != Identity(cancel[0].Parent))
            return null;

        var p = HideNames.Contains(Name(toggle), StringComparer.Ordinal) ? TextPresentation.Visible : TextPresentation.Hidden;
        Action? call = null;
        if (toggle.Patterns.Toggle.TryGetPattern(out var togglePattern))
        {
            if (!togglePattern.ToggleState.TryGetValue(out var toggleState) ||
                toggleState != (p == TextPresentation.Hidden ? ToggleState.Off : ToggleState.On))
                return null;
            call = togglePattern.Toggle;
        }
        else if (toggle.Patterns.Invoke.TryGetPattern(out var invoke))
            call = invoke.Invoke;
        string recordingId = $"{group}|{stopId}|{cancelId}";
        return new(true, p, $"{recordingId}|{target}", recordingId, call);
    }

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

    private readonly record struct Observation(bool Recording, TextPresentation Presentation, string Identity, string RecordingIdentity, Action? Act);

    private sealed class WindowSession
    {
        internal DictationSession State { get; } = new();
        private int _generation = 1;
        private bool _idle;
        internal string Token { get { _idle = false; return _generation.ToString(System.Globalization.CultureInfo.InvariantCulture); } }
        internal bool AwaitingResult { get; set; }
        internal string? PendingRecording { get; set; }

        internal void MarkIdle()
        {
            if (_idle) return;
            _idle = true;
            _generation++;
            AwaitingResult = false;
            PendingRecording = null;
            State.Reset();
        }
    }
}
