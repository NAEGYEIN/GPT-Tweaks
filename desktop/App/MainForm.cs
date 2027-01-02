using System.Drawing;
using System.Windows.Forms;

namespace GptTweaks.Windows;

internal sealed class MainForm : Form
{
    private readonly CheckBox _dictation = new() { Text = "검증된 앱에서만 받아쓰기 글 자동 표시", AutoSize = true };
    private readonly Button _observe = new() { Text = "받아쓰기 상태 관찰", AutoSize = true };
    private readonly Label _status = new() { AutoSize = true, MaximumSize = new(560, 0) };
    private readonly Label _evidence = new() { AutoSize = true, MaximumSize = new(560, 0), Visible = false };
    private readonly System.Windows.Forms.Timer _observationLimit = new() { Interval = 45_000 };
    private readonly NotifyIcon _tray;
    private readonly ContextMenuStrip _menu;
    private ScopedDictation? _scope;
    private bool _exitRequested, _updatingUi, _observing, _stopping;
    private int _scopeVersion;

    internal MainForm()
    {
        Text = $"GPT Tweaks Desktop {Program.Version}";
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new(540, 275);
        ClientSize = new(605, 280);
        Font = SystemFonts.MessageBoxFont;
        var layout = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false,
            AutoScroll = true, Padding = new(15)
        };
        Controls.Add(layout);
        layout.Controls.Add(new Label
        {
            Text = "GPT Tweaks Desktop", AutoSize = true, Font = new Font(Font.FontFamily, 17, FontStyle.Bold)
        });
        layout.Controls.Add(new Label
        {
            Text = "Windows 앱의 자동 드롭 변환은 미지원입니다. ChatGPT의 기본 첨부 동작은 그대로입니다.",
            AutoSize = true, MaximumSize = new(560, 0), Margin = new Padding(3, 8, 3, 14)
        });
        layout.Controls.Add(_dictation);
        layout.Controls.Add(_status);
        layout.Controls.Add(_observe);
        layout.Controls.Add(_evidence);
        layout.Controls.Add(new Label
        {
            Text = "새 읽기 전용 조회는 최대 45초입니다. 진행 중인 시스템 조회의 반환·정리를 기다릴 수 있습니다. 공식 ChatGPT 앱을 전경에 두고 사용자가 직접 조작하세요. 최근 접근성 후보만 이 창의 메모리에 남으며 오디오·받아쓴 내용은 읽거나 저장하지 않습니다.",
            AutoSize = true, MaximumSize = new(560, 0), Margin = new Padding(3, 7, 3, 3)
        });

        _menu = new ContextMenuStrip();
        _menu.Items.Add("열기", null, (_, _) => Reveal());
        _menu.Items.Add("종료", null, (_, _) => { _exitRequested = true; Close(); });
        _tray = new NotifyIcon { Icon = SystemIcons.Application, Text = $"GPT Tweaks {Program.Version}", ContextMenuStrip = _menu, Visible = true };
        _tray.DoubleClick += (_, _) => Reveal();

        // 0.10 settings stay on disk for rollback; old experimental opt-ins are never reused.
        _status.Text = DefaultStatus;
        UpdateUi();
        _observe.Click += (_, _) =>
        {
            if (_observing) StopScope("관찰 종료 · 자동 조작 없음");
            else StartScope(observeOnly: true);
        };
        _dictation.CheckedChanged += (_, _) =>
        {
            if (_updatingUi) return;
            if (_dictation.Checked) StartScope(observeOnly: false);
            else StopScope(DefaultStatus);
        };
        _observationLimit.Tick += (_, _) => StopScope("관찰 시간 종료 · 자동 조작 없음");
    }

    private static string DefaultStatus => ScopedDictation.HasVerifiedProfiles
        ? "꺼짐 · 검증된 앱만 켤 수 있습니다."
        : "자동 표시 미지원 · 실제 호환성이 검증된 앱 빌드가 없습니다.";

    private void StartScope(bool observeOnly)
    {
        if (_scope is not null || _exitRequested || (!observeOnly && !ScopedDictation.HasVerifiedProfiles))
        {
            UpdateUi();
            return;
        }
        int id = ++_scopeVersion;
        _observing = observeOnly;
        _evidence.Visible = false;
        _evidence.Text = "";
        _status.Text = observeOnly ? "관찰 대기 · 공식 ChatGPT 앱을 전경에 두세요." : "대기 · 검증된 공식 앱만 확인";
        try
        {
            _scope = new ScopedDictation(observeOnly,
                message => OnWorkerStatus(id, message), evidence => OnWorkerEvidence(id, evidence), () => OnWorkerExit(id));
            if (observeOnly) _observationLimit.Start();
        }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception)
        {
            _observing = false;
            _status.Text = "미지원 · 현재 환경에서 창 알림을 등록하지 못했습니다.";
        }
        UpdateUi();
    }

    private void StopScope(string message)
    {
        _observationLimit.Stop();
        _stopping = _scope is not null;
        _status.Text = _observing && _stopping
            ? "관찰 중지 · 진행 중인 조회의 반환·정리 대기 · 자동 조작 없음" : message;
        _scope?.Dispose();
        UpdateUi();
    }

    private void OnWorkerStatus(int generation, string value) => OnUi(() =>
    {
        if (generation == _scopeVersion && !_stopping) _status.Text = value;
    });

    private void OnWorkerEvidence(int generation, string value) => OnUi(() =>
    {
        if (generation != _scopeVersion || _stopping || !_observing) return;
        _evidence.Text = $"최근 관찰 후보 (최신순, 현재 상태 아님)\n{value}";
        _evidence.Visible = true;
    });

    private void OnWorkerExit(int generation) => OnUi(() =>
    {
        if (generation != _scopeVersion) return;
        _observationLimit.Stop();
        if (_observing) _status.Text = "관찰 종료 · 자동 조작 없음";
        _scope?.Dispose();
        _scope = null;
        _observing = _stopping = false;
        UpdateUi();
    });

    private void OnUi(Action action)
    {
        try
        {
            if (!IsDisposed && IsHandleCreated)
                BeginInvoke(() => { if (!IsDisposed && !_exitRequested) action(); });
        }
        catch (InvalidOperationException) { }
    }

    private void UpdateUi()
    {
        _updatingUi = true;
        _dictation.Checked = _scope is not null && !_observing && !_stopping;
        _dictation.Enabled = !_stopping && !_observing && ScopedDictation.HasVerifiedProfiles;
        _observe.Text = _observing ? "관찰 중지" : "받아쓰기 상태 관찰";
        _observe.Enabled = !_stopping && (_scope is null || _observing);
        _updatingUi = false;
    }

    private void Reveal()
    {
        if (IsDisposed || _exitRequested) return;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!_exitRequested && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            Hide();
        }
        else
        {
            _scopeVersion++;
            _observationLimit.Dispose();
            _scope?.Dispose();
            _scope = null;
            _tray.Visible = false;
            _tray.Dispose();
            _menu.Dispose();
        }
        base.OnFormClosing(e);
    }
}
