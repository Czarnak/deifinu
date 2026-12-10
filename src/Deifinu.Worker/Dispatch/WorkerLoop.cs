using System.Collections.Concurrent;
using System.IO;
using System.Threading;
using Deifinu.Contracts.Protocol;

namespace Deifinu.Worker.Dispatch;

public static class WorkerLoop
{
    /// <summary>
    /// Answers every non-blank line until the host closes the input, one request at a time and in order.
    /// A reader thread keeps reading while a request runs, so a cancel notification reaches the running
    /// request; Openness calls themselves all stay on the calling thread.
    /// </summary>
    public static void Run(TextReader input, TextWriter output, WorkerDispatcher dispatcher)
    {
        using var requests = new BlockingCollection<Pending>();
        var running = new ConcurrentDictionary<string, CancellationTokenSource>();
        var reader = new Thread(() => Read(input, requests, running))
        {
            IsBackground = true,
            Name = "Deifinu worker input",
        };
        reader.Start();

        foreach (var pending in requests.GetConsumingEnumerable())
        {
            var context = new RequestContext(pending.Cancellation.Token, progress =>
            {
                output.WriteLine(ProtocolJson.SerializeProgressLine(pending.Id, progress));
                output.Flush();
            });
            try
            {
                output.WriteLine(dispatcher.HandleLine(pending.Line, context));
                output.Flush();
            }
            finally
            {
                if (pending.Id.Length > 0)
                {
                    running.TryRemove(pending.Id, out _);
                }
                pending.Cancellation.Dispose();
            }
        }
    }

    private static void Read(
        TextReader input,
        BlockingCollection<Pending> requests,
        ConcurrentDictionary<string, CancellationTokenSource> running
    )
    {
        try
        {
            string? line;
            while ((line = input.ReadLine()) is not null)
            {
                if (line.Trim().Length == 0)
                {
                    continue;
                }

                if (ProtocolJson.TryParseCancel(line, out var target))
                {
                    // A cancel for a request that already finished, or never came, changes nothing.
                    if (running.TryGetValue(target, out var cancellation))
                    {
                        try
                        {
                            cancellation.Cancel();
                        }
                        catch (System.ObjectDisposedException)
                        {
                            // The request finished between the lookup and the cancel.
                        }
                    }
                    continue;
                }

                var pending = new Pending(line, ProtocolJson.TryReadId(line) ?? string.Empty);
                if (pending.Id.Length > 0)
                {
                    running[pending.Id] = pending.Cancellation;
                }
                requests.Add(pending);
            }
        }
        catch (IOException)
        {
            // The host went away: finish the requests already read, then stop.
        }
        finally
        {
            requests.CompleteAdding();
        }
    }

    private sealed class Pending(string line, string id)
    {
        public string Line { get; } = line;

        public string Id { get; } = id;

        public CancellationTokenSource Cancellation { get; } = new();
    }
}
