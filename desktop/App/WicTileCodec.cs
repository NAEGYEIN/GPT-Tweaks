using System.Buffers;
using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using GptTweaks.Core;

namespace GptTweaks.Windows;

internal sealed class WicTileCodec : IImageTileCodec
{
    public ITileImage Open(Stream input, RawImageSize header)
    {
        var decoder = BitmapDecoder.Create(input, BitmapCreateOptions.DelayCreation | BitmapCreateOptions.PreservePixelFormat,
            BitmapCacheOption.None);
        if (decoder.Frames.Count != 1) throw new InvalidDataException("단일 프레임 PNG/JPEG만 분할할 수 있습니다.");
        BitmapFrame frame = decoder.Frames[0];
        if (frame.PixelWidth != header.Width || frame.PixelHeight != header.Height)
            throw new InvalidDataException("이미지 헤더와 디코더 크기가 일치하지 않습니다.");

        int orientation = 1;
        if (frame.Metadata is BitmapMetadata metadata)
        {
            foreach (var query in new[] { "/app1/ifd/{ushort=274}", "/ifd/{ushort=274}" })
            {
                try
                {
                    if (metadata.ContainsQuery(query) && metadata.GetQuery(query) is ushort value && value is >= 1 and <= 8)
                    {
                        orientation = value;
                        break;
                    }
                }
                catch (NotSupportedException) { }
            }
        }
        BitmapSource source = frame.Format == PixelFormats.Bgra32 ? frame :
            new FormatConvertedBitmap(frame, PixelFormats.Bgra32, null, 0);
        return new WicImage(source, new(header.Width, header.Height, orientation));
    }

    private sealed class WicImage(BitmapSource source, OrientedGeometry geometry) : ITileImage
    {
        public int Width => geometry.Width;
        public int Height => geometry.Height;

        public void WritePngSlice(Stream output, int y, int height, CancellationToken cancellation)
        {
            cancellation.ThrowIfCancellationRequested();
            if (y < 0 || height <= 0 || y > Height - height) throw new ArgumentOutOfRangeException(nameof(y));
            var corners = new[] { geometry.ToRaw(0, y), geometry.ToRaw(Width - 1, y),
                geometry.ToRaw(0, y + height - 1), geometry.ToRaw(Width - 1, y + height - 1) };
            int left = corners.Min(p => p.X), top = corners.Min(p => p.Y);
            int rw = corners.Max(p => p.X) - left + 1, rh = corners.Max(p => p.Y) - top + 1;
            int sourceStride = checked(rw * 4), targetStride = checked(Width * 4);
            int bytes = checked(targetStride * height);
            // No full-size second pixel copy. Keep each strip bounded even when the source is rotated.
            if (bytes > 48 * 1024 * 1024) throw new InvalidDataException("이미지 한 조각이 메모리 한도를 넘습니다.");
            byte[] from = ArrayPool<byte>.Shared.Rent(bytes);
            byte[] to = ArrayPool<byte>.Shared.Rent(bytes);
            try
            {
                source.CopyPixels(new Int32Rect(left, top, rw, rh), from, sourceStride, 0);
                for (int sy = 0; sy < height; sy++)
                {
                    cancellation.ThrowIfCancellationRequested();
                    for (int x = 0; x < Width; x++)
                    {
                        var (sx, ry) = geometry.ToRaw(x, y + sy);
                        int src = (ry - top) * sourceStride + (sx - left) * 4;
                        int dst = sy * targetStride + x * 4;
                        from.AsSpan(src, 4).CopyTo(to.AsSpan(dst, 4));
                    }
                }
                var bitmap = BitmapSource.Create(Width, height, 96, 96, PixelFormats.Bgra32, null, to, targetStride);
                var png = new PngBitmapEncoder();
                png.Frames.Add(BitmapFrame.Create(bitmap));
                // WIC encoders may seek. ZIP entry streams do not support seeking.
                // Stage only this strip in a private delete-on-close file.
                string scratch = Path.Combine(Path.GetTempPath(), $"gpt-tweaks-strip-{Guid.NewGuid():N}.png");
                using var encoded = new FileStream(scratch, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None,
                    64 * 1024, FileOptions.DeleteOnClose | FileOptions.SequentialScan);
                png.Save(encoded);
                encoded.Position = 0;
                byte[] transfer = ArrayPool<byte>.Shared.Rent(64 * 1024);
                try
                {
                    int count;
                    while ((count = encoded.Read(transfer, 0, 64 * 1024)) != 0)
                    {
                        cancellation.ThrowIfCancellationRequested();
                        output.Write(transfer, 0, count);
                    }
                }
                finally { ArrayPool<byte>.Shared.Return(transfer, clearArray: true); }
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(from, clearArray: true);
                ArrayPool<byte>.Shared.Return(to, clearArray: true);
            }
        }

        public void Dispose() { }
    }
}
