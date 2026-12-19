using System.Text;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class WorkerClientDisconnectTests
{
    [Fact]
    public async Task DisconnectWaitsForAcknowledgedAttachmentAndStopsWorkerWithoutForce()
    {
        using var factory = new ScriptedWorkerFactory();
        var attachmentId = Guid.NewGuid();
        RegisterAttachment(factory, attachmentId);
        factory.Handlers[WorkerMethods.SessionDetach] = (request, _) =>
        {
            var detach = ProtocolJson.ReadParams<SessionDetachParams>(request);
            Assert.Equal(attachmentId, detach.WorkerAttachmentId);
            return Ack(attachmentId);
        };
        using var client = new WorkerClient(factory);

        await client.CallAsync<SessionAttachResult>(WorkerMethods.SessionAttach);
        Assert.True(client.IsAttachedTo(attachmentId));
        Assert.False(await client.TryStopIdleAsync());

        Assert.Equal(
            WorkerDisconnectStatus.Disconnected,
            await client.DisconnectAsync(attachmentId)
        );
        Assert.False(client.IsAttachedTo(attachmentId));
        Assert.True(factory.Current.HasExited);
        Assert.Equal(1, factory.Starts);
        Assert.Equal(0, factory.ForcedStops);

        await client.CallAsync<SessionAttachResult>(WorkerMethods.SessionAttach);
        Assert.True(client.IsAttachedTo(attachmentId));
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task MissingOrReplacedWorkerDoesNotReceiveADetach()
    {
        using var factory = new ScriptedWorkerFactory();
        var attachmentId = Guid.NewGuid();
        RegisterAttachment(factory, attachmentId);
        var detachCalls = 0;
        factory.Handlers[WorkerMethods.SessionDetach] = (_, _) =>
        {
            detachCalls++;
            return Ack(attachmentId);
        };
        using var client = new WorkerClient(factory);

        Assert.Equal(WorkerDisconnectStatus.Lost, await client.DisconnectAsync(attachmentId));
        Assert.True(await client.TryStopIdleAsync());
        Assert.Equal(0, factory.Starts);

        await client.CallAsync<SessionAttachResult>(WorkerMethods.SessionAttach);
        factory.Current.Input.Dispose();
        await factory.Current.Exited.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(client.IsAttachedTo(attachmentId));
        Assert.Equal(WorkerDisconnectStatus.Lost, await client.DisconnectAsync(attachmentId));
        Assert.Equal(1, factory.Starts);

        await client.PingAsync();
        Assert.Equal(WorkerDisconnectStatus.Lost, await client.DisconnectAsync(attachmentId));
        Assert.Equal(2, factory.Starts);
        Assert.Equal(0, detachCalls);
        Assert.Equal(0, factory.ForcedStops);
    }

    [Fact]
    public async Task AttachedCompileWithABrokenWriteDoesNotRunOnAReplacementWorker()
    {
        using var factory = new ScriptedWorkerFactory();
        var attachmentId = Guid.NewGuid();
        RegisterAttachment(factory, attachmentId);
        var compiles = 0;
        factory.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
        {
            compiles++;
            return new HmiCompileResult();
        };
        using var client = new WorkerClient(factory);
        await client.CallAsync<SessionAttachResult>(WorkerMethods.SessionAttach);
        factory.Current.InputOverride = new BrokenWriteInput(factory.Current.Input);

        var lost = await Assert.ThrowsAsync<WorkerRemoteException>(() =>
            client.CallAttachedAsync<HmiCompileResult>(attachmentId, WorkerMethods.HmiCompile)
        );

        Assert.Equal(ErrorCodes.SessionLost, lost.Code);
        Assert.False(client.IsAttachedTo(attachmentId));
        Assert.Equal(0, compiles);
        Assert.Equal(1, factory.Starts);
        Assert.Equal(0, factory.ForcedStops);

        await client.CallAsync<HmiCompileResult>(WorkerMethods.HmiCompile);
        Assert.Equal(1, compiles);
        Assert.Equal(2, factory.Starts);
    }

    [Fact]
    public async Task IdleStopChecksWorkerStateBeforeClosingItsInput()
    {
        using var factory = new ScriptedWorkerFactory();
        var idle = false;
        factory.Handlers[WorkerMethods.SessionDetach] = (request, _) =>
        {
            Assert.Equal(
                Guid.Empty,
                ProtocolJson.ReadParams<SessionDetachParams>(request).WorkerAttachmentId
            );
            return idle
                ? Ack(Guid.Empty)
                : throw new WorkerRequestException(
                    ErrorCodes.SessionLost,
                    "Unexpected active session."
                );
        };
        using var client = new WorkerClient(factory);
        await client.PingAsync();

        Assert.False(await client.TryStopIdleAsync());
        Assert.False(factory.Current.HasExited);
        idle = true;

        Assert.True(await client.TryStopIdleAsync());
        Assert.True(factory.Current.HasExited);
        Assert.Equal(1, factory.Starts);
        Assert.Equal(0, factory.ForcedStops);
    }

    [Fact]
    public async Task ABlockedWorkerCannotBeDetachedOrStopped()
    {
        using var factory = new ScriptedWorkerFactory();
        var attachmentId = Guid.NewGuid();
        RegisterAttachment(factory, attachmentId);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var finish = new ManualResetEventSlim();
        factory.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
        {
            started.SetResult();
            Assert.True(finish.Wait(TimeSpan.FromSeconds(10)));
            return new HmiCompileResult();
        };
        using var client = new WorkerClient(factory);
        await client.CallAsync<SessionAttachResult>(WorkerMethods.SessionAttach);
        var pending = client.CallAsync<HmiCompileResult>(WorkerMethods.HmiCompile);
        try
        {
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.Equal(WorkerDisconnectStatus.Busy, await client.DisconnectAsync(attachmentId));
            Assert.False(await client.TryStopIdleAsync());
            Assert.False(factory.Current.HasExited);
            Assert.Equal(0, factory.ForcedStops);
        }
        finally
        {
            finish.Set();
            await pending;
        }
    }

    [Fact]
    public async Task UnconfirmedDetachDoesNotKillOrReplaceTheWorker()
    {
        using var factory = new ScriptedWorkerFactory();
        var attachmentId = Guid.NewGuid();
        RegisterAttachment(factory, attachmentId);
        using var finish = new ManualResetEventSlim();
        factory.Handlers[WorkerMethods.SessionDetach] = (_, _) =>
        {
            Assert.True(finish.Wait(TimeSpan.FromSeconds(10)));
            return Ack(attachmentId);
        };
        using var client = new WorkerClient(
            factory,
            new WorkerClientOptions
            {
                RequestTimeout = TimeSpan.FromSeconds(3),
                CancelGrace = TimeSpan.FromMilliseconds(100),
            }
        );
        await client.CallAsync<SessionAttachResult>(WorkerMethods.SessionAttach);

        try
        {
            Assert.Equal(WorkerDisconnectStatus.Failed, await client.DisconnectAsync(attachmentId));
            Assert.False(await client.TryStopIdleAsync());
            Assert.False(factory.Current.HasExited);
            await Assert.ThrowsAsync<WorkerRemoteException>(() => client.PingAsync());
            Assert.Equal(1, factory.Starts);
            Assert.Equal(0, factory.ForcedStops);
        }
        finally
        {
            finish.Set();
            await factory.Current.Exited.WaitAsync(TimeSpan.FromSeconds(5));
        }
    }

    private static void RegisterAttachment(ScriptedWorkerFactory factory, Guid attachId) =>
        factory.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            new SessionAttachResult { WorkerAttachmentId = attachId };

    private static SessionDetachResult Ack(Guid attachmentId) =>
        new() { Confirmed = true, WorkerAttachmentId = attachmentId };

    private sealed class BrokenWriteInput(TextWriter original) : TextWriter
    {
        public override Encoding Encoding => original.Encoding;

        public override Task WriteLineAsync(string? value) =>
            Task.FromException(new IOException("The existing worker pipe broke."));

        public override ValueTask DisposeAsync() => original.DisposeAsync();
    }
}
