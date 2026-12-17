using System.Diagnostics;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class TemporaryWorkspaceStoreTests : IDisposable
{
    private const string OwnershipFile = "owner.txt";
    private const string ActiveFile = "active.lock";
    private const string TestFile = "capture.txt";
    private static readonly DateTimeOffset Now = new(2026, 12, 17, 0, 0, 0, TimeSpan.Zero);

    private readonly DirectoryInfo _fixture = Directory.CreateTempSubdirectory("dw-");
    private readonly TestClock _clock = new();
    private readonly string _root;
    private readonly TemporaryWorkspaceStore _store;

    public TemporaryWorkspaceStoreTests()
    {
        _root = Path.Combine(_fixture.FullName, "workspaces");
        _store = new(_root, _clock);
    }

    [Fact]
    public void OpenProvidesAnEmptyPayloadAndDisposalRemovesItsWorkspace()
    {
        Assert.False(Directory.Exists(_root));
        using var lease = _store.Open();
        var owner = lease.Payload.Parent!.FullName;
        Assert.Empty(lease.Payload.EnumerateFileSystemInfos());
        Assert.True(File.Exists(Path.Combine(owner, OwnershipFile)));
        File.WriteAllText(Path.Combine(lease.Payload.FullName, TestFile), "fixture");

        lease.Dispose();
        lease.Dispose();

        Assert.False(Directory.Exists(owner));
        Assert.True(Directory.Exists(_root));
    }

    [Fact]
    public void ConcurrentInstanceSkipsAnActiveWorkspaceAndReclaimsACrashedOne()
    {
        using var live = _store.Open();
        var crashed = Abandon(TimeSpan.FromDays(8));
        var otherInstance = new TemporaryWorkspaceStore(_root, _clock);
        _clock.UtcNow = Now.AddDays(8);

        using (
            File.Open(
                Path.Combine(crashed.FullName, ActiveFile),
                FileMode.Open,
                FileAccess.ReadWrite,
                FileShare.None
            )
        )
        {
            otherInstance.SweepAbandoned();

            Assert.True(Directory.Exists(live.Payload.FullName));
            Assert.True(Directory.Exists(crashed.FullName));
        }

        otherInstance.SweepAbandoned();

        Assert.True(Directory.Exists(live.Payload.FullName));
        Assert.False(Directory.Exists(crashed.FullName));
    }

    [Fact]
    public void StartupReclaimsOnlyWorkspacesStrictlyOlderThanSevenDays()
    {
        var recent = Abandon(TimeSpan.FromDays(6));
        var exact = Abandon(TimeSpan.FromDays(7));
        var expired = Abandon(TimeSpan.FromDays(7) + TimeSpan.FromTicks(1));

        _store.SweepAbandoned();

        Assert.True(Directory.Exists(recent.FullName));
        Assert.True(Directory.Exists(exact.FullName));
        Assert.False(Directory.Exists(expired.FullName));
    }

    [Fact]
    public void MatchingNamesAndInvalidMetadataDoNotAuthorizeCleanup()
    {
        var source = Abandon(TimeSpan.FromDays(8));
        var unknown = Directory.CreateDirectory(Path.Combine(_root, $"session-{Guid.NewGuid():N}"));
        var unrelated = Directory.CreateDirectory(Path.Combine(_root, "session-unrelated"));
        using (File.Create(Path.Combine(unknown.FullName, ActiveFile))) { }
        var mismatched = Directory.CreateDirectory(
            Path.Combine(_root, $"session-{Guid.NewGuid():N}")
        );
        File.Copy(
            Path.Combine(source.FullName, OwnershipFile),
            Path.Combine(mismatched.FullName, OwnershipFile)
        );
        using (File.Create(Path.Combine(mismatched.FullName, ActiveFile))) { }
        var unexpected = Abandon(TimeSpan.FromDays(8));
        File.WriteAllText(Path.Combine(unexpected.FullName, "user.txt"), "keep");

        _store.SweepAbandoned();

        Assert.False(Directory.Exists(source.FullName));
        Assert.True(Directory.Exists(unknown.FullName));
        Assert.True(Directory.Exists(unrelated.FullName));
        Assert.True(Directory.Exists(mismatched.FullName));
        Assert.Equal("keep", File.ReadAllText(Path.Combine(unexpected.FullName, "user.txt")));
    }

    [Fact]
    public void ALinkedWorkspaceAndALinkInsideThePayloadAreLeftAlone()
    {
        Directory.CreateDirectory(_root);
        var otherRoot = Path.Combine(_fixture.FullName, "outside");
        var otherStore = new TemporaryWorkspaceStore(otherRoot, _clock);
        var outside = Abandon(TimeSpan.FromDays(8), otherStore);
        var old = Abandon(TimeSpan.FromDays(8));
        var linkedSession = Path.Combine(_root, outside.Name);
        var linkedPayload = Path.Combine(old.FullName, "payload", "link");
        var outsidePayload = Path.Combine(outside.FullName, "payload");

        try
        {
            MakeJunction(linkedSession, outside.FullName);
            MakeJunction(linkedPayload, outsidePayload);

            _store.SweepAbandoned();

            Assert.True(File.Exists(Path.Combine(outsidePayload, TestFile)));
            Assert.True(Directory.Exists(old.FullName));
            Assert.True(Directory.Exists(linkedSession));
            Assert.True(Directory.Exists(linkedPayload));
        }
        finally
        {
            if (Directory.Exists(linkedSession))
            {
                Directory.Delete(linkedSession);
            }
            if (Directory.Exists(linkedPayload))
            {
                Directory.Delete(linkedPayload);
            }
        }
    }

    [Fact]
    public void AnInaccessiblePayloadDoesNotBlockOtherCleanupAndCanBeRetried()
    {
        var blocked = Abandon(TimeSpan.FromDays(8));
        var expired = Abandon(TimeSpan.FromDays(8));
        var file = Path.Combine(blocked.FullName, "payload", TestFile);
        using (File.Open(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            _store.SweepAbandoned();

            Assert.True(File.Exists(file));
            Assert.True(File.Exists(Path.Combine(blocked.FullName, OwnershipFile)));
            Assert.False(Directory.Exists(expired.FullName));
        }

        _store.SweepAbandoned();

        Assert.False(Directory.Exists(blocked.FullName));
    }

    [Fact]
    public void AnUnavailableRootDoesNotBreakStartupOrOverwriteTheExistingFile()
    {
        File.WriteAllText(_root, "unrelated");
        _store.SweepAbandoned();

        Assert.Equal("unrelated", File.ReadAllText(_root));
    }

    [Fact]
    public void ExplicitDestinationGuardDetectsTheReservedRootAndAnAlias()
    {
        using var lease = _store.Open();
        var alias = Path.Combine(_fixture.FullName, "alias");
        var other = Path.Combine(_fixture.FullName, "workspaces-old", "keep-export");

        try
        {
            MakeJunction(alias, lease.Payload.FullName);

            Assert.True(_store.IsInternalDestination(_root));
            Assert.True(
                _store.IsInternalDestination(Path.Combine(lease.Payload.FullName, "output"))
            );
            Assert.True(_store.IsInternalDestination(Path.Combine(alias, "future", "output")));
            Assert.False(_store.IsInternalDestination(other));
        }
        finally
        {
            if (Directory.Exists(alias))
            {
                Directory.Delete(alias);
            }
        }
    }

    [Fact]
    public void EachApplicationModeUsesOnlyItsOwnDataRoot()
    {
        var local = Path.Combine(_fixture.FullName, "local");
        var roaming = Path.Combine(_fixture.FullName, "roaming");
        var portable = Path.Combine(_fixture.FullName, "portable");

        foreach (var mode in Enum.GetValues<ApplicationMode>())
        {
            var paths = ApplicationPaths.Resolve(mode, local, roaming, portable);
            var store = TemporaryWorkspaceStore.ForApplication(paths);

            Assert.True(
                store.IsInternalDestination(Path.Combine(paths.DataRoot, "workspaces", "a"))
            );
            Assert.False(store.IsInternalDestination(paths.SettingsRoot));
        }
        Assert.Empty(_fixture.EnumerateFileSystemInfos());
    }

    public void Dispose() => _fixture.Delete(recursive: true);

    private DirectoryInfo Abandon(TimeSpan age, TemporaryWorkspaceStore? store = null)
    {
        _clock.UtcNow = Now - age;
        DirectoryInfo owner;
        string marker;
        try
        {
            using var lease = (store ?? _store).Open();
            owner = lease.Payload.Parent!;
            marker = File.ReadAllText(Path.Combine(owner.FullName, OwnershipFile));
        }
        finally
        {
            _clock.UtcNow = Now;
        }

        // Recreate the on-disk state a process leaves when it exits without disposing the lease.
        var payload = Directory.CreateDirectory(Path.Combine(owner.FullName, "payload"));
        File.WriteAllText(Path.Combine(owner.FullName, OwnershipFile), marker);
        File.WriteAllText(Path.Combine(payload.FullName, TestFile), "fixture");
        using (File.Create(Path.Combine(owner.FullName, ActiveFile))) { }
        return owner;
    }

    private static void MakeJunction(string path, string target)
    {
        var startInfo = new ProcessStartInfo(
            Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe")
        )
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
        };
        startInfo.ArgumentList.Add("-NoProfile");
        startInfo.ArgumentList.Add("-NonInteractive");
        startInfo.ArgumentList.Add("-Command");
        startInfo.ArgumentList.Add(
            "$ErrorActionPreference = 'Stop'; New-Item -ItemType Junction -Path $env:DEIFINU_FIXTURE_JUNCTION -Target $env:DEIFINU_FIXTURE_TARGET | Out-Null"
        );
        startInfo.Environment["DEIFINU_FIXTURE_JUNCTION"] = path;
        startInfo.Environment["DEIFINU_FIXTURE_TARGET"] = target;

        using var process = Process.Start(startInfo)!;
        var error = process.StandardError.ReadToEnd();
        process.WaitForExit();
        Assert.True(process.ExitCode == 0, error);
    }

    private sealed class TestClock : TimeProvider
    {
        public DateTimeOffset UtcNow { get; set; } = Now;

        public override DateTimeOffset GetUtcNow() => UtcNow;
    }
}
