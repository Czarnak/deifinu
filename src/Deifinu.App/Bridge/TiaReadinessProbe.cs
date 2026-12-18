using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

internal static class TiaReadinessProbe
{
    // Both calls and the worker's cancellation grace fit within the desktop request deadline.
    private static readonly WorkerClientOptions Options = new()
    {
        RequestTimeout = TimeSpan.FromSeconds(18),
        CancelGrace = TimeSpan.FromSeconds(1),
    };

    public static async Task<TiaReadinessResult> RunAsync(
        IWorkerConnectionFactory? factory,
        CancellationToken cancellationToken,
        WorkerClientOptions? options = null
    )
    {
        if (factory is null)
        {
            return new("unavailable");
        }

        using var worker = new WorkerClient(new SingleWorkerFactory(factory), options ?? Options);
        try
        {
            var ping = await worker.PingAsync(cancellationToken).ConfigureAwait(false);
            if (!ping.Is64Bit || ping.ProtocolVersion != ProtocolInfo.Version)
            {
                return new("incompatible");
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return new("cancelled");
        }
        catch (WorkerTimeoutException)
        {
            return new("timeout");
        }
        catch (WorkerException)
        {
            return new("unavailable");
        }

        try
        {
            var discovery = await worker.ListPortalsAsync(cancellationToken).ConfigureAwait(false);
            return Summarize(discovery.Portals);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            return new("ready", "cancelled");
        }
        catch (WorkerTimeoutException)
        {
            return new("ready", "timeout");
        }
        catch (WorkerRemoteException exception) when (exception.Code == ErrorCodes.OpennessUnavailable)
        {
            return new("ready", "unavailable");
        }
        catch (WorkerException)
        {
            return new("ready", "error");
        }
    }

    private static TiaReadinessResult Summarize(List<PortalInfo>? portals)
    {
        if (portals is null || portals.Any(portal => portal is null))
        {
            return new("ready", "error");
        }

        var eligible = portals.Count(portal =>
            portal.Mode == "WithUserInterface" && !string.IsNullOrWhiteSpace(portal.ProjectPath)
        );
        var headless = portals.Count(portal => portal.Mode == "WithoutUserInterface");
        if (eligible > 0)
        {
            return new("ready", "eligible", eligible, headless);
        }
        if (headless > 0 && headless == portals.Count)
        {
            return new("ready", "headless", HeadlessInstances: headless);
        }
        return new(
            "ready",
            portals.Count == 0 ? "noInstances" : "noOpenProject",
            HeadlessInstances: headless
        );
    }

    private sealed class SingleWorkerFactory(IWorkerConnectionFactory factory) : IWorkerConnectionFactory
    {
        private bool _started;

        public IWorkerConnection Start() => Start(CancellationToken.None);

        public IWorkerConnection Start(CancellationToken cancellationToken)
        {
            // Discovery must run in the same process whose protocol the ping verified.
            if (_started)
            {
                throw new WorkerCrashedException("The worker used for the integration check exited.");
            }
            _started = true;
            return factory.Start(cancellationToken);
        }
    }
}

internal sealed record TiaReadinessResult(
    string Worker,
    string Openness = "notChecked",
    int EligibleProjects = 0,
    int HeadlessInstances = 0
);
