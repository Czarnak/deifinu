using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using Deifinu.App.Bridge;
using Deifinu.Core.Hosting;
using Velopack;
using Velopack.Locators;

namespace Deifinu.App.Updates;

internal enum UpdateRestartBlocker
{
    Unavailable,
    InProgress,
    DisconnectTia,
    OperationActive,
    EditorUnsaved,
    OtherProcess,
    CliActive,
    DesktopActive,
    CoordinationUnavailable,
    LaunchStatusUnknown,
    PackageInvalid,
    PackageUnavailable,
    StartFailed,
}

internal sealed record DesktopRestartResult(IDisposable? Reservation, UpdateRestartBlocker? Blocker);

internal enum DesktopUpdateHelperStatus
{
    Unclaimed,
    Failed,
    Started,
    Unconfirmed,
}

internal static class DesktopUpdateRestart
{
    private const string HelperArgument = "--deifinu-update-coordinator";
    private const string ResumeArgument = "--deifinu-update-resume";
    private const string NativeUpdater = "Update.exe";

    internal static bool IsHelper(string[] args) => args is [HelperArgument, ..];

    internal static Guid? ReadResumeNonce(string[] args) =>
        args is [ResumeArgument, var value] && Guid.TryParseExact(value, "N", out var nonce)
            ? nonce
            : null;

    internal static async Task<DesktopRestartResult> TryStartHandoffAsync(
        DesktopUpdateService updates,
        DownloadedDesktopUpdate download,
        InstallationActivityGate? gate,
        InstallationHostLease? hostLease,
        IVelopackLocator? locator,
        Func<
            CancellationToken,
            Task<(IDisposable? Reservation, HostRestartBlocker Blocker)>
        > reserveHost,
        CancellationToken cancellationToken
    )
    {
        if (gate is null || hostLease is null || locator?.RootAppDir is not { } root)
        {
            return new(null, UpdateRestartBlocker.Unavailable);
        }

        return await TryStartHandoffCoreAsync(
            updates, download, gate, hostLease, reserveHost,
            () => HasOtherInstallationProcess(root, Environment.ProcessId),
            start =>
            {
                using var helper = Process.Start(start)
                    ?? throw new IOException("Could not start the update coordinator.");
                return InstallationProcessIdentity.Capture(helper);
            },
            cancellationToken
        ).ConfigureAwait(false);
    }

    internal static async Task<DesktopRestartResult> TryStartHandoffCoreAsync(
        DesktopUpdateService updates,
        DownloadedDesktopUpdate download,
        InstallationActivityGate gate,
        InstallationHostLease hostLease,
        Func<CancellationToken, Task<(IDisposable? Reservation, HostRestartBlocker Blocker)>> reserveHost,
        Func<bool> hasOtherProcess,
        Func<ProcessStartInfo, InstallationProcessIdentity> startHelper,
        CancellationToken cancellationToken
    )
    {
        var (reservation, blocker) = await reserveHost(cancellationToken).ConfigureAwait(false);
        if (reservation is null)
        {
            return new(null, HostBlocker(blocker));
        }

        InstallationUpdateHandoff? handoff = null;
        var restarting = false;
        try
        {
            var status = gate.TryBeginHandoff(hostLease, out handoff);
            if (status != InstallationBlockReason.None || handoff is null)
            {
                return new(null, InstallationBlocker(status));
            }

            if (hasOtherProcess())
            {
                return new(null, UpdateRestartBlocker.OtherProcess);
            }

            // Only package verification can invalidate a download. A missing helper
            // can throw the same exception after the package has been verified.
            try
            {
                await updates.VerifyReadyToApplyAsync(download, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is InvalidDataException or FileNotFoundException or DirectoryNotFoundException)
            {
                return new(null, UpdateRestartBlocker.PackageInvalid);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return new(null, UpdateRestartBlocker.PackageUnavailable);
            }
            cancellationToken.ThrowIfCancellationRequested();
            var start = CreateHelperStart(download, handoff.Nonce);
            handoff.ArmLaunch();
            handoff.RecordHelper(startHelper(start));
            restarting = true;
            return new(reservation, null);
        }
        catch (Exception ex)
            when (ex
                    is InvalidDataException
                        or IOException
                        or UnauthorizedAccessException
                        or InvalidOperationException
                        or Win32Exception
            )
        {
            return new(null, UpdateRestartBlocker.StartFailed);
        }
        finally
        {
            if (!restarting && handoff is not null)
            {
                TryCancel(handoff.CancelFailedLaunch);
            }

            if (!restarting)
            {
                reservation.Dispose();
            }
        }
    }

    // This process has no desktop or worker session. It waits for the real desktop process
    // to exit before calling Velopack, whose own wait continues after a timeout.
    internal static DesktopUpdateHelperStatus RunHelper(string[] args)
    {
        if (
            !TryReadHelperArguments(
                args,
                out var nonce,
                out var channel,
                out var asset,
                out var payloadSha256
            )
        )
        {
            return DesktopUpdateHelperStatus.Unclaimed;
        }

        InstallationUpdateHelper? helper = null;
        var updaterStarted = false;
        try
        {
            var paths = ApplicationPaths.ResolveForExecutable();
            if (paths.UpdateCoordinationRoot is not { } coordinationRoot)
            {
                return DesktopUpdateHelperStatus.Unclaimed;
            }

            var gate = new InstallationActivityGate(
                Path.Combine(coordinationRoot, "installation-activity"),
                installationRoot: paths.PortableRoot ?? coordinationRoot
            );
            var watch = Stopwatch.StartNew();
            var claim = gate.TryClaimHandoff(nonce, out helper);
            while (
                claim == InstallationBlockReason.ResumePending
                && watch.Elapsed < TimeSpan.FromSeconds(15)
            )
            {
                Thread.Sleep(75);
                claim = gate.TryClaimHandoff(nonce, out helper);
            }

            if (claim != InstallationBlockReason.None || helper is null)
            {
                return DesktopUpdateHelperStatus.Unclaimed;
            }

            watch.Restart();
            while (!helper.Origin.IsDefinitelyExited())
            {
                if (watch.Elapsed >= TimeSpan.FromMinutes(1))
                {
                    return DesktopUpdateHelperStatus.Failed;
                }

                Thread.Sleep(100);
            }

            var locator = DesktopUpdateStartup.CreateLocator(paths);
            if (
                locator.RootAppDir is not { } root
                || locator.UpdateExePath is not { } updater
                || locator.PackagesDir is not { } packages
                || locator.CurrentlyInstalledVersion is not { } installed
                || UpdateFeedContract.CompareVersions(asset.Version, installed) <= 0
                || HasOtherInstallationProcess(root, Environment.ProcessId)
            )
            {
                return DesktopUpdateHelperStatus.Failed;
            }

            VerifyWritableRoot(root);
            var package = DesktopUpdateService.DownloadPath(packages, asset, payloadSha256);
            DesktopUpdateService.VerifyLocalCache(packages, package);
            DownloadedUpdatePackage
                .VerifyAsync(package, asset, channel, CancellationToken.None)
                .GetAwaiter()
                .GetResult();
            var start = CreateUpdaterStart(updater, root, package, Environment.ProcessId, nonce);
            helper.ArmUpdater();
            using var process = Process.Start(start)
                ?? throw new IOException("Could not start Update.exe.");
            updaterStarted = true;
            helper.RecordUpdater(InstallationProcessIdentity.Capture(process));
            return DesktopUpdateHelperStatus.Started;
        }
        catch (Exception ex)
            when (ex
                    is InvalidDataException
                        or IOException
                        or UnauthorizedAccessException
                        or InvalidOperationException
                        or Win32Exception
            )
        {
            if (updaterStarted)
            {
                return DesktopUpdateHelperStatus.Unconfirmed;
            }

            return helper is null
                ? DesktopUpdateHelperStatus.Unclaimed
                : DesktopUpdateHelperStatus.Failed;
        }
        finally
        {
            if (!updaterStarted && helper is not null)
            {
                TryCancel(helper.CancelFailedLaunch);
            }
        }
    }

    internal static ProcessStartInfo CreateUpdaterStart(
        string updater,
        string root,
        string package,
        int helperPid,
        Guid nonce
    )
    {
        // The SDK silently falls back to another full package when the selected file is missing.
        // Passing an exact path keeps a disappearing package a failed update.
        var start = new ProcessStartInfo(updater)
        {
            UseShellExecute = false,
            WorkingDirectory = root,
        };
        string[] arguments =
        [
            "apply",
            "--package",
            package,
            "--waitPid",
            helperPid.ToString(CultureInfo.InvariantCulture),
            "--rootDir",
            root,
            "--packageDir",
            Path.GetDirectoryName(package)!,
            "--",
            ResumeArgument,
            nonce.ToString("N"),
        ];
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        return start;
    }

    private static ProcessStartInfo CreateHelperStart(DownloadedDesktopUpdate download, Guid nonce)
    {
        var current = Environment.ProcessPath
            ?? throw new IOException("The desktop executable was not found.");
        var start = new ProcessStartInfo(current) { UseShellExecute = false };
        var asset = download.PreparedAsset;
        string[] arguments =
        [
            HelperArgument,
            nonce.ToString("N"),
            download.Offer.Channel,
            asset.Version.ToString(),
            asset.SHA256,
            asset.Size.ToString(CultureInfo.InvariantCulture),
            download.PayloadSha256 ?? "",
        ];
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        return start;
    }

    private static bool TryReadHelperArguments(
        string[] args,
        out Guid nonce,
        out string channel,
        out VelopackAsset asset,
        out string? payloadSha256
    )
    {
        nonce = Guid.Empty;
        channel = "";
        asset = new VelopackAsset();
        payloadSha256 = null;
        if (
            args
                is not [
                    HelperArgument,
                    var nonceText,
                    var channelText,
                    var versionText,
                    var sha256,
                    var sizeText,
                    var payload,
                ]
            || !Guid.TryParseExact(nonceText, "N", out nonce)
            || channelText
                is not (UpdateFeedContract.StableChannel or UpdateFeedContract.BetaChannel)
            || !UpdateFeedContract.IsSha256(sha256)
            || (payload.Length != 0 && !UpdateFeedContract.IsSha256(payload))
            || !long.TryParse(
                sizeText,
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out var size
            )
            || size < 1
        )
        {
            return false;
        }

        SemanticVersion version;
        try
        {
            version = ProductUpdateVersion.Parse(versionText);
        }
        catch (InvalidDataException)
        {
            return false;
        }

        channel = channelText;
        payloadSha256 = payload.Length == 0 ? null : payload;
        var id = ApplicationPaths.PackageId;
        asset = new VelopackAsset
        {
            FileName = $"{id}-{versionText}-{channel}-full.nupkg",
            PackageId = id,
            Version = version,
            Type = VelopackAssetType.Full,
            SHA256 = sha256,
            Size = size,
        };
        return true;
    }

    private static void VerifyWritableRoot(string root)
    {
        using var probe = new FileStream(
            Path.Combine(root, $".deifinu-update-{Guid.NewGuid():N}"),
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None,
            1,
            FileOptions.DeleteOnClose
        );
    }

    private static bool HasOtherInstallationProcess(string root, int currentPid)
    {
        // This also catches a worker or host left by an older build without an activity lease.
        string[] names =
        [
            "Deifinu",
            "deifinu-cli",
            "Deifinu.Worker",
            "Deifinu.Worker.Dev",
            Path.GetFileNameWithoutExtension(NativeUpdater),
        ];
        var scope = Path.TrimEndingDirectorySeparator(root) + Path.DirectorySeparatorChar;
        foreach (var name in names)
        {
            var processes = Process.GetProcessesByName(name);
            try
            {
                foreach (var process in processes)
                {
                    if (process.Id != currentPid && IsInInstallation(process, scope))
                    {
                        return true;
                    }
                }
            }
            finally
            {
                foreach (var process in processes)
                {
                    process.Dispose();
                }
            }
        }

        return false;
    }

    private static bool IsInInstallation(Process process, string root)
    {
        try
        {
            return !process.HasExited
                && (
                    process.MainModule?.FileName is not { } image
                    || image.StartsWith(root, StringComparison.OrdinalIgnoreCase)
                );
        }
        catch (Win32Exception)
        {
            return !process.HasExited;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static void TryCancel(Action cancel)
    {
        try
        {
            cancel();
        }
        catch (Exception ex)
            when (ex is IOException or UnauthorizedAccessException or InvalidOperationException) { }
    }

    private static UpdateRestartBlocker HostBlocker(HostRestartBlocker blocker) =>
        blocker switch
        {
            HostRestartBlocker.TiaAttached => UpdateRestartBlocker.DisconnectTia,
            HostRestartBlocker.TiaOperation or HostRestartBlocker.HostOperation =>
                UpdateRestartBlocker.OperationActive,
            HostRestartBlocker.EditorUnsaved => UpdateRestartBlocker.EditorUnsaved,
            HostRestartBlocker.WorkerActive => UpdateRestartBlocker.OtherProcess,
            HostRestartBlocker.RestartInProgress => UpdateRestartBlocker.InProgress,
            _ => UpdateRestartBlocker.Unavailable,
        };

    private static UpdateRestartBlocker InstallationBlocker(InstallationBlockReason blocker) =>
        blocker switch
        {
            InstallationBlockReason.CliActive => UpdateRestartBlocker.CliActive,
            InstallationBlockReason.DesktopActive => UpdateRestartBlocker.DesktopActive,
            InstallationBlockReason.CoordinationUnavailable => UpdateRestartBlocker.CoordinationUnavailable,
            InstallationBlockReason.LaunchStatusUnknown => UpdateRestartBlocker.LaunchStatusUnknown,
            _ => UpdateRestartBlocker.InProgress,
        };
}
