using System.Diagnostics;
using System.Text.Json;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class InstallationActivityGateTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-admission-");

    [Fact]
    public void RestartIsBlockedByCliCompileAndByAnotherDesktop()
    {
        var first = new InstallationActivityGate(_root.FullName);
        var second = new InstallationActivityGate(_root.FullName);
        using var desktop = Enter(first, InstallationHostRole.Desktop);

        using (Enter(second, InstallationHostRole.Cli))
        {
            Assert.Equal(InstallationBlockReason.CliActive, first.TryBeginHandoff(desktop, out var handoff));
            Assert.Null(handoff);
        }

        using (Enter(second, InstallationHostRole.Desktop))
        {
            Assert.Equal(InstallationBlockReason.DesktopActive, first.TryBeginHandoff(desktop, out var handoff));
            Assert.Null(handoff);
        }

        var abandoned = Path.Combine(_root.FullName, $"desktop-{Guid.NewGuid():N}.lease");
        File.WriteAllBytes(abandoned, []);
        var retry = Begin(first, desktop);
        Assert.False(File.Exists(abandoned));
        retry.CancelFailedLaunch();
    }

    [Fact]
    public void FailedLaunchRestoresHostAdmission()
    {
        var first = new InstallationActivityGate(_root.FullName);
        var second = new InstallationActivityGate(_root.FullName);
        using var desktop = Enter(first, InstallationHostRole.Desktop);
        var handoff = Begin(first, desktop);

        Assert.Equal(InstallationBlockReason.UpdateInProgress, second.TryEnter(InstallationHostRole.Cli, out var cli));
        Assert.Null(cli);
        Assert.Equal(
            InstallationBlockReason.ResumePending,
            second.TryEnter(InstallationHostRole.Desktop, out var restarting, handoff.Nonce)
        );
        Assert.Null(restarting);
        handoff.ArmLaunch();
        Assert.Equal(
            InstallationBlockReason.UpdateInProgress,
            second.TryEnter(InstallationHostRole.Desktop, out _, Guid.NewGuid())
        );

        handoff.CancelFailedLaunch();
        using var admittedAgain = Enter(second, InstallationHostRole.Cli);
    }

    [Fact]
    public void OnlyTheRecordedHelperMayClaimTheHandoff()
    {
        var gate = new InstallationActivityGate(_root.FullName);
        using var desktop = Enter(gate, InstallationHostRole.Desktop);
        var handoff = Begin(gate, desktop);

        handoff.ArmLaunch();
        Assert.Equal(InstallationBlockReason.ResumePending, gate.TryClaimHandoff(handoff.Nonce, out _));
        handoff.RecordHelper(ExitedIdentity());

        Assert.Throws<InvalidOperationException>(handoff.CancelFailedLaunch);
        Assert.Equal(InstallationBlockReason.CoordinationUnavailable, gate.TryClaimHandoff(handoff.Nonce, out _));
        // The helper exited before it acquired permission to launch the updater.
        using var admitted = Enter(gate, InstallationHostRole.Cli);
    }

    [Fact]
    public void RestartWaitsForTrackedHelperAndUpdaterAndRejectsPidReuse()
    {
        var gate = new InstallationActivityGate(_root.FullName);
        var nonce = Guid.NewGuid();
        WriteState(nonce, phase: 5, helper: ExitedIdentity(), updater: CurrentIdentity());

        Assert.Equal(InstallationBlockReason.UpdateInProgress, gate.TryEnter(InstallationHostRole.Cli, out _));
        Assert.Equal(InstallationBlockReason.ResumePending, gate.TryEnter(InstallationHostRole.Desktop, out _, nonce));

        WriteState(nonce, phase: 5, helper: CurrentIdentity(), updater: ExitedIdentity(secondsAgo: 3));
        Assert.Equal(InstallationBlockReason.ResumePending, gate.TryEnter(InstallationHostRole.Desktop, out _, nonce));

        WriteState(nonce, phase: 5, helper: ExitedIdentity(), updater: ExitedIdentity(secondsAgo: 3));
        Assert.Equal(InstallationBlockReason.None, gate.TryEnter(InstallationHostRole.Desktop, out var resumed, nonce));
        using var admitted = Assert.IsType<InstallationHostLease>(resumed);
        Assert.False(File.Exists(Path.Combine(_root.FullName, "handoff.json")));
    }

    [Fact]
    public void RestartWaitsForAnUntrackedNativeUpdaterOnlyDuringTrackedCleanup()
    {
        var applicationRoot = Path.Combine(_root.FullName, "installed");
        var observedImages = new List<string>();
        var updaterStillActive = true;
        var gate = new InstallationActivityGate(_root.FullName, applicationRoot, image =>
        {
            observedImages.Add(image);
            return updaterStillActive;
        });
        using (Enter(gate, InstallationHostRole.Cli)) { }

        var nonce = Guid.NewGuid();
        WriteState(nonce, phase: 5, helper: CurrentIdentity(), updater: ExitedIdentity(secondsAgo: 3));
        Assert.Equal(InstallationBlockReason.ResumePending, gate.TryEnter(InstallationHostRole.Desktop, out _, nonce));
        Assert.Empty(observedImages);

        WriteState(nonce, phase: 5, helper: ExitedIdentity(), updater: ExitedIdentity(secondsAgo: 3));
        Assert.Equal(InstallationBlockReason.ResumePending, gate.TryEnter(InstallationHostRole.Desktop, out _, nonce));
        Assert.Equal(Path.Combine(applicationRoot, "Update.exe"), Assert.Single(observedImages));
        Assert.True(File.Exists(Path.Combine(_root.FullName, "handoff.json")));

        updaterStillActive = false;
        Assert.Equal(InstallationBlockReason.None, gate.TryEnter(InstallationHostRole.Desktop, out var resumed, nonce));
        using var admitted = Assert.IsType<InstallationHostLease>(resumed);
        Assert.False(File.Exists(Path.Combine(_root.FullName, "handoff.json")));
    }

    [Fact]
    public void RegisteredHelperArmsOnlyItsOwnHandoffAndCanReportLaunchFailure()
    {
        var gate = new InstallationActivityGate(_root.FullName);
        var nonce = Guid.NewGuid();
        WriteState(nonce, phase: 3, helper: CurrentIdentity());

        Assert.Equal(InstallationBlockReason.CoordinationUnavailable, gate.TryClaimHandoff(Guid.NewGuid(), out _));
        Assert.Equal(InstallationBlockReason.None, gate.TryClaimHandoff(nonce, out var claimed));
        var helper = Assert.IsType<InstallationUpdateHelper>(claimed);
        Assert.Equal(ExitedIdentity(secondsAgo: 2), helper.Origin);
        helper.ArmUpdater();
        Assert.Equal(InstallationBlockReason.UpdateInProgress, gate.TryEnter(InstallationHostRole.Cli, out _));
        helper.CancelFailedLaunch();
        using var admitted = Enter(gate, InstallationHostRole.Cli);
    }

    [Fact]
    public void AbandonedHelperSetupRecoversButUnrecordedNativeLaunchStaysFenced()
    {
        var gate = new InstallationActivityGate(_root.FullName);
        WriteState(Guid.NewGuid(), phase: 1);
        using (Enter(gate, InstallationHostRole.Cli)) { }
        WriteState(Guid.NewGuid(), phase: 2);
        using (Enter(gate, InstallationHostRole.Cli)) { }

        var launch = Guid.NewGuid();
        WriteState(launch, phase: 4, helper: ExitedIdentity());
        Assert.Equal(InstallationBlockReason.LaunchStatusUnknown, gate.TryEnter(InstallationHostRole.Cli, out _));
        Assert.Equal(InstallationBlockReason.LaunchStatusUnknown, gate.TryEnter(InstallationHostRole.Desktop, out _, launch));
        Assert.True(File.Exists(Path.Combine(_root.FullName, "handoff.json")));
    }

    [Fact]
    public void InvalidHandoffFailsClosedAndOtherInstallationsRemainIndependent()
    {
        File.WriteAllText(Path.Combine(_root.FullName, "handoff.json"), "{}");
        var gate = new InstallationActivityGate(_root.FullName);
        Assert.Equal(InstallationBlockReason.CoordinationUnavailable, gate.TryEnter(InstallationHostRole.Cli, out _));

        var portable = new InstallationActivityGate(Path.Combine(_root.FullName, "portable"));
        using var admitted = Enter(portable, InstallationHostRole.Cli);
    }

    private static InstallationHostLease Enter(InstallationActivityGate gate, InstallationHostRole role)
    {
        Assert.Equal(InstallationBlockReason.None, gate.TryEnter(role, out var lease));
        return Assert.IsType<InstallationHostLease>(lease);
    }

    private static InstallationUpdateHandoff Begin(InstallationActivityGate gate, InstallationHostLease lease)
    {
        Assert.Equal(InstallationBlockReason.None, gate.TryBeginHandoff(lease, out var handoff));
        return Assert.IsType<InstallationUpdateHandoff>(handoff);
    }

    private void WriteState(
        Guid nonce,
        int phase,
        InstallationProcessIdentity? helper = null,
        InstallationProcessIdentity? updater = null
    ) =>
        File.WriteAllText(
            Path.Combine(_root.FullName, "handoff.json"),
            JsonSerializer.Serialize(new
            {
                Version = 1,
                Nonce = nonce,
                Owner = ExitedIdentity(secondsAgo: 2),
                Phase = phase,
                Helper = helper,
                Updater = updater,
            })
        );

    private static InstallationProcessIdentity CurrentIdentity()
    {
        using var process = Process.GetCurrentProcess();
        return InstallationProcessIdentity.Capture(process);
    }

    private static InstallationProcessIdentity ExitedIdentity(int secondsAgo = 1)
    {
        var current = CurrentIdentity();
        return current with { StartTimeUtcTicks = current.StartTimeUtcTicks - secondsAgo * TimeSpan.TicksPerSecond };
    }

    public void Dispose() => _root.Delete(recursive: true);
}
