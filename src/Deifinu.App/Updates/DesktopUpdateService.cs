using System.IO;
using System.Net.Http;
using Velopack;

namespace Deifinu.App.Updates;

internal enum DesktopUpdateStatus
{
    Disabled,
    SourceUnavailable,
    InvalidFeed,
    EmptyFeed,
    UpToDate,
    UpdateAvailable,
}

internal sealed record DesktopUpdateOffer(
    UpdatePreferences Preferences,
    string Channel,
    VelopackAsset Asset,
    UpdateFeedDocument Feed
);

internal sealed record DesktopUpdateChannelResult(
    string Channel,
    DesktopUpdateStatus Status,
    DesktopUpdateOffer? Offer = null
);

internal sealed record DesktopUpdateCheckResult(
    DesktopUpdateStatus Status,
    DesktopUpdateOffer? Offer,
    IReadOnlyList<DesktopUpdateChannelResult> Channels
)
{
    internal bool IsIncomplete =>
        Channels.Any(channel =>
            channel.Status is DesktopUpdateStatus.SourceUnavailable or DesktopUpdateStatus.InvalidFeed
        );
}

internal sealed record DownloadedDesktopUpdate(DesktopUpdateOffer Offer, string Path);

internal sealed class DesktopUpdateService(
    SemanticVersion? installedVersion,
    string? packagesDirectory,
    Func<UpdatePreferences> readPreferences,
    Func<UpdatePreferences, IUpdateFeedSource?> createSource
)
{
    private const int CopyBufferSize = 64 * 1024;

    internal static IUpdateFeedSource? CreateSource(UpdatePreferences preferences) =>
        preferences.Source switch
        {
            UpdateSourceKind.None => null,
            UpdateSourceKind.LocalFolder => new LocalUpdateFeedSource(preferences.LocalFolder!),
            UpdateSourceKind.GitHub => new GitHubUpdateFeedSource(),
            _ => throw new ArgumentOutOfRangeException(nameof(preferences)),
        };

    internal Task<DesktopUpdateCheckResult> CheckAsync(CancellationToken cancellationToken) =>
        Task.Run(() => CheckCoreAsync(cancellationToken), cancellationToken);

    internal Task<DownloadedDesktopUpdate> DownloadAsync(
        DesktopUpdateOffer offer,
        CancellationToken cancellationToken
    ) => Task.Run(() => DownloadCoreAsync(offer, cancellationToken), cancellationToken);

    internal Task VerifyReadyToApplyAsync(
        DownloadedDesktopUpdate download,
        CancellationToken cancellationToken
    ) => Task.Run(() => VerifyReadyToApplyCoreAsync(download, cancellationToken), cancellationToken);

    private async Task<DesktopUpdateCheckResult> CheckCoreAsync(CancellationToken cancellationToken)
    {
        var preferences = readPreferences();
        if (
            preferences.Source == UpdateSourceKind.None
            || installedVersion is null
            || packagesDirectory is null
        )
        {
            return new(DesktopUpdateStatus.Disabled, null, []);
        }

        var source = createSource(preferences);
        if (source is null)
        {
            return new(DesktopUpdateStatus.SourceUnavailable, null, []);
        }

        string[] channels = preferences.IncludePrereleases
            ? [UpdateFeedContract.StableChannel, UpdateFeedContract.BetaChannel]
            : [UpdateFeedContract.StableChannel];
        var checks = channels.Select(channel => Task.Run(
            () => CheckChannelAsync(source, preferences, channel, installedVersion, cancellationToken),
            cancellationToken
        ));
        var results = await Task.WhenAll(checks).ConfigureAwait(false);
        DesktopUpdateOffer? offer = null;
        foreach (var result in results)
        {
            if (result.Offer is { } candidate && IsNewerOffer(candidate.Asset, offer))
            {
                offer = candidate;
            }
        }

        if (offer is not null)
        {
            return new(DesktopUpdateStatus.UpdateAvailable, offer, results);
        }

        DesktopUpdateStatus[] statusOrder =
        [
            DesktopUpdateStatus.UpToDate,
            DesktopUpdateStatus.InvalidFeed,
            DesktopUpdateStatus.SourceUnavailable,
            DesktopUpdateStatus.EmptyFeed,
        ];
        var status = statusOrder.First(status => results.Any(result => result.Status == status));
        return new(status, null, results);
    }

    private async Task<DownloadedDesktopUpdate> DownloadCoreAsync(
        DesktopUpdateOffer offer,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        EnsureEligible(offer);
        var asset = offer.Asset;
        var target = PrepareDownloadPath(asset);
        if (File.Exists(target))
        {
            try
            {
                await DownloadedUpdatePackage.VerifyAsync(target, asset, offer.Channel, cancellationToken)
                    .ConfigureAwait(false);
                EnsureEligible(offer);
                return new(offer, target);
            }
            catch (InvalidDataException)
            {
                // Replace a corrupt cache entry only once a newly acquired package has been verified.
            }
        }

        var temporary = Path.Combine(Path.GetDirectoryName(target)!, $"{Guid.NewGuid():N}.download");
        try
        {
            offer.Feed.ValidatePackage(asset);
            await CopyPackageAsync(offer, temporary, cancellationToken).ConfigureAwait(false);
            await DownloadedUpdatePackage.VerifyAsync(temporary, asset, offer.Channel, cancellationToken)
                .ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            EnsureEligible(offer);
            VerifyLocalCache(packagesDirectory!, target);
            File.Move(temporary, target, overwrite: true);
            return new(offer, target);
        }
        finally
        {
            try
            {
                File.Delete(temporary);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }

    private async Task VerifyReadyToApplyCoreAsync(
        DownloadedDesktopUpdate download,
        CancellationToken cancellationToken
    )
    {
        EnsureEligible(download.Offer);
        if (!string.Equals(download.Path, DownloadPath(packagesDirectory!, download.Offer.Asset), StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException("The update is outside its expected download cache.");
        }

        VerifyLocalCache(packagesDirectory!, download.Path);
        await DownloadedUpdatePackage.VerifyAsync(
            download.Path,
            download.Offer.Asset,
            download.Offer.Channel,
            cancellationToken
        ).ConfigureAwait(false);
        EnsureEligible(download.Offer);
    }

    private static async Task<DesktopUpdateChannelResult> CheckChannelAsync(
        IUpdateFeedSource source,
        UpdatePreferences preferences,
        string channel,
        SemanticVersion installed,
        CancellationToken cancellationToken
    )
    {
        var options = new UpdateOptions { ExplicitChannel = channel, AllowVersionDowngrade = false };
        var hasFullPackage = false;
        DesktopUpdateOffer? offer = null;
        DesktopUpdateStatus? issue = null;
        try
        {
            await foreach (var feed in source.GetFeedsAsync(options, cancellationToken).ConfigureAwait(false))
            {
                IReadOnlyList<VelopackAsset> packages;
                try
                {
                    packages = UpdateFeedContract.Parse(feed.Index, feed.Manifest, channel, feed.ReleaseTag);
                    foreach (var package in packages)
                    {
                        feed.ValidatePackage(package);
                    }
                }
                catch (InvalidDataException)
                {
                    issue = DesktopUpdateStatus.InvalidFeed;
                    continue;
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or HttpRequestException)
                {
                    issue ??= DesktopUpdateStatus.SourceUnavailable;
                    continue;
                }

                foreach (var package in packages.Where(package => package.Type == VelopackAssetType.Full))
                {
                    hasFullPackage = true;
                    if (
                        UpdateFeedContract.CompareVersions(package.Version, installed) > 0
                        && IsNewerOffer(package, offer)
                    )
                    {
                        offer = new(preferences, channel, package, feed);
                    }
                }
            }
        }
        catch (InvalidDataException)
        {
            issue = DesktopUpdateStatus.InvalidFeed;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or HttpRequestException)
        {
            issue ??= DesktopUpdateStatus.SourceUnavailable;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            issue ??= DesktopUpdateStatus.SourceUnavailable;
        }

        if (issue.HasValue)
        {
            return new(channel, issue.Value, offer);
        }

        if (offer is not null)
        {
            return new(channel, DesktopUpdateStatus.UpdateAvailable, offer);
        }

        return new(channel, hasFullPackage ? DesktopUpdateStatus.UpToDate : DesktopUpdateStatus.EmptyFeed);
    }

    private static bool IsNewerOffer(VelopackAsset candidate, DesktopUpdateOffer? previous) =>
        previous is null || UpdateFeedContract.CompareVersions(candidate.Version, previous.Asset.Version) > 0;

    private void EnsureEligible(DesktopUpdateOffer offer)
    {
        var current = readPreferences();
        if (
            installedVersion is null
            || packagesDirectory is null
            || current.Source == UpdateSourceKind.None
            || current.Source != offer.Preferences.Source
            || (current.Source == UpdateSourceKind.LocalFolder
                && !string.Equals(current.LocalFolder, offer.Preferences.LocalFolder, StringComparison.OrdinalIgnoreCase))
            || current.IncludePrereleases != offer.Preferences.IncludePrereleases
            || (offer.Channel == UpdateFeedContract.BetaChannel && !current.IncludePrereleases)
            || UpdateFeedContract.CompareVersions(offer.Asset.Version, installedVersion) <= 0
        )
        {
            throw new InvalidOperationException("The selected update is no longer eligible.");
        }
    }

    internal static string DownloadPath(string packagesRoot, VelopackAsset asset) =>
        Path.Combine(packagesRoot, "DeifinuDownloads", asset.SHA256.ToUpperInvariant(), asset.FileName);

    private string PrepareDownloadPath(VelopackAsset asset)
    {
        var target = DownloadPath(packagesDirectory!, asset);
        VerifyLocalCache(packagesDirectory!, target);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        VerifyLocalCache(packagesDirectory!, target);
        return target;
    }

    internal static void VerifyLocalCache(string packagesRoot, string path)
    {
        var directory = Path.GetDirectoryName(path)!;
        var root = Path.GetDirectoryName(directory)!;
        CheckLocalPath(packagesRoot, FileAttributes.Directory);
        CheckLocalPath(root, FileAttributes.Directory);
        CheckLocalPath(directory, FileAttributes.Directory);
        CheckLocalPath(path, 0);
    }

    private static void CheckLocalPath(string path, FileAttributes type)
    {
        try
        {
            var attributes = File.GetAttributes(path);
            if ((attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != type)
            {
                throw new IOException("The update download cache contains a linked or unexpected path.");
            }
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { }
    }

    private static async Task CopyPackageAsync(
        DesktopUpdateOffer offer,
        string temporary,
        CancellationToken cancellationToken
    )
    {
        await using var source = await offer.Feed.OpenPackageAsync(offer.Asset, cancellationToken)
            .ConfigureAwait(false);
        await using var destination = new FileStream(
            temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, CopyBufferSize, useAsync: true
        );
        var buffer = new byte[CopyBufferSize];
        var remaining = offer.Asset.Size;
        int read;
        while ((read = await source.ReadAsync(buffer, cancellationToken).ConfigureAwait(false)) != 0)
        {
            if (read > remaining)
            {
                throw new InvalidDataException("The update package exceeds the size in its feed.");
            }

            await destination.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
            remaining -= read;
        }
    }
}
