using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;

namespace Deifinu.Core.Hosting;

public enum InstallationHostRole
{
    Desktop,
    Cli,
}

public enum InstallationBlockReason
{
    None,
    DesktopActive,
    CliActive,
    UpdateInProgress,
    ResumePending,
    LaunchStatusUnknown,
    CoordinationUnavailable,
}

public readonly record struct InstallationProcessIdentity(int ProcessId, long StartTimeUtcTicks)
{
    public static InstallationProcessIdentity Capture(Process process) =>
        new(process.Id, process.StartTime.ToUniversalTime().Ticks);

    internal bool IsValid => ProcessId > 0 && StartTimeUtcTicks > 0 && StartTimeUtcTicks <= DateTime.MaxValue.Ticks;

    public bool IsDefinitelyExited()
    {
        try
        {
            using var process = Process.GetProcessById(ProcessId);
            return process.HasExited || Capture(process) != this;
        }
        catch (ArgumentException)
        {
            return true;
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or NotSupportedException)
        {
            return false;
        }
    }
}

/// <summary>Serializes host admission and update handoff for one installed or portable application.</summary>
public sealed class InstallationActivityGate
{
    private const string StateFileName = "handoff.json";
    private const string LockFileName = "admission.lock";
    private const string LeaseExtension = ".lease";
    private const string NativeUpdaterName = "Update.exe";
    private const int MaximumStateLength = 4096;
    private const int StateVersion = 1;
    private static readonly TimeSpan AdmissionLockTimeout = TimeSpan.FromSeconds(2);

    private readonly string _directory;
    private readonly string _statePath;
    private readonly string? _installationUpdaterPath;
    private readonly Func<string, bool> _isUpdaterActive;
    private readonly InstallationProcessIdentity _owner;

    public InstallationActivityGate(string directory, string? installationRoot = null)
        : this(directory, installationRoot, HasRunningUpdater) { }

    internal InstallationActivityGate(string directory, string? installationRoot, Func<string, bool> isUpdaterActive)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(directory);
        if (!Path.IsPathFullyQualified(directory))
        {
            throw new ArgumentException("The installation activity directory must be absolute.", nameof(directory));
        }

        if (installationRoot is not null)
        {
            if (!Path.IsPathFullyQualified(installationRoot))
            {
                throw new ArgumentException("The application installation root must be absolute.", nameof(installationRoot));
            }

            _installationUpdaterPath = Path.Combine(Path.GetFullPath(installationRoot), NativeUpdaterName);
        }

        _isUpdaterActive = isUpdaterActive;
        _directory = Path.GetFullPath(directory);
        _statePath = Path.Combine(_directory, StateFileName);
        using var process = Process.GetCurrentProcess();
        _owner = InstallationProcessIdentity.Capture(process);
    }

    public InstallationBlockReason TryEnter(
        InstallationHostRole role,
        out InstallationHostLease? lease,
        Guid? resumeNonce = null
    )
    {
        lease = null;
        try
        {
            using var admission = AcquireAdmissionLock();
            var reason = InspectHandoff(resumeNonce);
            if (reason != InstallationBlockReason.None)
            {
                return reason;
            }

            var path = Path.Combine(_directory, $"{RolePrefix(role)}{Guid.NewGuid():N}{LeaseExtension}");
            var handle = File.Open(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            lease = new(this, role, path, handle);
            return InstallationBlockReason.None;
        }
        catch (Exception ex) when (IsAccessFailure(ex))
        {
            return InstallationBlockReason.CoordinationUnavailable;
        }
    }

    public InstallationBlockReason TryBeginHandoff(
        InstallationHostLease lease,
        out InstallationUpdateHandoff? handoff
    )
    {
        ArgumentNullException.ThrowIfNull(lease);
        handoff = null;
        if (lease.Gate != this || lease.Role != InstallationHostRole.Desktop || !lease.IsActive)
        {
            return InstallationBlockReason.CoordinationUnavailable;
        }

        try
        {
            using var admission = AcquireAdmissionLock();
            var reason = InspectHandoff(resumeNonce: null);
            if (reason != InstallationBlockReason.None)
            {
                return reason;
            }

            if (HasOtherHost(InstallationHostRole.Desktop, lease.Path))
            {
                return InstallationBlockReason.DesktopActive;
            }

            if (HasOtherHost(InstallationHostRole.Cli, lease.Path))
            {
                return InstallationBlockReason.CliActive;
            }

            var nonce = Guid.NewGuid();
            WriteState(new(StateVersion, nonce, _owner, HandoffPhase.Prepared, Helper: null, Updater: null));
            handoff = new(this, nonce);
            return InstallationBlockReason.None;
        }
        catch (Exception ex) when (IsAccessFailure(ex))
        {
            return InstallationBlockReason.CoordinationUnavailable;
        }
    }

    public InstallationBlockReason TryClaimHandoff(Guid nonce, out InstallationUpdateHelper? helper)
    {
        helper = null;
        try
        {
            using var admission = AcquireAdmissionLock();
            var state = ReadState();
            if (state is null || state.Nonce != nonce)
            {
                return InstallationBlockReason.CoordinationUnavailable;
            }

            if (
                (state.Phase is HandoffPhase.Prepared or HandoffPhase.StartingHelper)
                && !state.Owner.IsDefinitelyExited()
            )
            {
                return InstallationBlockReason.ResumePending;
            }

            if (state.Phase != HandoffPhase.HelperTracked || state.Helper != _owner)
            {
                return InstallationBlockReason.CoordinationUnavailable;
            }

            helper = new(this, nonce, state.Owner);
            return InstallationBlockReason.None;
        }
        catch (Exception ex) when (IsAccessFailure(ex))
        {
            return InstallationBlockReason.CoordinationUnavailable;
        }
    }

    internal void ArmLaunch(Guid nonce)
    {
        using var admission = AcquireAdmissionLock();
        var state = RequireOriginState(nonce, HandoffPhase.Prepared);
        WriteState(state with { Phase = HandoffPhase.StartingHelper });
    }

    internal void RecordHelper(Guid nonce, InstallationProcessIdentity helper)
    {
        if (!helper.IsValid || helper == _owner)
        {
            throw new ArgumentException("The update helper process identity is invalid.", nameof(helper));
        }

        using var admission = AcquireAdmissionLock();
        var state = RequireOriginState(nonce, HandoffPhase.StartingHelper);
        WriteState(state with { Phase = HandoffPhase.HelperTracked, Helper = helper });
    }

    internal void CancelHelperStart(Guid nonce)
    {
        using var admission = AcquireAdmissionLock();
        RequireOriginState(nonce, HandoffPhase.Prepared, HandoffPhase.StartingHelper);
        File.Delete(_statePath);
    }

    internal void ArmUpdater(Guid nonce)
    {
        using var admission = AcquireAdmissionLock();
        var state = RequireHelperState(nonce, HandoffPhase.HelperTracked);
        if (!state.Owner.IsDefinitelyExited())
        {
            throw new InvalidOperationException("The desktop must exit before the updater can start.");
        }

        WriteState(state with { Phase = HandoffPhase.StartingUpdater });
    }

    internal void RecordUpdater(Guid nonce, InstallationProcessIdentity updater)
    {
        using var admission = AcquireAdmissionLock();
        var state = RequireHelperState(nonce, HandoffPhase.StartingUpdater);
        if (!updater.IsValid || updater == _owner || updater == state.Owner)
        {
            throw new ArgumentException("The updater process identity is invalid.", nameof(updater));
        }

        WriteState(state with { Phase = HandoffPhase.UpdaterTracked, Updater = updater });
    }

    internal void CancelUpdaterStart(Guid nonce)
    {
        using var admission = AcquireAdmissionLock();
        RequireHelperState(nonce, HandoffPhase.HelperTracked, HandoffPhase.StartingUpdater);
        File.Delete(_statePath);
    }

    private InstallationBlockReason InspectHandoff(Guid? resumeNonce)
    {
        var state = ReadState();
        if (state is null)
        {
            return InstallationBlockReason.None;
        }

        if (state.Phase == HandoffPhase.StartingUpdater && state.Helper!.Value.IsDefinitelyExited())
        {
            // A crash between native launch and recording its identity cannot prove the updater is absent.
            return InstallationBlockReason.LaunchStatusUnknown;
        }

        var finished = state.Phase switch
        {
            HandoffPhase.Prepared or HandoffPhase.StartingHelper => state.Owner.IsDefinitelyExited(),
            HandoffPhase.HelperTracked => state.Helper!.Value.IsDefinitelyExited(),
            HandoffPhase.UpdaterTracked => IsNativeUpdateComplete(state),
            _ => false,
        };
        if (finished)
        {
            File.Delete(_statePath);
            return InstallationBlockReason.None;
        }

        return resumeNonce == state.Nonce
            ? InstallationBlockReason.ResumePending
            : InstallationBlockReason.UpdateInProgress;
    }

    private bool IsNativeUpdateComplete(HandoffState state) =>
        state.Helper!.Value.IsDefinitelyExited()
        && state.Updater!.Value.IsDefinitelyExited()
        // Velopack can hand off to an elevated process which outlives the originally observed PID.
        && (_installationUpdaterPath is null || !_isUpdaterActive(_installationUpdaterPath));

    private static bool HasRunningUpdater(string expectedImage)
    {
        Process[] processes;
        try
        {
            processes = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(NativeUpdaterName));
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or NotSupportedException)
        {
            return true;
        }

        try
        {
            return processes.Any(process => CouldBeInstallationUpdater(process, expectedImage));
        }
        finally
        {
            foreach (var process in processes)
            {
                process.Dispose();
            }
        }
    }

    private static bool CouldBeInstallationUpdater(Process process, string expectedImage)
    {
        try
        {
            if (process.HasExited)
            {
                return false;
            }

            var actualImage = process.MainModule?.FileName;
            return actualImage is null
                || string.Equals(Path.GetFullPath(actualImage), expectedImage, StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or NotSupportedException)
        {
            return true;
        }
    }

    private HandoffState RequireOriginState(Guid nonce, HandoffPhase phase, HandoffPhase? alternative = null)
    {
        var state = RequireState(nonce, phase, alternative);
        return state.Owner == _owner
            ? state
            : throw new InvalidOperationException("The desktop does not own the update handoff.");
    }

    private HandoffState RequireHelperState(Guid nonce, HandoffPhase phase, HandoffPhase? alternative = null)
    {
        var state = RequireState(nonce, phase, alternative);
        return state.Helper == _owner
            ? state
            : throw new InvalidOperationException("The update helper does not own the handoff.");
    }

    private HandoffState RequireState(Guid nonce, HandoffPhase phase, HandoffPhase? alternative)
    {
        var state = ReadState();
        if (state is null || state.Nonce != nonce ||
            (state.Phase != phase && state.Phase != alternative))
        {
            throw new InvalidOperationException("The update handoff is no longer in the expected state.");
        }

        return state;
    }

    private bool HasOtherHost(InstallationHostRole role, string ownPath)
    {
        var prefix = RolePrefix(role);
        foreach (var path in Directory.EnumerateFiles(_directory, $"{prefix}*{LeaseExtension}"))
        {
            if (string.Equals(path, ownPath, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var name = Path.GetFileNameWithoutExtension(path);
            if (!name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                !Guid.TryParseExact(name.AsSpan(prefix.Length), "N", out _))
            {
                continue;
            }

            try
            {
                EnsurePathType(path, directory: false);
                using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.None)) { }
                TryDelete(path);
            }
            catch (FileNotFoundException) { }
            catch (IOException ex) when (IsSharingViolation(ex))
            {
                return true;
            }
        }

        return false;
    }

    private FileStream AcquireAdmissionLock()
    {
        EnsurePathType(_directory, directory: true);
        Directory.CreateDirectory(_directory);
        EnsurePathType(_directory, directory: true);
        var lockPath = Path.Combine(_directory, LockFileName);
        var started = Stopwatch.GetTimestamp();
        while (true)
        {
            try
            {
                EnsurePathType(lockPath, directory: false);
                return File.Open(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException ex) when (IsSharingViolation(ex) && Stopwatch.GetElapsedTime(started) < AdmissionLockTimeout)
            {
                Thread.Sleep(15);
            }
        }
    }

    private HandoffState? ReadState()
    {
        try
        {
            EnsurePathType(_statePath, directory: false);
            using var stream = File.Open(_statePath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (stream.Length is 0 or > MaximumStateLength)
            {
                throw new InvalidDataException("The update handoff marker has an invalid size.");
            }

            var state = JsonSerializer.Deserialize<HandoffState>(stream);
            return state is { } && state.IsValid
                ? state
                : throw new InvalidDataException("The update handoff marker is invalid.");
        }
        catch (FileNotFoundException)
        {
            return null;
        }
    }

    private void WriteState(HandoffState state)
    {
        var temporary = Path.Combine(_directory, $"handoff-{Guid.NewGuid():N}.tmp");
        try
        {
            using (var stream = File.Open(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                JsonSerializer.Serialize(stream, state);
                stream.Flush(flushToDisk: true);
            }

            File.Move(temporary, _statePath, overwrite: true);
        }
        finally
        {
            TryDelete(temporary);
        }
    }

    private static string RolePrefix(InstallationHostRole role) => role switch
    {
        InstallationHostRole.Desktop => "desktop-",
        InstallationHostRole.Cli => "cli-",
        _ => throw new ArgumentOutOfRangeException(nameof(role)),
    };

    private static void EnsurePathType(string path, bool directory)
    {
        try
        {
            var attributes = File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint);
            if (attributes != (directory ? FileAttributes.Directory : 0))
            {
                throw new IOException("The installation activity directory contains a linked or unexpected path.");
            }
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException) { }
    }

    internal static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    private static bool IsSharingViolation(IOException ex) =>
        ex.HResult == unchecked((int)0x80070020) || ex.HResult == unchecked((int)0x80070021);

    private static bool IsAccessFailure(Exception ex) =>
        ex is IOException or UnauthorizedAccessException or InvalidDataException or JsonException;

    private enum HandoffPhase
    {
        Prepared = 1,
        StartingHelper,
        HelperTracked,
        StartingUpdater,
        UpdaterTracked,
    }

    private sealed record HandoffState(
        int Version,
        Guid Nonce,
        InstallationProcessIdentity Owner,
        HandoffPhase Phase,
        InstallationProcessIdentity? Helper,
        InstallationProcessIdentity? Updater
    )
    {
        internal bool IsValid => Version == StateVersion && Nonce != Guid.Empty && Owner.IsValid &&
            (Phase switch
            {
                HandoffPhase.Prepared or HandoffPhase.StartingHelper => Helper is null && Updater is null,
                HandoffPhase.HelperTracked or HandoffPhase.StartingUpdater => HasValidHelper && Updater is null,
                HandoffPhase.UpdaterTracked =>
                    HasValidHelper && Updater is { IsValid: true } updater && updater != Owner && updater != Helper,
                _ => false,
            });

        private bool HasValidHelper => Helper is { IsValid: true } helper && helper != Owner;
    }
}

public sealed class InstallationHostLease : IDisposable
{
    private FileStream? _handle;

    internal InstallationHostLease(
        InstallationActivityGate gate, InstallationHostRole role, string path, FileStream handle
    )
    {
        Gate = gate;
        Role = role;
        Path = path;
        _handle = handle;
    }

    internal InstallationActivityGate Gate { get; }
    internal InstallationHostRole Role { get; }
    internal string Path { get; }
    internal bool IsActive => Volatile.Read(ref _handle) is not null;

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _handle, null) is { } handle)
        {
            handle.Dispose();
            InstallationActivityGate.TryDelete(Path);
        }
    }
}

public sealed class InstallationUpdateHandoff
{
    private readonly InstallationActivityGate _gate;

    internal InstallationUpdateHandoff(InstallationActivityGate gate, Guid nonce)
    {
        _gate = gate;
        Nonce = nonce;
    }

    public Guid Nonce { get; }

    public void ArmLaunch() => _gate.ArmLaunch(Nonce);

    public void RecordHelper(InstallationProcessIdentity helper) => _gate.RecordHelper(Nonce, helper);

    /// <summary>Clears the handoff before a helper has been registered. An unregistered helper cannot run the updater.</summary>
    public void CancelFailedLaunch() => _gate.CancelHelperStart(Nonce);
}

public sealed class InstallationUpdateHelper
{
    private readonly InstallationActivityGate _gate;
    private readonly Guid _nonce;

    internal InstallationUpdateHelper(InstallationActivityGate gate, Guid nonce, InstallationProcessIdentity origin)
    {
        _gate = gate;
        _nonce = nonce;
        Origin = origin;
    }

    public InstallationProcessIdentity Origin { get; }
    public void ArmUpdater() => _gate.ArmUpdater(_nonce);
    public void RecordUpdater(InstallationProcessIdentity updater) => _gate.RecordUpdater(_nonce, updater);

    /// <summary>Clears the handoff after the caller confirms that it did not start a native updater.</summary>
    public void CancelFailedLaunch() => _gate.CancelUpdaterStart(_nonce);
}
