using System.IO;
using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.Core.Hosting;
using Velopack;

namespace Deifinu.App.Updates;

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
    )
    {
        ValidateChannel(channel);
        try
        {
            using var manifestDocument = JsonDocument.Parse(WithoutUtf8Bom(manifest));
            ValidateManifest(manifestDocument.RootElement, channel, index);
            using var indexDocument = JsonDocument.Parse(WithoutUtf8Bom(index));
            return ReadIndex(indexDocument.RootElement, channel, releaseTag);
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

    private static IReadOnlyList<VelopackAsset> ReadIndex(JsonElement index, string channel, string? releaseTag)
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
        if (fileName != $"{ApplicationPaths.PackageId}-{version.ToNormalizedString()}-{channel}-{suffix}.nupkg")
        {
            throw new InvalidDataException("The update package filename does not match its release metadata.");
        }

        if (
            !entry.TryGetProperty("Size", out var sizeField)
            || sizeField.ValueKind != JsonValueKind.Number
            || !sizeField.TryGetInt64(out var size)
            || size <= 0
        )
        {
            throw new InvalidDataException("The update package size is invalid.");
        }

        return new VelopackAsset
        {
            PackageId = ApplicationPaths.PackageId,
            Version = version,
            Type = type,
            FileName = fileName,
            Size = size,
            SHA256 = ReadHex(entry, "SHA256", 64),
            SHA1 = entry.TryGetProperty("SHA1", out _) ? ReadHex(entry, "SHA1", 40) : string.Empty,
            NotesMarkdown = ReadOptionalString(entry, "NotesMarkdown"),
            NotesHTML = ReadOptionalString(entry, "NotesHTML"),
        };
    }

    internal static bool IsSha256(string? value) => value is { Length: 64 } && value.All(char.IsAsciiHexDigit);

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
