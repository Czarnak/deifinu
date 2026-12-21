using System.Buffers.Binary;
using System.Globalization;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Xml;

namespace Deifinu.Core.Graphics;

public sealed record DecodedGraphic(
    int Id,
    string Format,
    int? Width,
    int? Height,
    byte[] Data,
    string Sha256
);

/// <summary>When truncated, the skipped count is a lower bound.</summary>
public sealed record ImageLibraryDecodeResult(
    IReadOnlyList<DecodedGraphic> Graphics,
    IReadOnlyList<GraphicsDiagnostic> Diagnostics,
    int SkippedCount,
    bool Truncated = false
);

/// <summary>Reads the neutral resource library from legacy image-library XML output.</summary>
public static class ImageLibraryDecoder
{
    public const int DefaultMaximumImageBytes = 32 * 1024 * 1024;

    // Keep these ceilings in step with the maximum bundle size and entry count.
    public const long DefaultMaximumTotalImageBytes = 128L * 1024 * 1024;
    public const int DefaultMaximumEntries = 8192;
    private const string RdfNamespace = "http://www.siemens.com/rdf";
    private const string XmlSchemaInstance = "http://www.w3.org/2001/XMLSchema-instance";
    private const string SvgNamespace = "http://www.w3.org/2000/svg";
    private const int ResourceBufferSize = 8192;

    public static ImageLibraryDecodeResult Decode(
        Stream neutralLibraryXml,
        CancellationToken cancellationToken = default,
        int maximumImageBytes = DefaultMaximumImageBytes,
        long maximumTotalImageBytes = DefaultMaximumTotalImageBytes,
        int maximumEntries = DefaultMaximumEntries
    )
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maximumImageBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maximumTotalImageBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maximumEntries);
        cancellationToken.ThrowIfCancellationRequested();
        using var reader = OpenLibrary(neutralLibraryXml);
        var graphics = new Dictionary<int, DecodedGraphic>();
        var seenIds = new HashSet<int>();
        var diagnostics = new List<GraphicsDiagnostic>();
        var skipped = 0;
        var entriesRead = 0;
        var retainedBytes = 0L;
        var truncated = false;

        while (reader.Read())
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!IsImageEntry(reader))
                continue;

            if (entriesRead == maximumEntries)
            {
                diagnostics.Add(
                    new(
                        "image-library-limit-reached",
                        $"The neutral image library exceeds the {maximumEntries}-entry limit. The total number of skipped entries is unknown."
                    )
                );
                truncated = true;
                break;
            }

            entriesRead++;
            var entry = ReadEntry(reader, maximumImageBytes, cancellationToken);
            if (entry.Id is not { } id)
            {
                diagnostics.Add(
                    new("invalid-graphic-id", "An image library entry has no valid element ID.")
                );
                skipped++;
                continue;
            }

            if (!seenIds.Add(id))
            {
                diagnostics.Add(
                    new(
                        "duplicate-graphic-id",
                        $"Image ID {id} appears more than once in the neutral library.",
                        id
                    )
                );
                if (graphics.Remove(id, out var previous))
                {
                    retainedBytes -= previous.Data.LongLength;
                    skipped++;
                }
                skipped++;
                continue;
            }

            if (entry.Graphic is { } graphic)
            {
                if (graphic.Data.LongLength > maximumTotalImageBytes - retainedBytes)
                {
                    diagnostics.Add(
                        new(
                            "image-library-limit-reached",
                            $"Image ID {id} would exceed the {maximumTotalImageBytes}-byte library limit. The total number of skipped entries is unknown.",
                            id
                        )
                    );
                    truncated = true;
                    break;
                }

                graphics.Add(id, graphic);
                retainedBytes += graphic.Data.LongLength;
                continue;
            }

            diagnostics.Add(
                new("unreadable-graphic", $"Image ID {id} could not be decoded. {entry.Error}", id)
            );
            skipped++;
        }

        if (truncated)
            skipped++;
        return new(
            graphics.Values.OrderBy(graphic => graphic.Id).ToArray(),
            diagnostics,
            skipped,
            truncated
        );
    }

    public static GraphicsDiagnostic? InspectLanguageLibrary(
        string fileName,
        Stream decodedLibraryXml,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        using var reader = OpenLibrary(decodedLibraryXml);
        while (reader.Read())
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (IsImageEntry(reader))
                return new(
                    "language-library-ignored",
                    $"The language-specific image library '{Path.GetFileName(fileName)}' contains entries. Graphics use the neutral library."
                );
        }

        return null;
    }

    private static XmlReader OpenLibrary(Stream stream)
    {
        var reader = CreateReader(stream, 512L * 1024 * 1024);
        try
        {
            if (
                reader.MoveToContent() != XmlNodeType.Element
                || reader.LocalName != "RDF"
                || reader.NamespaceURI != RdfNamespace
            )
                throw new XmlException("The image library does not contain a Siemens RDF root.");
            return reader;
        }
        catch
        {
            reader.Dispose();
            throw;
        }
    }

    private static XmlReader CreateReader(
        Stream stream,
        long maximumCharacters,
        DtdProcessing dtd = DtdProcessing.Prohibit
    ) =>
        XmlReader.Create(
            stream,
            new XmlReaderSettings
            {
                DtdProcessing = dtd,
                XmlResolver = null,
                MaxCharactersInDocument = maximumCharacters,
                IgnoreComments = true,
                IgnoreProcessingInstructions = true,
            }
        );

    private static bool IsImageEntry(XmlReader reader) =>
        reader.NodeType == XmlNodeType.Element
        && reader.LocalName == "data"
        && reader.NamespaceURI == RdfNamespace
        && reader.GetAttribute("type", XmlSchemaInstance) == "BinaryResourceLibraryEntry";

    private static EntryResult ReadEntry(
        XmlReader reader,
        int limit,
        CancellationToken cancellationToken
    )
    {
        int? id = null;
        string? format = null;
        byte[]? data = null;
        string? error = null;
        var readId = false;
        var readFormat = false;
        var readResource = false;

        using (var entry = reader.ReadSubtree())
        {
            entry.Read();
            entry.Read();
            while (!entry.EOF)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (
                    entry.NodeType != XmlNodeType.Element
                    || entry.Depth != 1
                    || entry.NamespaceURI != RdfNamespace
                )
                {
                    entry.Read();
                    continue;
                }

                switch (entry.LocalName)
                {
                    case "elementID":
                        var parsedId = ReadMetadata(entry);
                        var validId = int.TryParse(
                            parsedId,
                            NumberStyles.None,
                            CultureInfo.InvariantCulture,
                            out var value
                        );
                        id = !readId && validId && value > 0 ? value : null;
                        readId = true;
                        entry.Read();
                        break;

                    case "format":
                        var formatText = ReadMetadata(entry);
                        format = readFormat ? null : formatText;
                        readFormat = true;
                        entry.Read();
                        break;

                    case "resource":
                        if (readResource)
                        {
                            error ??= "The entry contains multiple resource elements.";
                            entry.Skip();
                            break;
                        }

                        readResource = true;
                        try
                        {
                            data = ReadBase64(entry, limit, cancellationToken);
                        }
                        catch (InvalidDataException ex)
                        {
                            error ??= ex.Message;
                        }
                        entry.Read();
                        break;

                    default:
                        entry.Skip();
                        break;
                }
            }
        }

        if (id is null)
            return new(null, null, null);

        try
        {
            if (error is not null)
                throw new InvalidDataException(error);
            if (data is null || data.Length == 0)
                throw new InvalidDataException("The entry has no image data.");
            if (format is not ("PNG,5" or "SVG,6"))
                throw new InvalidDataException(
                    "The entry does not declare a supported PNG or SVG format."
                );
            return new(
                id,
                ValidateGraphic(
                    id.Value,
                    format == "PNG,5" ? "png" : "svg",
                    data,
                    limit,
                    cancellationToken,
                    allowGzip: true
                ),
                null
            );
        }
        catch (InvalidDataException ex)
        {
            return new(id, null, ex.Message);
        }
    }

    internal static DecodedGraphic ValidateGraphic(
        int id,
        string format,
        byte[] data,
        int limit,
        CancellationToken cancellationToken,
        bool allowGzip
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (data.Length == 0)
            throw new InvalidDataException("The entry has no image data.");
        CheckLength(data.Length, limit);
        if (allowGzip && data is [0x1f, 0x8b, ..])
            data = Inflate(data, limit, cancellationToken);

        var (width, height) = format switch
        {
            "png" => ReadPngHeader(data),
            "svg" => ReadSvgRoot(data, cancellationToken),
            _ => throw new InvalidDataException(
                "The entry does not declare a supported PNG or SVG format."
            ),
        };
        cancellationToken.ThrowIfCancellationRequested();
        return new(
            id,
            format,
            width,
            height,
            data,
            Convert.ToHexStringLower(SHA256.HashData(data))
        );
    }

    private static string? ReadMetadata(XmlReader reader)
    {
        using var field = reader.ReadSubtree();
        field.Read();
        var text = new char[64];
        var length = 0;
        while (field.Read())
        {
            if (field.NodeType == XmlNodeType.Element)
                return null;
            if (
                field.NodeType
                is not (
                    XmlNodeType.Text
                    or XmlNodeType.CDATA
                    or XmlNodeType.Whitespace
                    or XmlNodeType.SignificantWhitespace
                )
            )
                continue;

            int count;
            while ((count = field.ReadValueChunk(text, length, text.Length - length)) != 0)
            {
                length += count;
                if (length >= text.Length - 1)
                    return null;
            }
        }

        return new string(text.AsSpan(0, length).Trim());
    }

    private static byte[] ReadBase64(
        XmlReader reader,
        int limit,
        CancellationToken cancellationToken
    )
    {
        using var resource = reader.ReadSubtree();
        using var data = new MemoryStream();
        var text = new char[ResourceBufferSize];
        var encoded = new char[ResourceBufferSize];
        var decoded = new byte[ResourceBufferSize / 4 * 3];
        var encodedLength = 0;
        var hasPadding = false;

        resource.Read();
        while (resource.Read())
        {
            if (resource.NodeType == XmlNodeType.Element)
                throw new InvalidDataException("The resource must contain base64 text.");
            if (
                resource.NodeType
                is not (
                    XmlNodeType.Text
                    or XmlNodeType.CDATA
                    or XmlNodeType.Whitespace
                    or XmlNodeType.SignificantWhitespace
                )
            )
                continue;

            int count;
            while ((count = resource.ReadValueChunk(text, 0, text.Length)) != 0)
            {
                cancellationToken.ThrowIfCancellationRequested();
                foreach (var character in text.AsSpan(0, count))
                {
                    if (character is ' ' or '\t' or '\r' or '\n')
                        continue;
                    if (hasPadding)
                        throw new InvalidDataException(
                            "The resource contains invalid base64 data."
                        );
                    encoded[encodedLength++] = character;
                    if (encodedLength == encoded.Length)
                        WriteDecodedChunk();
                }
            }
        }

        if (encodedLength > 0)
            WriteDecodedChunk();

        return data.ToArray();

        void WriteDecodedChunk()
        {
            if (
                !Convert.TryFromBase64Chars(
                    encoded.AsSpan(0, encodedLength),
                    decoded,
                    out var bytesWritten
                )
            )
                throw new InvalidDataException("The resource contains invalid base64 data.");
            CheckLength(data.Length + bytesWritten, limit);
            data.Write(decoded, 0, bytesWritten);
            hasPadding = encoded[encodedLength - 1] == '=';
            encodedLength = 0;
        }
    }

    private static byte[] Inflate(byte[] compressed, int limit, CancellationToken cancellationToken)
    {
        if (compressed.Length < 18)
            throw new InvalidDataException("The gzip image is missing its header or trailer.");
        using var input = new MemoryStream(compressed, writable: false);
        using var gzip = new GZipStream(input, CompressionMode.Decompress);
        using var data = new MemoryStream();
        var buffer = new byte[ResourceBufferSize];
        int count;
        while ((count = gzip.Read(buffer)) != 0)
        {
            cancellationToken.ThrowIfCancellationRequested();
            CheckLength(data.Length + count, limit);
            data.Write(buffer, 0, count);
        }

        if (BinaryPrimitives.ReadUInt32LittleEndian(compressed.AsSpan(^4)) != data.Length)
            throw new InvalidDataException(
                "The gzip trailer does not match the inflated image size."
            );
        return data.ToArray();
    }

    private static void CheckLength(long bytes, int limit)
    {
        if (bytes > limit)
            throw new InvalidDataException($"The image exceeds the {limit}-byte limit.");
    }

    private static (int?, int?) ReadPngHeader(ReadOnlySpan<byte> data)
    {
        ReadOnlySpan<byte> signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        if (
            data.Length < 33
            || !data.StartsWith(signature)
            || BinaryPrimitives.ReadUInt32BigEndian(data[8..]) != 13
            || !data.Slice(12, 4).SequenceEqual("IHDR"u8)
            || BinaryPrimitives.ReadUInt32BigEndian(data[29..]) != ComputeHeaderCrc(data[12..29])
        )
            throw new InvalidDataException(
                "The image does not have a valid PNG signature and IHDR chunk."
            );

        var width = BinaryPrimitives.ReadInt32BigEndian(data[16..]);
        var height = BinaryPrimitives.ReadInt32BigEndian(data[20..]);
        if (width <= 0 || height <= 0)
            throw new InvalidDataException("The PNG image has invalid dimensions.");

        var validBitDepth = data[25] switch
        {
            0 => data[24] is 1 or 2 or 4 or 8 or 16,
            2 or 4 or 6 => data[24] is 8 or 16,
            3 => data[24] is 1 or 2 or 4 or 8,
            _ => false,
        };
        if (!validBitDepth || data[26] != 0 || data[27] != 0 || data[28] > 1)
            throw new InvalidDataException("The PNG image has invalid IHDR fields.");

        return (width, height);
    }

    private static uint ComputeHeaderCrc(ReadOnlySpan<byte> chunk)
    {
        var crc = uint.MaxValue;
        foreach (var value in chunk)
        {
            crc ^= value;
            for (var bit = 0; bit < 8; bit++)
                crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xedb88320u : crc >> 1;
        }
        return ~crc;
    }

    private static (int?, int?) ReadSvgRoot(byte[] data, CancellationToken cancellationToken)
    {
        try
        {
            using var stream = new MemoryStream(data, writable: false);
            // Legacy SVGs can declare a DTD. Ignore the declaration and leave entity resolution disabled.
            using var reader = CreateReader(stream, data.Length, DtdProcessing.Ignore);
            if (
                reader.MoveToContent() != XmlNodeType.Element
                || reader.LocalName != "svg"
                || (reader.NamespaceURI.Length != 0 && reader.NamespaceURI != SvgNamespace)
            )
                throw new InvalidDataException("The image does not have an SVG root element.");

            var width = ReadSvgDimension(reader.GetAttribute("width"));
            var height = ReadSvgDimension(reader.GetAttribute("height"));
            while (reader.Read())
                cancellationToken.ThrowIfCancellationRequested();
            return (width, height);
        }
        catch (XmlException ex)
        {
            throw new InvalidDataException("The image does not contain valid SVG XML.", ex);
        }
    }

    private static int? ReadSvgDimension(string? value)
    {
        var length = value.AsSpan().Trim();
        var unit = length.Length >= 2 ? length[^2..] : default;
        var (pixels, units) = unit switch
        {
            "px" => (1m, 1m),
            "in" => (96m, 1m),
            "cm" => (96m, 2.54m),
            "mm" => (96m, 25.4m),
            "pt" => (96m, 72m),
            "pc" => (16m, 1m),
            _ => (0m, 1m),
        };
        if (pixels != 0)
            length = length[..^2];
        else
            pixels = 1;

        if (
            !decimal.TryParse(
                length,
                NumberStyles.Float,
                CultureInfo.InvariantCulture,
                out var dimension
            )
            || dimension <= 0
            || dimension > int.MaxValue * units / pixels
        )
            return null;
        return (int)Math.Ceiling(dimension * pixels / units);
    }

    private sealed record EntryResult(int? Id, DecodedGraphic? Graphic, string? Error);
}
