using System.Buffers.Binary;

namespace GptTweaks.Core;

public static class ImageHeaders
{
    private const int MaxHeader = 1024 * 1024;

    public static RawImageSize? TryRead(Stream input)
    {
        long origin = input.Position;
        Span<byte> header = stackalloc byte[24];
        int read = input.ReadAtLeast(header, header.Length, false);
        if (read >= 8 && header[..8].SequenceEqual(new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 }))
        {
            if (read < 24 || BinaryPrimitives.ReadUInt32BigEndian(header[8..]) != 13 || !header[12..16].SequenceEqual("IHDR"u8))
                throw new InvalidDataException("PNG 헤더를 읽을 수 없습니다.");
            return Validate(BinaryPrimitives.ReadInt32BigEndian(header[16..]), BinaryPrimitives.ReadInt32BigEndian(header[20..]));
        }
        if (read < 2 || header[0] != 255 || header[1] != 216)
            return null;
        input.Position = origin + 2;
        Span<byte> segment = stackalloc byte[7];
        while (input.Position - origin < MaxHeader)
        {
            if (input.ReadByte() != 255) break;
            int marker;
            do { marker = input.ReadByte(); } while (marker == 255 && input.Position - origin < MaxHeader);
            if (marker < 0 || marker is 0 or 0xd9 or 0xda) break;
            if (marker == 1 || marker is >= 0xd0 and <= 0xd7) continue;
            if (input.ReadAtLeast(segment[..2], 2, false) != 2) break;
            int length = BinaryPrimitives.ReadUInt16BigEndian(segment);
            if (length < 2 || length - 2 > input.Length - input.Position || input.Position - origin + length - 2 >= MaxHeader) break;
            if (marker is >= 0xc0 and <= 0xcf and not (0xc4 or 0xc8 or 0xcc))
            {
                if (length < 8 || input.ReadAtLeast(segment[..5], 5, false) != 5) break;
                return Validate(BinaryPrimitives.ReadUInt16BigEndian(segment[3..]), BinaryPrimitives.ReadUInt16BigEndian(segment[1..]));
            }
            input.Seek(length - 2, SeekOrigin.Current);
        }
        throw new InvalidDataException("JPEG 크기를 읽을 수 없습니다. 원본 ZIP으로 저장하세요.");
    }

    private static RawImageSize Validate(int width, int height)
        => width > 0 && height > 0 ? new(width, height) : throw new InvalidDataException("이미지 크기가 유효하지 않습니다.");
}

public readonly record struct OrientedGeometry(int RawWidth, int RawHeight, int ExifOrientation)
{
    public int Width => ExifOrientation is >= 5 and <= 8 ? RawHeight : RawWidth;
    public int Height => ExifOrientation is >= 5 and <= 8 ? RawWidth : RawHeight;

    public (int X, int Y) ToRaw(int x, int y) => ExifOrientation switch
    {
        2 => (RawWidth - 1 - x, y),
        3 => (RawWidth - 1 - x, RawHeight - 1 - y),
        4 => (x, RawHeight - 1 - y),
        5 => (y, x),
        6 => (y, RawHeight - 1 - x),
        7 => (RawWidth - 1 - y, RawHeight - 1 - x),
        8 => (RawWidth - 1 - y, x),
        _ => (x, y)
    };
}
