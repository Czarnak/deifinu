using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.Core.Hosting;
using Velopack;

namespace Deifinu.App.Updates;

internal sealed record DesktopDeltaOffer(
    VelopackAsset Asset,
    VelopackAsset BaseAsset,
    string BasePayloadSha256,
    string TargetPayloadSha256
);

internal static class UpdateFeedContract
{
    internal const string StableChannel = "stable";
    internal const string BetaChannel = "beta";
    internal const string RuntimeIdentifier = "win-x64";

    internal static string IndexName(string channel) => $"releases.{ValidateChannel(channel)}.json";

    internal static string ManifestName(string channel) =>
        $"deifinu-updates.{ValidateChannel(channel)}.json";

    internal static IReadOnlyList<VelopackAsset> Parse(
        byte[] index,
        byte[] manifest,
        string channel,
        string? releaseTag
    ) => Parse(index, manifest, channel, releaseTag, out _);

    internal static IReadOnlyList<VelopackAsset> Parse(
        byte[] index,
        byte[] manifest,
        string channel,
        string? releaseTag,
        out IReadOnlyDictionary<string, DesktopDeltaOffer> deltas
    )
    {
        ValidateChannel(channel);
        try
        {
            using var manifestDocument = JsonDocument.Parse(WithoutUtf8Bom(manifest));
            ValidateManifest(manifestDocument.RootElement, channel, index);
            using var indexDocument = JsonDocument.Parse(WithoutUtf8Bom(index));
            var deltaOffers = new Dictionary<string, DesktopDeltaOffer>(StringComparer.Ordinal);
            var packages = ReadIndex(indexDocument.RootElement, channel, releaseTag, deltaOffers);
            deltas = deltaOffers;
            return packages;
        }
        catch (JsonException exception)
        {
            throw new InvalidDataException("The update index or packaging manifest is invalid JSON.", exception);
        }
    }

    internal static int CompareVersions(SemanticVersion left, SemanticVersion right) =>
        ProductUpdateVersion.Compare(left, right);

    private static string ValidateChannel(string channel) =>
        channel is StableChannel or BetaChannel
            ? channel
            : throw new InvalidDataException("The update channel is unsupported.");

    private static void ValidateManifest(JsonElement manifest, string channel, byte[] index)
    {
        ValidateObject(manifest);
        if (
            !manifest.TryGetProperty("schemaVersion", out var schemaVersion)
            || schemaVersion.ValueKind != JsonValueKind.Number
            || !schemaVersion.TryGetInt32(out var schema)
            || schema != 1
            || ReadString(manifest, "packageId") != ApplicationPaths.PackageId
            || ReadString(manifest, "channel") != channel
            || ReadString(manifest, "runtimeIdentifier") != RuntimeIdentifier
        )
        {
            throw new InvalidDataException("The packaging manifest does not describe this product, channel and platform.");
        }

        var indexHash = ReadHex(manifest, "indexSha256", 64);
        if (!string.Equals(indexHash, Convert.ToHexString(SHA256.HashData(index)), StringComparison.Ordinal))
        {
            throw new InvalidDataException("The update index does not match the packaging manifest.");
        }
    }

    private static IReadOnlyList<VelopackAsset> ReadIndex(
        JsonElement index,
        string channel,
        string? releaseTag,
        Dictionary<string, DesktopDeltaOffer> deltas
    )
    {
        ValidateObject(index);
        if (!index.TryGetProperty("Assets", out var entries) || entries.ValueKind != JsonValueKind.Array)
        {
            throw new InvalidDataException("The update index must contain an Assets array.");
        }

        var assets = new List<VelopackAsset>();
        var fileNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var fullVersions = new HashSet<string>(StringComparer.Ordinal);
        var deltaVersions = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in entries.EnumerateArray())
        {
            var asset = ReadAsset(entry, channel);
            if (!fileNames.Add(asset.FileName))
            {
                throw new InvalidDataException("The update index contains duplicate filenames.");
            }

            var version = asset.Version.ToFullString();
            if (releaseTag is not null && releaseTag != $"v{version}")
            {
                throw new InvalidDataException("The update package version does not match the GitHub release tag.");
            }

            var versions = asset.Type == VelopackAssetType.Full ? fullVersions : deltaVersions;
            versions.Add(version);
            assets.Add(asset);
            if (
                asset.Type == VelopackAssetType.Delta
                && entry.TryGetProperty("DeifinuDelta", out var delta)
            )
            {
                deltas.Add(version, ReadDelta(delta, asset, channel));
            }
        }

        if (!deltaVersions.IsSubsetOf(fullVersions) || (releaseTag is not null && fullVersions.Count != 1))
        {
            throw new InvalidDataException("The update index is missing a corresponding full package.");
        }

        return assets;
    }

    private static VelopackAsset ReadAsset(JsonElement entry, string channel)
    {
        ValidateObject(entry);
        if (ReadString(entry, "PackageId") != ApplicationPaths.PackageId)
        {
            throw new InvalidDataException("The update index contains a different package ID.");
        }

        var version = ProductUpdateVersion.Parse(ReadString(entry, "Version"));
        if (version.IsPrerelease != (channel == BetaChannel))
        {
            throw new InvalidDataException("The update version does not belong to the requested channel.");
        }

        var (type, suffix) = ReadString(entry, "Type") switch
        {
            "Full" => (VelopackAssetType.Full, "full"),
            "Delta" => (VelopackAssetType.Delta, "delta"),
            _ => throw new InvalidDataException("The update index contains an unsupported asset type."),
        };

        var fileName = ReadString(entry, "FileName");
        if (
            fileName
            != $"{ApplicationPaths.PackageId}-{version.ToNormalizedString()}-{channel}-{suffix}.nupkg"
        )
        {
            throw new InvalidDataException(
                "The update package filename does not match its release metadata."
            );
        }

        return new VelopackAsset
        {
            PackageId = ApplicationPaths.PackageId,
            Version = version,
            Type = type,
            FileName = fileName,
            Size = ReadSize(entry, "Size"),
            SHA256 = ReadHex(entry, "SHA256", 64),
            SHA1 = entry.TryGetProperty("SHA1", out _) ? ReadHex(entry, "SHA1", 40) : string.Empty,
            NotesMarkdown = ReadOptionalString(entry, "NotesMarkdown"),
            NotesHTML = ReadOptionalString(entry, "NotesHTML"),
        };
    }

    private static DesktopDeltaOffer ReadDelta(
        JsonElement value,
        VelopackAsset asset,
        string channel
    )
    {
        ValidateObject(value);
        var baseVersion = ProductUpdateVersion.Parse(ReadString(value, "BaseVersion"));
        if (
            baseVersion.IsPrerelease != asset.Version.IsPrerelease
            || CompareVersions(baseVersion, asset.Version) >= 0
        )
        {
            throw new InvalidDataException(
                "The update delta does not have an older base in the same channel."
            );
        }

        var baseAsset = new VelopackAsset
        {
            PackageId = ApplicationPaths.PackageId,
            Version = baseVersion,
            Type = VelopackAssetType.Full,
            FileName =
                $"{ApplicationPaths.PackageId}-{baseVersion.ToNormalizedString()}-{channel}-full.nupkg",
            Size = ReadSize(value, "BaseSize"),
            SHA256 = ReadHex(value, "BaseSha256", 64),
        };
        return new(
            asset,
            baseAsset,
            ReadHex(value, "BasePayloadSha256", 64),
            ReadHex(value, "TargetPayloadSha256", 64)
        );
    }

    internal static bool IsSha256(string? value) =>
        value is { Length: 64 } && value.All(char.IsAsciiHexDigit);

    private static long ReadSize(JsonElement element, string property) =>
        element.TryGetProperty(property, out var value)
        && value.ValueKind == JsonValueKind.Number
        && value.TryGetInt64(out var size)
        && size > 0
            ? size
            : throw new InvalidDataException(
                $"The update metadata field '{property}' is not a valid package size."
            );

    private static string ReadHex(JsonElement element, string property, int length)
    {
        var value = ReadString(element, property);
        if (value.Length != length || !value.All(char.IsAsciiHexDigit))
        {
            throw new InvalidDataException($"The update metadata field '{property}' is not a valid digest.");
        }

        return value.ToUpperInvariant();
    }

    private static string ReadString(JsonElement element, string property)
    {
        if (element.TryGetProperty(property, out var value) && value.ValueKind == JsonValueKind.String)
        {
            return value.GetString()!;
        }

        throw new InvalidDataException($"The update metadata field '{property}' is missing or invalid.");
    }

    private static string ReadOptionalString(JsonElement element, string property) =>
        element.TryGetProperty(property, out var value) && value.ValueKind != JsonValueKind.Null
            ? ReadString(element, property)
            : string.Empty;

    private static void ValidateObject(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.Object)
        {
            throw new InvalidDataException("An update metadata object is missing or invalid.");
        }

        var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var property in element.EnumerateObject())
        {
            if (!keys.Add(property.Name))
            {
                throw new InvalidDataException("The update metadata contains duplicate object properties.");
            }
        }
    }

    private static ReadOnlyMemory<byte> WithoutUtf8Bom(byte[] bytes) =>
        bytes.AsSpan().StartsWith("\uFEFF"u8) ? bytes.AsMemory(3) : bytes;
}
