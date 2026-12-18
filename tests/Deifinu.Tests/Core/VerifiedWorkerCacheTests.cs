using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.Core.Worker;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class VerifiedWorkerCacheTests : IDisposable
{
    private const string WorkerName = "Deifinu.Worker.exe";
    private const string DependencyPath = "support/dependency.dll";
    private const string OriginalDependency = "dependency v1";
    private static readonly DateTime PinnedTimestamp = new(2000, 1, 1, 0, 0, 0, DateTimeKind.Utc);
    private static readonly TimeSpan TestTimeout = TimeSpan.FromSeconds(15);
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-worker-cache-");
    private readonly string _source;
    private readonly string _cacheRoot;
    private readonly string _lockPath;

    public VerifiedWorkerCacheTests()
    {
        _source = _root.CreateSubdirectory("bundled").FullName;
        _cacheRoot = Path.Combine(_root.FullName, "cache");
        _lockPath = Path.Combine(_root.FullName, "worker.lock");
        Directory.CreateDirectory(Path.Combine(_source, "support"));
        File.WriteAllText(Path.Combine(_source, WorkerName), "worker");
        File.WriteAllText(Path.Combine(_source, DependencyPath), OriginalDependency);
    }

    [Fact]
    public void FirstLaunchPublishesACompletePinnedCopyAndReuseLeavesItIntact()
    {
        var cache = CreateCache();
        Assert.False(Directory.Exists(_cacheRoot));

        var worker = cache.Start(path =>
        {
            Assert.Equal(WorkerName, Path.GetFileName(path));
            Assert.Equal("worker", File.ReadAllText(path));
            Assert.Equal(OriginalDependency, File.ReadAllText(CachedDependency(path)));
            Assert.Equal(PinnedTimestamp, File.GetLastWriteTimeUtc(path));
            Assert.Matches("^[0-9a-f]{64}$", Path.GetFileName(Path.GetDirectoryName(path)!));
            Assert.Equal(_cacheRoot, Directory.GetParent(path)!.Parent!.FullName);
            return path;
        });

        var unchangedDependencyTime = PinnedTimestamp.AddDays(1);
        File.SetLastWriteTimeUtc(CachedDependency(worker), unchangedDependencyTime);
        Assert.Equal(worker, Launch(cache));
        Assert.Equal(unchangedDependencyTime, File.GetLastWriteTimeUtc(CachedDependency(worker)));
        Assert.Equal(PinnedTimestamp, File.GetLastWriteTimeUtc(worker));
    }

    [Fact]
    public void ADependencyChangeSelectsANewCacheFolderWithTheSameExecutable()
    {
        var cache = CreateCache();
        var firstWorker = Launch(cache);
        var sourceDependency = Path.Combine(_source, DependencyPath);
        var originalTimestamp = File.GetLastWriteTimeUtc(sourceDependency);
        File.WriteAllText(sourceDependency, "dependency v2");
        File.SetLastWriteTimeUtc(sourceDependency, originalTimestamp);

        var nextWorker = Launch(cache);
        Assert.NotEqual(firstWorker, nextWorker);
        Assert.Equal(File.ReadAllBytes(firstWorker), File.ReadAllBytes(nextWorker));
        Assert.Equal(OriginalDependency, File.ReadAllText(CachedDependency(firstWorker)));
        Assert.Equal("dependency v2", File.ReadAllText(CachedDependency(nextWorker)));
        Assert.Equal(PinnedTimestamp, File.GetLastWriteTimeUtc(nextWorker));
    }

    [Theory]
    [InlineData("same-timestamp corruption")]
    [InlineData("timestamp drift")]
    [InlineData("extra file")]
    [InlineData("missing dependency")]
    [InlineData("file instead of digest directory")]
    public void InvalidCachedFilesAreRepairedBeforeLaunch(string damage)
    {
        var cache = CreateCache();
        var worker = Launch(cache);
        var dependency = CachedDependency(worker);
        var unexpected = Path.Combine(Path.GetDirectoryName(worker)!, "extra.dll");
        switch (damage)
        {
            case "same-timestamp corruption":
                var previous = File.GetLastWriteTimeUtc(dependency);
                File.WriteAllText(dependency, "dependency XX");
                File.SetLastWriteTimeUtc(dependency, previous);
                break;
            case "timestamp drift":
                File.SetLastWriteTimeUtc(worker, PinnedTimestamp.AddDays(2));
                break;
            case "extra file":
                File.WriteAllText(unexpected, "unexpected");
                break;
            case "missing dependency":
                File.Delete(dependency);
                break;
            case "file instead of digest directory":
                var folder = Path.GetDirectoryName(worker)!;
                Assert.Equal(_cacheRoot, Directory.GetParent(folder)!.FullName);
                Directory.Delete(folder, recursive: true);
                File.WriteAllText(folder, "ordinary file at the worker digest");
                break;
        }

        cache.Start(path =>
        {
            Assert.Equal(worker, path);
            Assert.Equal(OriginalDependency, File.ReadAllText(dependency));
            Assert.Equal(PinnedTimestamp, File.GetLastWriteTimeUtc(path));
            Assert.False(File.Exists(unexpected));
            return path;
        });
    }

    [Theory]
    [InlineData("missing source")]
    [InlineData("corrupt source dependency")]
    [InlineData("extra source file")]
    public void LockedLaunchRejectsInvalidSourceEvenWithAValidCachedCopy(string damage)
    {
        WriteLock();
        var cache = CreateCache(_lockPath);
        var worker = Launch(cache);
        switch (damage)
        {
            case "missing source":
                Directory.Move(_source, Path.Combine(_root.FullName, "unavailable"));
                break;
            case "corrupt source dependency":
                File.WriteAllText(Path.Combine(_source, DependencyPath), "different bytes");
                break;
            case "extra source file":
                File.WriteAllText(Path.Combine(_source, "extra.dll"), "unexpected");
                break;
        }

        Assert.Throws<WorkerCrashedException>(() => Launch(cache));
        Assert.True(File.Exists(worker));
        Assert.Equal(OriginalDependency, File.ReadAllText(CachedDependency(worker)));
    }

    [Fact]
    public async Task SimultaneousHostLaunchesShareTheSameWorkerAndHoldTheFileGate()
    {
        var app = CreateCache();
        var cli = CreateCache();
        var firstLaunched = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var secondStarting = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        using var releaseFirst = new ManualResetEventSlim();
        var first = Task.Run(() => app.Start(path =>
        {
            firstLaunched.SetResult();
            if (!releaseFirst.Wait(TestTimeout))
            {
                throw new TimeoutException("Timed out waiting to release the first launch.");
            }

            return path;
        }));
        var second = Task.Run(async () =>
        {
            await firstLaunched.Task.WaitAsync(TestTimeout);
            secondStarting.SetResult();
            return Launch(cli);
        });

        try
        {
            await secondStarting.Task.WaitAsync(TestTimeout);
            Assert.False(second.IsCompleted);
            var gate = Path.Combine(_cacheRoot, ".worker-cache.lock");
            Assert.True(File.Exists(gate));
            Assert.ThrowsAny<IOException>(() =>
            {
                using var independent = File.Open(
                    gate,
                    FileMode.Open,
                    FileAccess.ReadWrite,
                    FileShare.None
                );
            });
        }
        finally
        {
            releaseFirst.Set();
            await Task.WhenAll(first, second);
        }

        Assert.Equal(await first, await second);
        Assert.Single(Directory.GetDirectories(_cacheRoot));
    }

    [Fact]
    public async Task CancellationWhileWaitingForTheGateDoesNotLaunchAndAllowsRetry()
    {
        var cache = CreateCache();
        var worker = Launch(cache);
        var gatePath = Path.Combine(_cacheRoot, ".worker-cache.lock");

        using (File.Open(gatePath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var cancellation = new CancellationTokenSource(TimeSpan.FromMilliseconds(250)))
        {
            var waiting = Task.Run(() => cache.Start<string>(
                _ => throw new InvalidOperationException("The locked cache must not launch."),
                cancellation.Token
            ));

            var cancelled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                waiting.WaitAsync(TimeSpan.FromSeconds(5))
            );
            Assert.Equal(cancellation.Token, cancelled.CancellationToken);
        }

        Assert.Equal(worker, Launch(cache));
    }

    [Fact]
    public void CancellationBeforeReplacingACacheKeepsTheOldFilesAndCleansTheStage()
    {
        var normalCache = CreateCache();
        var worker = Launch(normalCache);
        File.WriteAllText(CachedDependency(worker), "corrupted but unchanged on cancel");
        using var cancellation = new CancellationTokenSource();
        var checkingCache = new VerifiedWorkerCache(_source, _cacheRoot, isWorkerActive: candidate =>
        {
            if (candidate == worker)
            {
                cancellation.Cancel();
            }
            return false;
        });

        Assert.ThrowsAny<OperationCanceledException>(() => checkingCache.Start<string>(
            _ => throw new InvalidOperationException("The cancelled repair must not launch."),
            cancellation.Token
        ));

        Assert.Equal("corrupted but unchanged on cancel", File.ReadAllText(CachedDependency(worker)));
        Assert.Empty(Directory.GetFileSystemEntries(_cacheRoot, ".stage-*"));
        Assert.Equal(worker, Launch(normalCache));
        Assert.Equal(OriginalDependency, File.ReadAllText(CachedDependency(worker)));
    }

    [Fact]
    public void RepairRecoversAnOwnedInterruptedStageAndKeepsUnmarkedFolders()
    {
        var cache = CreateCache();
        var worker = Launch(cache);
        File.Delete(CachedDependency(worker));
        var abandoned = Path.Combine(_cacheRoot, $".stage-{Guid.NewGuid():N}");
        Directory.CreateDirectory(abandoned);
        File.WriteAllText(Path.Combine(abandoned, WorkerName), "partial worker");
        File.WriteAllText(abandoned + ".owned", "deifinu-worker-stage-v1");
        var unrelated = Path.Combine(_cacheRoot, $".stage-{Guid.NewGuid():N}");
        Directory.CreateDirectory(unrelated);

        Assert.Equal(worker, Launch(cache));
        Assert.Equal(OriginalDependency, File.ReadAllText(CachedDependency(worker)));
        Assert.False(Directory.Exists(abandoned));
        Assert.False(File.Exists(abandoned + ".owned"));
        Assert.True(Directory.Exists(unrelated));
    }

    [Fact]
    public void RepairLeavesAnActiveWorkerDirectoryInPlace()
    {
        var active = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var cache = new VerifiedWorkerCache(_source, _cacheRoot, isWorkerActive: active.Contains);
        var worker = Launch(cache);
        active.Add(worker);
        File.WriteAllText(CachedDependency(worker), "corrupted file in use");

        Assert.Throws<WorkerCrashedException>(() => Launch(cache));
        Assert.Equal("corrupted file in use", File.ReadAllText(CachedDependency(worker)));

        active.Clear();
        Assert.Equal(worker, Launch(cache));
        Assert.Equal(OriginalDependency, File.ReadAllText(CachedDependency(worker)));
    }

    [Fact]
    public void CleanupKeepsAnOlderActiveWorkerAndRetriesAfterItExits()
    {
        var active = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var cache = new VerifiedWorkerCache(_source, _cacheRoot, isWorkerActive: active.Contains);
        var oldest = Launch(cache);
        active.Add(oldest);
        SetLastUse(oldest, 3);
        var newWorker = NextVersion(cache, "dependency v2");
        SetLastUse(newWorker, 2);
        var newer = NextVersion(cache, "dependency v3");
        SetLastUse(newer, 1);
        var newest = NextVersion(cache, "dependency v4");

        Assert.True(File.Exists(oldest));
        Assert.Equal(4, Directory.GetDirectories(_cacheRoot).Length);

        active.Clear();
        Assert.Equal(newest, Launch(cache));
        Assert.False(File.Exists(oldest));
        Assert.True(File.Exists(newWorker));
        Assert.True(File.Exists(newer));
        Assert.True(File.Exists(newest));
        Assert.Equal(3, Directory.GetDirectories(_cacheRoot).Length);
    }

    [Fact]
    public void FailedLaunchDoesNotCountAsUseOrEvictSuccessfullyUsedWorkers()
    {
        var cache = CreateCache();
        var oldest = Launch(cache);
        SetLastUse(oldest, 3);
        var newer = NextVersion(cache, "dependency v2");
        SetLastUse(newer, 2);
        var newest = NextVersion(cache, "dependency v3");
        SetLastUse(newest, 1);
        File.WriteAllText(Path.Combine(_source, DependencyPath), "failure fixture");

        string? failedWorker = null;
        var failedLaunch = new InvalidOperationException("Synthetic launch failure.");
        Assert.Same(failedLaunch, Assert.Throws<InvalidOperationException>(() =>
            cache.Start<string>(path =>
            {
                failedWorker = path;
                throw failedLaunch;
            })));

        Assert.NotNull(failedWorker);
        Assert.False(File.Exists(LastUsePath(failedWorker)));
        Assert.All(new[] { oldest, newer, newest }, path => Assert.True(File.Exists(path)));

        Assert.Equal(newest, NextVersion(cache, "dependency v3"));
        Assert.False(File.Exists(LastUsePath(failedWorker)));
        Assert.All(new[] { oldest, newer, newest }, path => Assert.True(File.Exists(path)));
    }

    public void Dispose() => _root.Delete(recursive: true);

    private VerifiedWorkerCache CreateCache(string? lockPath = null) =>
        new(_source, _cacheRoot, lockPath, isWorkerActive: _ => false);

    private static string Launch(VerifiedWorkerCache cache) => cache.Start(path => path);

    private static string CachedDependency(string worker) =>
        Path.Combine(Path.GetDirectoryName(worker)!, DependencyPath);

    private string NextVersion(VerifiedWorkerCache cache, string content)
    {
        File.WriteAllText(Path.Combine(_source, DependencyPath), content);
        return Launch(cache);
    }

    private void SetLastUse(string worker, int daysAgo) =>
        File.SetLastWriteTimeUtc(
            LastUsePath(worker),
            DateTime.UtcNow.Date.AddDays(-daysAgo)
        );

    private string LastUsePath(string worker) =>
        Path.Combine(_cacheRoot, ".used-" + Path.GetFileName(Path.GetDirectoryName(worker)!));

    private void WriteLock()
    {
        var files = new[] { WorkerName, DependencyPath }.Select(path => new
        {
            path,
            sha256 = Convert.ToHexStringLower(
                SHA256.HashData(File.ReadAllBytes(Path.Combine(_source, path)))
            ),
        });
        File.WriteAllText(_lockPath, JsonSerializer.Serialize(new { workerVersion = "0.1.0", files }));
    }
}
