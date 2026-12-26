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
    UpdateFeedDocument Feed,
    DesktopDeltaOffer? Delta = null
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

internal sealed record DownloadedDesktopUpdate(
    DesktopUpdateOffer Offer,
    string Path,
    VelopackAsset? ReconstructedAsset = null
)
{
    internal VelopackAsset PreparedAsset => ReconstructedAsset ?? Offer.Asset;
    internal string? PayloadSha256 =>
        ReconstructedAsset is null ? null : Offer.Delta?.TargetPayloadSha256;
}

internal sealed class DesktopUpdateService(
    SemanticVersion? installedVersion,
    string? packagesDirectory,
    Func<UpdatePreferences> readPreferences,
    Func<UpdatePreferences, IUpdateFeedSource?> createSource,
    Func<string, string, string, CancellationToken, Task>? patchDelta = null,
    TimeProvider? clock = null
)
{
    private const int CopyBufferSize = 64 * 1024;
    internal static readonly TimeSpan PackageIdleTimeout = TimeSpan.FromSeconds(30);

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

        if (patchDelta is not null && offer.Delta is { } delta && delta.Asset.Size < asset.Size)
        {
            var reconstructed = await TryDownloadDeltaAsync(
                    offer,
                    delta,
                    patchDelta,
                    cancellationToken
                )
                .ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            EnsureEligible(offer);
            if (reconstructed is not null)
            {
                return reconstructed;
            }
        }

        var temporary = Path.Combine(
            Path.GetDirectoryName(target)!,
            $"{Guid.NewGuid():N}.download"
        );
        try
        {
            offer.Feed.ValidatePackage(asset);
            await CopyPackageAsync(offer.Feed, asset, temporary, cancellationToken)
                .ConfigureAwait(false);
            await DownloadedUpdatePackage
                .VerifyAsync(temporary, asset, offer.Channel, cancellationToken)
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

    private async Task<DownloadedDesktopUpdate?> TryDownloadDeltaAsync(
        DesktopUpdateOffer offer,
        DesktopDeltaOffer delta,
        Func<string, string, string, CancellationToken, Task> patch,
        CancellationToken cancellationToken
    )
    {
        string? scratch = null;
        var preserveScratch = false;
        try
        {
            var target = PreparePath(
                DownloadPath(packagesDirectory!, offer.Asset, delta.TargetPayloadSha256)
            );
            if (File.Exists(target))
            {
                try
                {
                    return await VerifyReconstructionAsync(offer, target, cancellationToken)
                        .ConfigureAwait(false);
                }
                catch (InvalidDataException)
                {
                    // Retry a damaged reconstruction without overwriting it until verification succeeds.
                }
            }

            scratch = Path.Combine(Path.GetDirectoryName(target)!, $"{Guid.NewGuid():N}.patch");
            Directory.CreateDirectory(scratch);
            CheckLocalPath(scratch, FileAttributes.Directory);
            var basePackage = Path.Combine(scratch, "base.nupkg");
            if (
                !await CopyDeltaBaseAsync(offer.Channel, delta, basePackage, cancellationToken)
                    .ConfigureAwait(false)
            )
            {
                return null;
            }

            var deltaPackage = Path.Combine(scratch, "delta.nupkg");
            offer.Feed.ValidatePackage(delta.Asset);
            await CopyPackageAsync(offer.Feed, delta.Asset, deltaPackage, cancellationToken)
                .ConfigureAwait(false);
            await DownloadedUpdatePackage
                .VerifyBytesAsync(deltaPackage, delta.Asset, cancellationToken)
                .ConfigureAwait(false);
            EnsureEligible(offer);
            var output = Path.Combine(scratch, "reconstructed.nupkg");
            await patch(basePackage, deltaPackage, output, cancellationToken).ConfigureAwait(false);
            CheckLocalPath(output, 0);
            var prepared = await VerifyReconstructionAsync(offer, output, cancellationToken)
                .ConfigureAwait(false);
            cancellationToken.ThrowIfCancellationRequested();
            EnsureEligible(offer);
            VerifyLocalCache(packagesDirectory!, target);

            // Reconstructed ZIP bytes can differ while their verified payload is the same. Keep a
            // valid cache winner so its raw digest stays valid for any pending restart handoff.
            var lockPath = Path.Combine(Path.GetDirectoryName(target)!, "publish.lock");
            VerifyLocalCache(packagesDirectory!, lockPath);
            using var publish = new FileStream(
                lockPath,
                FileMode.OpenOrCreate,
                FileAccess.ReadWrite,
                FileShare.None
            );
            if (File.Exists(target))
            {
                try
                {
                    return await VerifyReconstructionAsync(offer, target, cancellationToken)
                        .ConfigureAwait(false);
                }
                catch (InvalidDataException) { }
            }

            cancellationToken.ThrowIfCancellationRequested();
            EnsureEligible(offer);
            File.Move(output, target, overwrite: true);
            return prepared with { Path = target };
        }
        catch (DesktopDeltaPatcher.ProcessExitUnconfirmedException)
        {
            preserveScratch = true;
            throw;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return null;
        }
        catch (Exception ex)
            when (ex
                    is InvalidDataException
                        or IOException
                        or UnauthorizedAccessException
                        or HttpRequestException
                        or TimeoutException
            )
        {
            return null;
        }
        finally
        {
            if (scratch is not null && !preserveScratch)
            {
                try
                {
                    CheckLocalPath(scratch, FileAttributes.Directory);
                    Directory.Delete(scratch, recursive: true);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    private async Task<bool> CopyDeltaBaseAsync(
        string channel,
        DesktopDeltaOffer delta,
        string destination,
        CancellationToken cancellationToken
    )
    {
        var baseAsset = delta.BaseAsset;
        var root = packagesDirectory!;
        var installedBase = Path.Combine(
            root,
            $"{baseAsset.PackageId}-{baseAsset.Version.ToNormalizedString()}-full.nupkg"
        );
        var reconstructedBase = DownloadPath(root, baseAsset, delta.BasePayloadSha256);
        var cachedBase = DownloadPath(root, baseAsset);
        CheckLocalPath(root, FileAttributes.Directory);
        foreach (var candidate in new[] { installedBase, cachedBase, reconstructedBase })
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                if (candidate == installedBase)
                {
                    CheckLocalPath(candidate, 0);
                }
                else
                {
                    VerifyLocalCache(root, candidate);
                }

                if (!File.Exists(candidate))
                {
                    continue;
                }

                if (candidate == reconstructedBase)
                {
                    await DownloadedUpdatePackage
                        .VerifyPayloadAsync(
                            candidate,
                            baseAsset,
                            channel,
                            delta.BasePayloadSha256,
                            cancellationToken
                        )
                        .ConfigureAwait(false);
                }
                else
                {
                    await DownloadedUpdatePackage
                        .VerifyAsync(candidate, baseAsset, channel, cancellationToken)
                        .ConfigureAwait(false);
                }

                File.Copy(candidate, destination, overwrite: true);
                await DownloadedUpdatePackage
                    .VerifyPayloadAsync(
                        destination,
                        baseAsset,
                        channel,
                        delta.BasePayloadSha256,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                return true;
            }
            catch (Exception ex)
                when (ex is InvalidDataException or IOException or UnauthorizedAccessException) { }
        }

        return false;
    }

    private static async Task<DownloadedDesktopUpdate> VerifyReconstructionAsync(
        DesktopUpdateOffer offer,
        string path,
        CancellationToken cancellationToken
    )
    {
        var (size, sha256) = await DownloadedUpdatePackage
            .VerifyPayloadAsync(
                path,
                offer.Asset,
                offer.Channel,
                offer.Delta!.TargetPayloadSha256,
                cancellationToken
            )
            .ConfigureAwait(false);
        var original = offer.Asset;
        return new(
            offer,
            path,
            new VelopackAsset
            {
                FileName = original.FileName,
                PackageId = original.PackageId,
                Version = original.Version,
                Type = VelopackAssetType.Full,
                SHA256 = sha256,
                Size = size,
            }
        );
    }

    private async Task VerifyReadyToApplyCoreAsync(
        DownloadedDesktopUpdate download,
        CancellationToken cancellationToken
    )
    {
        EnsureEligible(download.Offer);
        if (
            !string.Equals(
                download.Path,
                DownloadPath(packagesDirectory!, download.PreparedAsset, download.PayloadSha256),
                StringComparison.OrdinalIgnoreCase
            )
        )
        {
            throw new InvalidDataException("The update is outside its expected download cache.");
        }

        VerifyLocalCache(packagesDirectory!, download.Path);
        await DownloadedUpdatePackage
            .VerifyAsync(
                download.Path,
                download.PreparedAsset,
                download.Offer.Channel,
                cancellationToken
            )
            .ConfigureAwait(false);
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
        var options = new UpdateOptions
        {
            ExplicitChannel = channel,
            AllowVersionDowngrade = false,
        };
        var hasFullPackage = false;
        DesktopUpdateOffer? offer = null;
        DesktopUpdateStatus? issue = null;
        try
        {
            await foreach (var feed in source.GetFeedsAsync(options, cancellationToken).ConfigureAwait(false))
            {
                IReadOnlyList<VelopackAsset> packages;
                IReadOnlyDictionary<string, DesktopDeltaOffer> deltas;
                try
                {
                    packages = UpdateFeedContract.Parse(
                        feed.Index,
                        feed.Manifest,
                        channel,
                        feed.ReleaseTag,
                        out deltas
                    );
                    foreach (
                        var package in packages.Where(package =>
                            package.Type == VelopackAssetType.Full
                        )
                    )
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
                        deltas.TryGetValue(package.Version.ToFullString(), out var delta);
                        if (
                            delta is not null
                            && UpdateFeedContract.CompareVersions(
                                delta.BaseAsset.Version,
                                installed
                            ) != 0
                        )
                        {
                            delta = null;
                        }

                        offer = new(preferences, channel, package, feed, delta);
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

    internal static string DownloadPath(
        string packagesRoot,
        VelopackAsset asset,
        string? payloadSha256 = null
    ) =>
        payloadSha256 is null
            ? Path.Combine(
                packagesRoot,
                "DeifinuDownloads",
                asset.SHA256.ToUpperInvariant(),
                asset.FileName
            )
            : Path.Combine(
                packagesRoot,
                "DeifinuDeltaDownloads",
                payloadSha256.ToUpperInvariant(),
                asset.FileName
            );

    private string PrepareDownloadPath(VelopackAsset asset) =>
        PreparePath(DownloadPath(packagesDirectory!, asset));

    private string PreparePath(string target)
    {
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

    private async Task CopyPackageAsync(
        UpdateFeedDocument feed,
        VelopackAsset asset,
        string temporary,
        CancellationToken cancellationToken
    )
    {
        await using var source = await feed.OpenPackageAsync(asset, cancellationToken)
            .ConfigureAwait(false);
        await using var destination = new FileStream(
            temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None, CopyBufferSize, useAsync: true
        );
        var buffer = new byte[CopyBufferSize];
        var remaining = asset.Size;
        // Bound each body read, including the final probe for unexpected extra bytes.
        // WaitAsync also releases the caller if the stream ignores cancellation.
        using var idle = new CancellationTokenSource(PackageIdleTimeout, clock ?? TimeProvider.System);
        using var reading = CancellationTokenSource.CreateLinkedTokenSource(idle.Token, cancellationToken);
        while (true)
        {
            int read;
            var pending = source.ReadAsync(buffer, reading.Token).AsTask();
            try
            {
                read = await pending.WaitAsync(reading.Token).ConfigureAwait(false);
                idle.CancelAfter(Timeout.InfiniteTimeSpan);
                reading.Token.ThrowIfCancellationRequested();
            }
            catch (OperationCanceledException ex)
            {
                // Disposing a non-cooperative stream may fault its outstanding read later.
                _ = ObserveLateReadAsync(pending);
                if (!idle.IsCancellationRequested || cancellationToken.IsCancellationRequested)
                    throw;
                throw new TimeoutException("The update package stream stopped responding.", ex);
            }
            if (read == 0)
            {
                return;
            }

            if (read > remaining)
            {
                throw new InvalidDataException("The update package exceeds the size in its feed.");
            }

            await destination.WriteAsync(buffer.AsMemory(0, read), cancellationToken).ConfigureAwait(false);
            remaining -= read;
            idle.CancelAfter(PackageIdleTimeout);
        }
    }

    private static async Task ObserveLateReadAsync(Task read) =>
        await read.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
}
