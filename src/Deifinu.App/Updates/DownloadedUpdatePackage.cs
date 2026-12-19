using System.Buffers;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using Deifinu.Core.Hosting;
using Velopack;

namespace Deifinu.App.Updates;

internal static class DownloadedUpdatePackage
{
    private const int MaximumManifestBytes = 1024 * 1024;
    private const int ReadBufferSize = 64 * 1024;
    private const int MaximumPayloadEntries = 32_768;
    private const long MaximumArchiveBytes = 2L * 1024 * 1024 * 1024;
    private const long MaximumPayloadBytes = 8L * 1024 * 1024 * 1024;
    private const string InvalidPathCharacters = "<>:\"|?*\\";
    private static readonly UTF8Encoding PayloadEncoding = new(false, true);
    private static readonly XNamespace NuSpecNamespace =
        "http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd";

    internal static async Task VerifyAsync(
        string path,
        VelopackAsset asset,
        string channel,
        CancellationToken cancellationToken
    )
    {
        ValidateMetadata(asset, channel);
        await using var package = OpenPackage(path);
        await VerifyBytesCoreAsync(package, asset, cancellationToken).ConfigureAwait(false);
        package.Position = 0;
        using var archive = new ZipArchive(package, ZipArchiveMode.Read, leaveOpen: true);
        await VerifyManifestAsync(archive, asset.Version, channel, cancellationToken)
            .ConfigureAwait(false);
    }

    internal static async Task VerifyBytesAsync(
        string path,
        VelopackAsset asset,
        CancellationToken cancellationToken
    )
    {
        ValidateAsset(asset);
        await using var package = OpenPackage(path);
        await VerifyBytesCoreAsync(package, asset, cancellationToken).ConfigureAwait(false);
    }

    internal static async Task<(long Size, string Sha256)> VerifyPayloadAsync(
        string path,
        VelopackAsset asset,
        string channel,
        string expectedPayloadSha256,
        CancellationToken cancellationToken
    )
    {
        ValidateMetadata(asset, channel);
        if (!UpdateFeedContract.IsSha256(expectedPayloadSha256))
        {
            throw new InvalidDataException("The selected update payload SHA-256 is invalid.");
        }

        cancellationToken.ThrowIfCancellationRequested();
        await using var package = OpenPackage(path);
        if (package.Length > MaximumArchiveBytes)
        {
            throw new InvalidDataException(
                "The update archive exceeds the payload verification limit."
            );
        }

        using (var archive = new ZipArchive(package, ZipArchiveMode.Read, leaveOpen: true))
        {
            var digest = await ReadPayloadDigestAsync(archive, cancellationToken)
                .ConfigureAwait(false);
            if (!string.Equals(digest, expectedPayloadSha256, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException(
                    "The update archive failed its payload SHA-256 check."
                );
            }

            await VerifyManifestAsync(archive, asset.Version, channel, cancellationToken)
                .ConfigureAwait(false);
        }

        package.Position = 0;
        var archiveHash = await SHA256
            .HashDataAsync(package, cancellationToken)
            .ConfigureAwait(false);
        return (package.Length, Convert.ToHexString(archiveHash));
    }

    private static void ValidateAsset(VelopackAsset asset)
    {
        if (
            asset.PackageId != ApplicationPaths.PackageId
            || asset.Version is null
            || asset.Size <= 0
            || !UpdateFeedContract.IsSha256(asset.SHA256)
        )
        {
            throw new InvalidDataException("The selected update package metadata is invalid.");
        }
    }

    private static void ValidateMetadata(VelopackAsset asset, string channel)
    {
        ValidateAsset(asset);
        if (
            channel is not (UpdateFeedContract.StableChannel or UpdateFeedContract.BetaChannel)
            || asset.Version.IsPrerelease != (channel == UpdateFeedContract.BetaChannel)
        )
        {
            throw new InvalidDataException("The selected update package metadata is invalid.");
        }
    }

    private static FileStream OpenPackage(string path) =>
        new(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            ReadBufferSize,
            FileOptions.Asynchronous | FileOptions.SequentialScan
        );

    private static async Task VerifyBytesCoreAsync(
        FileStream package,
        VelopackAsset asset,
        CancellationToken cancellationToken
    )
    {
        if (package.Length != asset.Size)
        {
            throw new InvalidDataException("The downloaded update package size is incorrect.");
        }

        var digest = await SHA256.HashDataAsync(package, cancellationToken).ConfigureAwait(false);
        if (!string.Equals(Convert.ToHexString(digest), asset.SHA256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("The downloaded update package failed its SHA-256 check.");
        }
    }

    private static async Task VerifyManifestAsync(
        ZipArchive archive,
        SemanticVersion version,
        string channel,
        CancellationToken cancellationToken
    )
    {
        // The native updater searches the whole archive for its manifest.
        var manifests = archive.Entries
            .Where(entry => entry.FullName.EndsWith(".nuspec", StringComparison.OrdinalIgnoreCase))
            .Take(2)
            .ToArray();
        if (
            manifests.Length != 1
            || manifests[0].FullName != $"{ApplicationPaths.PackageId}.nuspec"
            || manifests[0].Length > MaximumManifestBytes
        )
        {
            throw new InvalidDataException("The downloaded update package must have one valid manifest.");
        }

        await using var content = manifests[0].Open();
        using var reader = XmlReader.Create(content, new XmlReaderSettings
        {
            Async = true,
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = MaximumManifestBytes,
        });
        try
        {
            var manifest = await XDocument
                .LoadAsync(reader, LoadOptions.None, cancellationToken)
                .ConfigureAwait(false);
            ValidateManifest(manifest, version, channel);
        }
        catch (XmlException exception)
        {
            throw new InvalidDataException("The downloaded update package manifest is malformed.", exception);
        }
    }

    private static async Task<string> ReadPayloadDigestAsync(
        ZipArchive archive,
        CancellationToken cancellationToken
    )
    {
        ValidatePayloadLayout(archive.Entries);
        using var payloadHash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = ArrayPool<byte>.Shared.Rent(ReadBufferSize);
        try
        {
            foreach (
                var entry in archive.Entries.OrderBy(
                    entry => entry.FullName,
                    StringComparer.Ordinal
                )
            )
            {
                var entryHash = await ReadEntryDigestAsync(entry, buffer, cancellationToken)
                    .ConfigureAwait(false);
                var record = string.Concat(
                    entry.FullName,
                    "\0",
                    entry.Length.ToString(CultureInfo.InvariantCulture),
                    "\0",
                    entryHash,
                    "\n"
                );
                payloadHash.AppendData(PayloadEncoding.GetBytes(record));
            }

            return Convert.ToHexString(payloadHash.GetHashAndReset());
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private static void ValidatePayloadLayout(IReadOnlyCollection<ZipArchiveEntry> entries)
    {
        if (entries.Count > MaximumPayloadEntries)
        {
            throw new InvalidDataException("The update archive contains too many entries.");
        }

        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long remaining = MaximumPayloadBytes;
        foreach (var entry in entries)
        {
            var path = entry.FullName;
            var unixFileType = (entry.ExternalAttributes >> 16) & 0xF000;
            const FileAttributes nonRegular =
                FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device;
            if (
                unixFileType is not (0 or 0x8000)
                || (entry.ExternalAttributes & (int)nonRegular) != 0
                || path.Any(character =>
                    char.GetUnicodeCategory(character)
                        is UnicodeCategory.Control
                            or UnicodeCategory.Format
                    || InvalidPathCharacters.Contains(character)
                )
                || path.Split('/').Any(InvalidSegment)
                || !files.Add(path)
                || entry.Length < 0
                || entry.Length > remaining
            )
            {
                throw new InvalidDataException(
                    "The update archive contains an unsafe path, entry type, or length."
                );
            }

            remaining -= entry.Length;
        }

        foreach (var file in files)
        {
            for (
                var slash = file.LastIndexOf('/');
                slash >= 0;
                slash = file.LastIndexOf('/', slash - 1)
            )
            {
                if (files.Contains(file[..slash]))
                {
                    throw new InvalidDataException(
                        "The update archive uses a path as both a file and directory."
                    );
                }
            }
        }
    }

    private static bool InvalidSegment(string segment)
    {
        if (segment.Length == 0 || segment.EndsWith('.') || segment.EndsWith(' '))
        {
            return true;
        }

        // Windows treats device names with extensions as devices too.
        var stem = segment.Split('.', 2)[0].TrimEnd(' ').ToUpperInvariant();
        if (stem is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$")
        {
            return true;
        }

        return stem.Length == 4
            && (
                stem.StartsWith("COM", StringComparison.Ordinal)
                || stem.StartsWith("LPT", StringComparison.Ordinal)
            )
            && "123456789¹²³".Contains(stem[3]);
    }

    private static async Task<string> ReadEntryDigestAsync(
        ZipArchiveEntry entry,
        Memory<byte> buffer,
        CancellationToken cancellationToken
    )
    {
        await using var content = entry.Open();
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var remaining = entry.Length;
        int read;
        while (
            (read = await content.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) != 0
        )
        {
            remaining -= read;
            if (remaining < 0)
            {
                break;
            }

            hash.AppendData(buffer.Span[..read]);
        }

        if (remaining != 0)
        {
            throw new InvalidDataException(
                "The update archive entry did not match its declared length."
            );
        }

        return Convert.ToHexString(hash.GetHashAndReset());
    }

    private static void ValidateManifest(
        XDocument manifest,
        SemanticVersion version,
        string channel
    )
    {
        var metadata = manifest.Element(NuSpecNamespace + "package")?.Elements().Take(2).ToArray();
        if (metadata is not [var product] || product.Name != NuSpecNamespace + "metadata")
        {
            throw new InvalidDataException(
                "The downloaded update package has different release metadata."
            );
        }

        // Native Velopack reads local names. Keep the generated nuspec's flat structure and
        // require one interpretation of the fields checked by both readers.
        var fields = new Dictionary<string, XElement>(StringComparer.Ordinal);
        foreach (var field in product.Elements())
        {
            if (field.Name.Namespace != NuSpecNamespace || field.HasElements || !fields.TryAdd(field.Name.LocalName, field))
            {
                throw new InvalidDataException("The downloaded update package has ambiguous release metadata.");
            }
        }

        if (
            !HasField(fields, "id", ApplicationPaths.PackageId)
            || !HasField(fields, "version", version.ToFullString())
            || !HasField(fields, "channel", channel)
            || !HasField(fields, "rid", UpdateFeedContract.RuntimeIdentifier)
            || !HasField(fields, "os", "win")
            || !HasField(fields, "mainExe", ApplicationPaths.DesktopExecutableName)
        )
        {
            throw new InvalidDataException("The downloaded update package has different release metadata.");
        }
    }

    private static bool HasField(Dictionary<string, XElement> fields, string name, string expected) =>
        fields.TryGetValue(name, out var field)
        && field.Nodes().Take(2).ToArray() is [XText text]
        && text.Value == expected;
}
