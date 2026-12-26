using Deifinu.App.Updates;
using Velopack;
using Xunit;

namespace Deifinu.Tests.App;

public sealed partial class DesktopUpdateServiceTests
{
    [Fact]
    public async Task PackageTimeoutFallsBackOnlyOnceAndLeavesFullDownloadRetryable()
    {
        var requests = new List<VelopackAssetType>();
        var fixture = CreateDeltaFixture(requests);
        var feed = fixture.Feed with
        {
            OpenPackageAsync = (asset, _) =>
            {
                requests.Add(asset.Type);
                throw new TimeoutException();
            },
        };
        using var controller = DownloadController(feed, useDelta: true);
        await controller.CheckNowAsync();
        await controller.DownloadAsync();
        Assert.Equal(new[] { VelopackAssetType.Delta, VelopackAssetType.Full }, requests);
        AssertRetry(controller.State);
        AssertNoPartialPackages();
    }

    [Theory]
    [InlineData(true, 0)]
    [InlineData(true, 1)]
    [InlineData(true, 2)]
    [InlineData(false, 0)]
    [InlineData(false, 1)]
    [InlineData(false, 2)]
    public async Task IdleDeadlineIncludesFirstReadMidstreamAndEof(bool useDelta, int halves)
    {
        var requests = new List<VelopackAssetType>();
        var fixture = CreateDeltaFixture(requests);
        var clock = new ReadClock();
        var stalled = new DelayedStream(useDelta ? fixture.Delta : fixture.Full, halves);
        var feed = fixture.Feed with
        {
            OpenPackageAsync = (asset, token) =>
            {
                if (requests.Count != 0)
                    return fixture.Feed.OpenPackageAsync(asset, token);
                requests.Add(asset.Type);
                return Task.FromResult<Stream>(stalled);
            },
        };
        using var controller = DownloadController(feed, useDelta, clock);
        await controller.CheckNowAsync();
        var download = controller.DownloadAsync();
        await stalled.Waiting.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var deadline = DesktopUpdateService.PackageIdleTimeout;
        clock.Advance(deadline - TimeSpan.FromTicks(1));
        Assert.False(download.IsCompleted);
        clock.Advance(TimeSpan.FromTicks(1));
        await download.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(stalled.CanRead);
        AssertNoPartialPackages();
        if (useDelta)
            Assert.Equal(new[] { VelopackAssetType.Delta, VelopackAssetType.Full }, requests);
        else
        {
            Assert.Equal(new[] { VelopackAssetType.Full }, requests);
            AssertRetry(controller.State);
            Assert.Single(_cache.GetFiles("*.nupkg", SearchOption.AllDirectories)); // Installed base only.
            await controller.DownloadAsync();
        }
        Assert.True(controller.State.CanRestart);
    }

    [Fact]
    public async Task ProgressResetsDeadlineEvenBeyondTheTotalIdleInterval()
    {
        var fixture = CreateDeltaFixture([]);
        var clock = new ReadClock();
        var source = new ProgressStream(fixture.Full, clock);
        using var controller = DownloadController(
            fixture.Feed with { OpenPackageAsync = (_, _) => Task.FromResult<Stream>(source) },
            useDelta: false, clock
        );
        await controller.CheckNowAsync();
        await controller.DownloadAsync();
        Assert.True(clock.Elapsed > DesktopUpdateService.PackageIdleTimeout);
        Assert.False(source.CanRead);
        Assert.True(controller.State.CanRestart);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task CancelOrChangeSourceWhileDeltaReadIgnoresCancellation(bool cancel)
    {
        var requests = new List<VelopackAssetType>();
        var fixture = CreateDeltaFixture(requests);
        var stalled = new DelayedStream(fixture.Delta, halves: 1);
        var feed = fixture.Feed with
        {
            OpenPackageAsync = (asset, _) =>
            {
                requests.Add(asset.Type);
                return Task.FromResult<Stream>(stalled);
            },
        };
        using var controller = DownloadController(feed, useDelta: true);
        await controller.CheckNowAsync();
        var download = controller.DownloadAsync();
        await stalled.Waiting.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(controller.State.CanRestart);
        await controller.RestartAsync();
        var replacement = _preferences with { Source = UpdateSourceKind.LocalFolder, LocalFolder = _cache.FullName };
        if (cancel)
            controller.Dispose();
        else
            await controller.SetPreferencesAsync(replacement);
        await download.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(stalled.CanRead);
        AssertNoPartialPackages();
        Assert.Equal(new[] { VelopackAssetType.Delta }, requests);
        stalled.Release.SetException(new IOException("Old stream failed after disposal."));
        Assert.False(controller.State.CanRestart);
        Assert.Equal(UpdateSettingsOperation.Idle, controller.State.Operation);
        Assert.Equal(UpdateSettingsFailure.None, controller.State.Failure);
        if (!cancel)
        {
            Assert.Equal(replacement, controller.State.Preferences);
            Assert.True(controller.State.CanDownload);
        }
    }

    private UpdateSettingsController DownloadController(
        UpdateFeedDocument feed, bool useDelta, TimeProvider? clock = null
    )
    {
        var service = Service(
            new TestSource(_ => feed),
            patchDelta: useDelta ? (_, _, _, _) => throw new Xunit.Sdk.XunitException("Unexpected patch") : null,
            clock: clock
        );
        return new(
            () => _preferences, value => _preferences = value,
            service.CheckAsync, service.DownloadAsync,
            (_, _) => throw new Xunit.Sdk.XunitException("Unexpected restart")
        );
    }

    private static void AssertRetry(UpdateSettingsSnapshot state)
    {
        Assert.Equal(UpdateSettingsFailure.Download, state.Failure);
        Assert.Equal(UpdateSettingsOperation.Idle, state.Operation);
        Assert.True(state.CanDownload);
        Assert.False(state.CanRestart);
    }

    private void AssertNoPartialPackages()
    {
        Assert.Empty(_cache.GetFiles("*.download", SearchOption.AllDirectories));
        Assert.Empty(_cache.GetDirectories("*.patch", SearchOption.AllDirectories));
    }

    private sealed class DelayedStream(byte[] bytes, int halves) : MemoryStream(bytes)
    {
        internal TaskCompletionSource Waiting { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource<int> Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            var untilStall = (int)(Length * halves / 2 - Position);
            if (untilStall > 0)
                return base.ReadAsync(buffer[..Math.Min(buffer.Length, untilStall)], cancellationToken);
            Waiting.TrySetResult();
            return new(Release.Task); // Deliberately ignores cancellation.
        }
    }

    private sealed class ProgressStream(byte[] bytes, ReadClock clock) : MemoryStream(bytes)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            clock.Advance(DesktopUpdateService.PackageIdleTimeout / 2);
            return base.ReadAsync(buffer[..Math.Min(buffer.Length, (int)Length / 4)], cancellationToken);
        }
    }

    // One active package read at a time. Advance only during a read or after Waiting was signalled.
    private sealed class ReadClock : TimeProvider
    {
        private ReadTimer? _timer;
        internal TimeSpan Elapsed { get; private set; }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            _timer = new(this, callback, state);
            _timer.Change(dueTime, period);
            return _timer;
        }

        internal void Advance(TimeSpan by)
        {
            Elapsed += by;
            _timer?.Tick();
        }

        private sealed class ReadTimer(ReadClock clock, TimerCallback callback, object? state) : ITimer
        {
            private TimeSpan? _due;
            public bool Change(TimeSpan dueTime, TimeSpan period)
            {
                _due = dueTime == Timeout.InfiniteTimeSpan ? null : clock.Elapsed + dueTime;
                return true;
            }

            public void Tick()
            {
                if (clock.Elapsed >= _due)
                    callback(state);
            }

            public void Dispose() => _due = null;
            public ValueTask DisposeAsync() { Dispose(); return default; }
        }
    }
}
