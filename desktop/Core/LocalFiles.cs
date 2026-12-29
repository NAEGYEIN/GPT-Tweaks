using System.Buffers;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace GptTweaks.Core;

public interface ITileImage : IDisposable
{
    int Width { get; }
    int Height { get; }
    void WritePngSlice(Stream output, int y, int height, CancellationToken cancellation);
}

public interface IImageTileCodec
{
    ITileImage Open(Stream input, RawImageSize header);
}

public readonly record struct RawImageSize(int Width, int Height)
{
    public long Pixels => (long)Width * Height;
}

public readonly record struct LocalResult(string Path, int Originals, int Slices, long Bytes);

public static class LocalFiles
{
    public const long MaxOriginalBytes = 500L * 1024 * 1024;
    public const long MaxResultBytes = 512L * 1024 * 1024;
    public const long MaxDecodePixels = 16_000_000;
    public const int MaxWidth = 8192;
    public const int MaxHeight = 32768;
    public const long MaxDerivedBytesPerImage = 64L * 1024 * 1024;
    public const int MaxEntries = 256;
    public const int MaxSlices = 256;
    public const int MaxSlicesPerImage = 24;
    public static bool IsLongImage(int width, int height) => width >= 690 && (long)height * 9 >= (long)width * 20;

    public static int TileHeight(int width)
    {
        if (width < 1) throw new ArgumentOutOfRangeException(nameof(width));
        return (int)Math.Min(2048, ((long)width * 20 + 4) / 9);
    }

    public static async Task<LocalResult> WriteTextAsync(string output, string text, CancellationToken cancellation = default)
    {
        ArgumentNullException.ThrowIfNull(text);
        var encoder = new UTF8Encoding(false, true);
        if (encoder.GetByteCount(text) > MaxOriginalBytes)
            throw new InvalidDataException("텍스트가 500 MiB 제한을 넘습니다.");
        return await WriteNewAsync(output, async (stream, token) =>
        {
            await using var writer = new StreamWriter(stream, encoder, 64 * 1024, leaveOpen: true);
            await writer.WriteAsync(text.AsMemory(), token).ConfigureAwait(false);
            await writer.FlushAsync(token).ConfigureAwait(false);
            return (1, 0);
        }, cancellation).ConfigureAwait(false);
    }

    public static async Task<LocalResult> WriteZipAsync(
        string output, IReadOnlyList<string> inputs, bool split, IImageTileCodec? codec = null,
        CancellationToken cancellation = default)
    {
        ArgumentNullException.ThrowIfNull(inputs);
        if (inputs.Count is < 1 or > MaxEntries)
            throw new InvalidDataException("원본을 1개 이상 256개 이하로 선택하세요.");
        if (split) ArgumentNullException.ThrowIfNull(codec);
        string[] paths = inputs.Select(Path.GetFullPath).ToArray();
        var total = 0L;
        foreach (string path in paths)
        {
            cancellation.ThrowIfCancellationRequested();
            var info = new FileInfo(path);
            if (!info.Exists) throw new FileNotFoundException("원본 파일을 찾지 못했습니다.");
            total = checked(total + info.Length);
            if (total > MaxOriginalBytes) throw new InvalidDataException("원본 합계가 500 MiB 제한을 넘습니다.");
        }

        return await WriteNewAsync(output, async (stream, token) =>
        {
            var manifests = new List<ImageManifest>();
            int slices = 0;
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            long copiedBytes = 0;
            using (var archive = new ZipArchive(stream, ZipArchiveMode.Create, leaveOpen: true))
            {
                for (int i = 0; i < paths.Length; i++)
                {
                    token.ThrowIfCancellationRequested();
                    string path = paths[i];
                    string basename = UniqueArchiveName(Path.GetFileName(path), i + 1, names);
                    string member = split ? $"original/{basename}" : basename;
                    await using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read,
                        64 * 1024, FileOptions.Asynchronous | FileOptions.SequentialScan);
                    var original = archive.CreateEntry(member, CompressionLevel.NoCompression);
                    original.LastWriteTime = FixedZipTime;
                    string sha;
                    await using (Stream destination = original.Open())
                    {
                        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                        byte[] rented = ArrayPool<byte>.Shared.Rent(64 * 1024);
                        try
                        {
                            int count;
                            while ((count = await input.ReadAsync(rented.AsMemory(0, 64 * 1024), token).ConfigureAwait(false)) != 0)
                            {
                                copiedBytes += count;
                                if (copiedBytes > MaxOriginalBytes)
                                    throw new InvalidDataException("처리 중 원본이 500 MiB 제한을 넘었습니다.");
                                hash.AppendData(rented, 0, count);
                                await destination.WriteAsync(rented.AsMemory(0, count), token).ConfigureAwait(false);
                            }
                            sha = Convert.ToHexStringLower(hash.GetHashAndReset());
                        }
                        finally { ArrayPool<byte>.Shared.Return(rented, clearArray: true); }
                    }
                    if (!split) continue;

                    input.Position = 0;
                    var rawSize = ImageHeaders.TryRead(input);
                    var tiles = new List<SliceManifest>();
                    int? width = null, height = null;
                    if (rawSize is { } raw && (IsLongImage(raw.Width, raw.Height) || IsLongImage(raw.Height, raw.Width)))
                    {
                        if (raw.Pixels > MaxDecodePixels || raw.Width > MaxHeight || raw.Height > MaxHeight)
                            throw new InvalidDataException("이미지의 픽셀 수가 분할 한도를 넘습니다. 원본 ZIP으로 저장하세요.");
                        input.Position = 0;
                        using var image = codec!.Open(input, raw);
                        width = image.Width;
                        height = image.Height;
                        if (width <= 0 || height <= 0 || (long)width * height != raw.Pixels ||
                            width > MaxHeight || height > MaxHeight)
                            throw new InvalidDataException("이미지 방향 또는 크기를 확인할 수 없습니다.");
                        if (IsLongImage(width.Value, height.Value))
                        {
                            if (width.Value > MaxWidth)
                                throw new InvalidDataException("이미지 폭이 분할 한도를 넘습니다. 원본 ZIP으로 저장하세요.");
                            long derivedBytes = 0;
                            int chunk = TileHeight(width.Value);
                            int required = (height.Value + chunk - 1) / chunk;
                            if (required > MaxSlicesPerImage || required > MaxSlices - slices)
                                throw new InvalidDataException("조각 개수가 한도를 넘습니다. 원본 ZIP으로 저장하세요.");
                            for (int y = 0; y < height.Value; y += chunk)
                            {
                                token.ThrowIfCancellationRequested();
                                int h = Math.Min(chunk, height.Value - y);
                                int order = tiles.Count + 1;
                                string name = $"tiles/{i + 1:D4}/{order:D3}.png";
                                var tile = archive.CreateEntry(name, CompressionLevel.NoCompression);
                                tile.LastWriteTime = FixedZipTime;
                                using (Stream destination = tile.Open())
                                using (var boundedTile = new BoundedWriteStream(destination, MaxDerivedBytesPerImage - derivedBytes,
                                    "한 이미지의 분할 결과가 64 MiB를 넘습니다. 원본 ZIP으로 저장하세요."))
                                {
                                    image.WritePngSlice(boundedTile, y, h, token);
                                    derivedBytes += boundedTile.BytesWritten;
                                }
                                tiles.Add(new(name, 0, y, width.Value, h));
                                slices++;
                            }
                        }
                    }
                    manifests.Add(tiles.Count == 0 ? new(member, null, null, null, null, "original-only") :
                        new(member, width, height, sha, tiles, null));
                }
                if (split)
                {
                    if (slices == 0)
                        throw new InvalidDataException("분할할 장축 PNG/JPEG가 없습니다. 원본 ZIP으로 저장하세요.");
                    var manifest = archive.CreateEntry("manifest.json", CompressionLevel.NoCompression);
                    manifest.LastWriteTime = FixedZipTime;
                    await using var destination = manifest.Open();
                    await JsonSerializer.SerializeAsync(destination, new
                    {
                        mode = "split", version = 1, files = manifests
                    }, JsonOptions, token).ConfigureAwait(false);
                }
            }
            return (paths.Length, slices);
        }, cancellation).ConfigureAwait(false);
    }

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull
    };
    private static readonly DateTimeOffset FixedZipTime = new(2000, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private sealed record ImageManifest(string Original, int? Width, int? Height, string? Sha256, IReadOnlyList<SliceManifest>? Tiles, string? Status);
    private sealed record SliceManifest(string Path, int X, int Y, int Width, int Height);

    private static string UniqueArchiveName(string name, int index, HashSet<string> used)
    {
        var builder = new StringBuilder(240);
        foreach (Rune rune in name.EnumerateRunes())
        {
            string value = Rune.IsControl(rune) || rune.Value is '/' or '\\' or ':' ? "_" : rune.ToString();
            if (value.Length > 240 - builder.Length) break;
            builder.Append(value);
        }
        string safe = builder.ToString();
        if (safe is "" or "." or "..") safe = $"image-{index}";
        if (used.Add(safe)) return safe;
        int dot = safe.LastIndexOf('.');
        string stem = dot > 0 ? safe[..dot] : safe;
        string extension = dot > 0 ? safe[dot..] : "";
        for (int copy = 2; ; copy++)
        {
            string next = $"{stem}-{copy}{extension}";
            if (used.Add(next)) return next;
        }
    }

    private static async Task<LocalResult> WriteNewAsync(
        string output, Func<Stream, CancellationToken, Task<(int Originals, int Slices)>> write, CancellationToken cancellation)
    {
        string fullPath = Path.GetFullPath(output);
        if (File.Exists(fullPath) || Directory.Exists(fullPath))
            throw new IOException("기존 파일을 덮어쓰지 않습니다. 다른 이름을 지정하세요.");
        string? directory = Path.GetDirectoryName(fullPath);
        if (directory is null || !Directory.Exists(directory))
            throw new DirectoryNotFoundException("저장 폴더를 확인하세요.");
        string temp = Path.Combine(directory, $".gpt-tweaks-{Guid.NewGuid():N}.partial");
        bool committed = false;
        try
        {
            cancellation.ThrowIfCancellationRequested();
            (int originals, int slices) result;
            long bytes;
            await using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 64 * 1024, FileOptions.Asynchronous))
            {
                using var bounded = new BoundedWriteStream(file, MaxResultBytes);
                result = await write(bounded, cancellation).ConfigureAwait(false);
                cancellation.ThrowIfCancellationRequested();
                await file.FlushAsync(cancellation).ConfigureAwait(false);
                bytes = file.Length;
            }
            cancellation.ThrowIfCancellationRequested();
            File.Move(temp, fullPath, overwrite: false);
            committed = true;
            return new(fullPath, result.originals, result.slices, bytes);
        }
        finally
        {
            if (!committed && File.Exists(temp))
            {
                try { File.Delete(temp); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }

    private sealed class BoundedWriteStream(Stream inner, long max, string failure = "생성된 결과가 512 MiB 제한을 넘습니다.") : Stream
    {
        internal long BytesWritten { get; private set; }
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => inner.Flush();
        public override Task FlushAsync(CancellationToken token) => inner.FlushAsync(token);
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();

        private void Check(int count)
        {
            if (count < 0 || count > max - BytesWritten)
                throw new InvalidDataException(failure);
        }

        public override void Write(byte[] buffer, int offset, int count) { Check(count); inner.Write(buffer, offset, count); BytesWritten += count; }
        public override void Write(ReadOnlySpan<byte> buffer) { Check(buffer.Length); inner.Write(buffer); BytesWritten += buffer.Length; }
        public override void WriteByte(byte value) { Check(1); inner.WriteByte(value); BytesWritten++; }
        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken token = default)
        {
            Check(buffer.Length);
            await inner.WriteAsync(buffer, token).ConfigureAwait(false);
            BytesWritten += buffer.Length;
        }
        public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken token)
            => WriteAsync(buffer.AsMemory(offset, count), token).AsTask();
    }
}
