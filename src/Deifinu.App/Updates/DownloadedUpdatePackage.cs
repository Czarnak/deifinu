using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Xml;
using System.Xml.Linq;
using Deifinu.Core.Hosting;
using Velopack;

namespace Deifinu.App.Updates;

internal static class DownloadedUpdatePackage
{
    private const int MaximumManifestBytes = 1024 * 1024;
    private static readonly XNamespace NuSpecNamespace = "http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd";

    internal static async Task VerifyAsync(
        string path,
        VelopackAsset asset,
        string channel,
        CancellationToken cancellationToken
    )
    {
        if (
            asset.PackageId != ApplicationPaths.PackageId
            || asset.Version is null
            || channel is not (UpdateFeedContract.StableChannel or UpdateFeedContract.BetaChannel)
            || asset.Version.IsPrerelease != (channel == UpdateFeedContract.BetaChannel)
            || asset.Size <= 0
            || !UpdateFeedContract.IsSha256(asset.SHA256)
        )
        {
            throw new InvalidDataException("The selected update package metadata is invalid.");
        }

        await using var package = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.Read,
            bufferSize: 64 * 1024,
            FileOptions.Asynchronous | FileOptions.SequentialScan
        );
        if (package.Length != asset.Size)
        {
            throw new InvalidDataException("The downloaded update package size is incorrect.");
        }

        var digest = await SHA256.HashDataAsync(package, cancellationToken).ConfigureAwait(false);
        if (!string.Equals(Convert.ToHexString(digest), asset.SHA256, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("The downloaded update package failed its SHA-256 check.");
        }

        package.Position = 0;
        using var archive = new ZipArchive(package, ZipArchiveMode.Read, leaveOpen: true);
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
            var manifest = await XDocument.LoadAsync(reader, LoadOptions.None, cancellationToken).ConfigureAwait(false);
            ValidateManifest(manifest, asset.Version, channel);
        }
        catch (XmlException exception)
        {
            throw new InvalidDataException("The downloaded update package manifest is malformed.", exception);
        }
    }

    private static void ValidateManifest(XDocument manifest, SemanticVersion version, string channel)
    {
        var metadata = manifest.Element(NuSpecNamespace + "package")?
            .Elements()
            .Take(2)
            .ToArray();
        if (
            metadata is not [var product]
            || product.Name != NuSpecNamespace + "metadata"
        )
        {
            throw new InvalidDataException("The downloaded update package has different release metadata.");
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
