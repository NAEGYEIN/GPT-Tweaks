using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using GptTweaks.Core;

namespace GptTweaks.Windows;

internal sealed class MainForm : Form
{
    private const int ClipboardHotkeyId = 1;
    private readonly Button _zip = new() { Text = "원본 ZIP", AutoSize = true };
    private readonly Button _split = new() { Text = "장축 분할 ZIP", AutoSize = true };
    private readonly Button _text = new() { Text = "클립보드 TXT", AutoSize = true };
    private readonly Button _cancel = new() { Text = "작업 취소", AutoSize = true, Enabled = false };
    private readonly Button _folder = new() { Text = "결과 폴더 열기", AutoSize = true, Enabled = false };
    private readonly CheckBox _hotkey = new() { Text = "클립보드 작업 단축키 사용 (Ctrl+Alt+Shift+Y)", AutoSize = true };
    private readonly CheckBox _dictation = new() { Text = "ChatGPT 받아쓰기 텍스트 자동 표시 (실험)", AutoSize = true };
    private readonly Label _status = new() { Text = "준비", AutoSize = true, MaximumSize = new(645, 0) };
    private readonly Label _uiaStatus = new() { Text = "꺼짐 · 실제 앱 호환성 미검증", AutoSize = true, MaximumSize = new(645, 0) };
    private readonly NotifyIcon _tray;
    private readonly ContextMenuStrip _menu;
    private CancellationTokenSource? _task;
    private ScopedDictation? _scope;
    private string? _lastFolder;
    private bool _registered, _exitRequested, _applyingSettings, _pickerOpen;
    private int _scopeVersion;

    internal MainForm()
    {
        Text = $"GPT Tweaks Desktop {Program.Version}";
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new(630, 405);
        ClientSize = new(660, 405);
        Font = SystemFonts.MessageBoxFont;
        var layout = new FlowLayoutPanel
        {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown, WrapContents = false,
            AutoScroll = true, Padding = new(15)
        };
        Controls.Add(layout);
        layout.Controls.Add(new Label
        {
            Text = "GPT Tweaks Desktop", AutoSize = true, Font = new Font(Font.FontFamily, 17, FontStyle.Bold),
        });
        layout.Controls.Add(new Label
        {
            Text = "선택한 파일·클립보드는 이 PC에서만 처리합니다. 변환 후 파일을 직접 첨부하세요.",
            AutoSize = true, MaximumSize = new(630, 0), Margin = new Padding(3, 4, 3, 15)
        });
        layout.Controls.Add(Row(_zip, _split, _text));
        layout.Controls.Add(Row(_cancel, _folder));
        layout.Controls.Add(_status);
        layout.Controls.Add(new Label { Text = "선택 기능", AutoSize = true, Margin = new Padding(3, 18, 3, 2) });
        layout.Controls.Add(_hotkey);
        layout.Controls.Add(_dictation);
        layout.Controls.Add(_uiaStatus);
        layout.Controls.Add(new Label
        {
            Text = "받아쓰기 표시 상태를 확인할 수 없으면 조작하지 않습니다. 녹음·첨부·전송은 실행하지 않습니다.",
            AutoSize = true, MaximumSize = new(630, 0), Margin = new Padding(3, 8, 3, 3)
        });

        _menu = new ContextMenuStrip();
        _menu.Items.Add("열기", null, (_, _) => Reveal());
        _menu.Items.Add("클립보드 변환…", null, async (_, _) => await FromClipboardAsync());
        _menu.Items.Add("종료", null, (_, _) => Exit());
        _tray = new NotifyIcon { Icon = SystemIcons.Application, Text = $"GPT Tweaks {Program.Version}", ContextMenuStrip = _menu, Visible = true };
        _tray.DoubleClick += (_, _) => Reveal();
        _zip.Click += async (_, _) => await SelectImagesAsync(split: false);
        _split.Click += async (_, _) => await SelectImagesAsync(split: true);
        _text.Click += async (_, _) => await FromClipboardAsync(textOnly: true);
        _folder.Click += (_, _) =>
        {
            if (_lastFolder is not { } folder || !Directory.Exists(folder)) return;
            try { Process.Start(new ProcessStartInfo { FileName = folder, UseShellExecute = true }); }
            catch (System.ComponentModel.Win32Exception) { _status.Text = "결과 폴더를 열지 못했습니다."; }
        };
        _cancel.Click += (_, _) => _task?.Cancel();
        _hotkey.CheckedChanged += (_, _) => { if (!_applyingSettings) ApplySettings(save: true); };
        _dictation.CheckedChanged += (_, _) => { if (!_applyingSettings) ApplySettings(save: true); };

        Shown += (_, _) =>
        {
            _applyingSettings = true;
            var settings = DesktopSettings.Load();
            _hotkey.Checked = settings.ClipboardHotkey;
            _dictation.Checked = settings.Dictation;
            _applyingSettings = false;
            ApplySettings(save: false);
        };
    }

    private static FlowLayoutPanel Row(params Control[] controls)
    {
        var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = new Padding(0, 3, 0, 3) };
        row.Controls.AddRange(controls);
        return row;
    }

    private void ApplySettings(bool save)
    {
        _applyingSettings = true;
        try
        {
            if (_hotkey.Checked && !_registered)
            {
                _registered = Native.RegisterHotKey(Handle, ClipboardHotkeyId,
                    Native.MOD_CONTROL | Native.MOD_ALT | Native.MOD_SHIFT | Native.MOD_NOREPEAT, (uint)Keys.Y);
                if (!_registered)
                {
                    _hotkey.Checked = false;
                    _status.Text = "단축키를 등록하지 못했습니다. 버튼으로 변환할 수 있습니다.";
                }
            }
            else if (!_hotkey.Checked && _registered)
            {
                Native.UnregisterHotKey(Handle, ClipboardHotkeyId);
                _registered = false;
            }
            if (_dictation.Checked && _scope is null)
            {
                int generation = ++_scopeVersion;
                try { _scope = new ScopedDictation(value => UiaStatus(generation, value)); }
                catch (InvalidOperationException)
                {
                    _dictation.Checked = false;
                    _uiaStatus.Text = "미지원 · 창 알림을 등록하지 못했습니다";
                }
            }
            else if (!_dictation.Checked && _scope is not null)
            {
                _scopeVersion++;
                _scope.Dispose();
                _scope = null;
                _uiaStatus.Text = "꺼짐 · 실제 앱 호환성 미검증";
            }
            if (save) DesktopSettings.Save(new(_hotkey.Checked, _dictation.Checked));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            _status.Text = "현재 설정은 작동하지만 다음 실행에 저장하지 못했습니다.";
        }
        finally { _applyingSettings = false; }
    }

    private void UiaStatus(int generation, string value)
    {
        try
        {
            if (!IsDisposed && IsHandleCreated)
                BeginInvoke(() => { if (generation == _scopeVersion && !IsDisposed) _uiaStatus.Text = value; });
        }
        catch (InvalidOperationException) { }
    }

    private void Reveal()
    {
        if (IsDisposed || _exitRequested) return;
        Show();
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }

    private async Task SelectImagesAsync(bool split)
    {
        if (_task is not null || _pickerOpen || _exitRequested) return;
        _pickerOpen = true;
        string? output;
        string[] paths;
        try
        {
            using var input = new OpenFileDialog
            {
                Title = "이미지 원본 선택", Multiselect = true, CheckFileExists = true,
                Filter = "이미지|*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.tif;*.tiff;*.apng;*.heic;*.avif"
            };
            if (input.ShowDialog(this) != DialogResult.OK) return;
            paths = input.FileNames;
            output = PickDestination("zip", split ? "분할-이미지" : "원본-이미지");
        }
        finally { _pickerOpen = false; }
        if (output is not null)
            await RunWorkAsync(token => LocalFiles.WriteZipAsync(output, paths, split, split ? new WicTileCodec() : null, token));
    }

    private async Task FromClipboardAsync(bool textOnly = false)
    {
        if (_task is not null || _pickerOpen || _exitRequested) return;
        Reveal();
        string[]? paths = null;
        string? text = null;
        Image? bitmap = null;
        _pickerOpen = true;
        string? output;
        try
        {
            // Only this explicit button or the optional app hotkey reads the clipboard.
            IDataObject? snapshot = Clipboard.GetDataObject();
            if (!textOnly && snapshot?.GetDataPresent(DataFormats.FileDrop, autoConvert: false) == true)
                paths = snapshot.GetData(DataFormats.FileDrop, autoConvert: false) as string[];
            else if (!textOnly && snapshot?.GetDataPresent(DataFormats.Bitmap) == true)
                bitmap = snapshot.GetData(DataFormats.Bitmap) as Image;

            if (paths is not { Length: > 0 } && bitmap is null && snapshot?.GetDataPresent(DataFormats.UnicodeText) == true)
                text = snapshot.GetData(DataFormats.UnicodeText) as string;
            if (paths is not { Length: > 0 } && bitmap is null && string.IsNullOrEmpty(text))
            {
                _status.Text = textOnly ? "클립보드에 텍스트가 없습니다." : "클립보드에 처리할 파일·이미지·텍스트가 없습니다.";
                return;
            }
            if (bitmap is not null && (long)bitmap.Width * bitmap.Height > LocalFiles.MaxDecodePixels)
                throw new InvalidDataException("클립보드 이미지가 픽셀 한도를 넘습니다. 원본 파일을 선택하세요.");
            output = PickDestination(text is not null ? "txt" : "zip", text is not null ? "붙여넣은-텍스트" :
                bitmap is not null ? "클립보드-픽셀" : "클립보드-원본");
        }
        catch (Exception e) when (e is ExternalException or InvalidDataException or System.Threading.ThreadStateException)
        {
            bitmap?.Dispose();
            _status.Text = e is InvalidDataException ? e.Message : "다른 앱이 사용 중이거나 클립보드를 읽을 수 없습니다.";
            return;
        }
        finally { _pickerOpen = false; }

        using (bitmap)
        {
            if (output is null) return;
            if (text is not null) await RunWorkAsync(token => LocalFiles.WriteTextAsync(output, text, token));
            else if (paths is { Length: > 0 })
                await RunWorkAsync(token => LocalFiles.WriteZipAsync(output, paths, split: false, cancellation: token));
            else if (bitmap is not null)
                await RunWorkAsync(async token =>
                {
                    string directory = Directory.CreateTempSubdirectory("gpt-tweaks-").FullName;
                    string path = Path.Combine(directory, "클립보드-픽셀-파생본.png");
                    try
                    {
                        token.ThrowIfCancellationRequested();
                        bitmap.Save(path, ImageFormat.Png);
                        return await LocalFiles.WriteZipAsync(output, [path], split: false, cancellation: token);
                    }
                    finally
                    {
                        try { if (File.Exists(path)) File.Delete(path); Directory.Delete(directory); }
                        catch (IOException) { } catch (UnauthorizedAccessException) { }
                    }
                });
        }
    }

    private string? PickDestination(string suffix, string label)
    {
        using var output = new SaveFileDialog
        {
            Title = "결과 파일 저장", FileName = $"{label}-{DateTime.Now:yyyyMMdd-HHmmss}.{suffix}",
            Filter = $"{suffix.ToUpperInvariant()} 파일|*.{suffix}", DefaultExt = suffix, AddExtension = true,
            CheckPathExists = true, OverwritePrompt = false
        };
        return output.ShowDialog(this) == DialogResult.OK ? output.FileName : null;
    }

    private async Task RunWorkAsync(Func<CancellationToken, Task<LocalResult>> work)
    {
        using var task = new CancellationTokenSource();
        _task = task;
        _cancel.Enabled = true;
        _zip.Enabled = _split.Enabled = _text.Enabled = false;
        _status.Text = "로컬에서 처리 중…";
        try
        {
            LocalResult result = await Task.Run(() => work(task.Token), task.Token);
            _lastFolder = Path.GetDirectoryName(result.Path);
            _folder.Enabled = _lastFolder is not null;
            _status.Text = $"저장 완료 · {Path.GetFileName(result.Path)} · 원본 {result.Originals}개" +
                (result.Slices > 0 ? $", 조각 {result.Slices}개" : "");
        }
        catch (OperationCanceledException) { _status.Text = "작업을 취소했습니다. 원본은 변경하지 않았습니다."; }
        catch (InvalidDataException e) { _status.Text = e.Message; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ExternalException or
            NotSupportedException or ArgumentException or System.IO.FileFormatException)
        {
            _status.Text = "파일을 처리하지 못했습니다. 원본 형식, 저장 폴더, 파일 이름과 여유 공간을 확인하세요.";
        }
        finally
        {
            _task = null;
            _cancel.Enabled = false;
            _zip.Enabled = _split.Enabled = _text.Enabled = true;
            if (_exitRequested && !IsDisposed) Close();
        }
    }

    private void Exit()
    {
        _exitRequested = true;
        if (_task is not null) { _task.Cancel(); return; }
        Close();
    }

    protected override void WndProc(ref Message m)
    {
        if (_registered && m.Msg == Native.HotkeyMessage && m.WParam.ToInt32() == ClipboardHotkeyId)
            BeginInvoke(async () => await FromClipboardAsync());
        base.WndProc(ref m);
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
            _task?.Cancel();
            if (_registered) Native.UnregisterHotKey(Handle, ClipboardHotkeyId);
            _registered = false;
            _scopeVersion++;
            _scope?.Dispose();
            _scope = null;
            _tray.Visible = false;
            _tray.Dispose();
            _menu.Dispose();
        }
        base.OnFormClosing(e);
    }
}
