using System;
using System.Collections.Generic;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;

namespace Deifinu.Worker.Export;

/// <summary>The Siemens-free rules of <c>hmi.compile</c> (live-Openness W2): the permission check and the message list.</summary>
public static class CompilePlan
{
    /// <summary>Messages returned at most; a whole-device compile can report thousands.</summary>
    public const int MaximumMessages = 500;

    /// <summary>Deepest message level followed.</summary>
    public const int MaximumDepth = 8;

    /// <exception cref="WorkerRequestException">Not allowed, or no device named.</exception>
    public static void RequireAllowed(HmiCompileParams parameters)
    {
        if (!parameters.AllowProjectChanges)
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "Compiling rewrites the device's compiled output in the project folder. "
                    + "Run it only with \"allowProjectChanges\": true."
            );
        }

        if (string.IsNullOrWhiteSpace(parameters.Device))
        {
            throw new WorkerRequestException(
                ErrorCodes.InvalidRequest,
                "\"device\" must name a WinCC Unified device or its HMI software."
            );
        }
    }

    /// <summary>The message tree depth first, with each message's level, cut at the maximum count and depth.</summary>
    public static (List<HmiCompileMessage> Messages, bool Truncated) Flatten<T>(
        IEnumerable<T> roots,
        Func<T, IEnumerable<T>> children,
        Func<T, int, HmiCompileMessage> map
    )
    {
        var messages = new List<HmiCompileMessage>();
        var truncated = false;
        var pending = new Stack<IEnumerator<T>>();
        pending.Push(roots.GetEnumerator());
        while (pending.Count > 0)
        {
            var current = pending.Peek();
            if (!current.MoveNext())
            {
                pending.Pop().Dispose();
                continue;
            }

            if (messages.Count == MaximumMessages)
            {
                truncated = true;
                break;
            }

            var depth = pending.Count - 1;
            messages.Add(map(current.Current, depth));
            var nested = children(current.Current).GetEnumerator();
            if (depth < MaximumDepth)
            {
                pending.Push(nested);
            }
            else if (nested.MoveNext())
            {
                truncated = true;
                nested.Dispose();
            }
        }

        while (pending.Count > 0)
        {
            pending.Pop().Dispose();
        }

        return (messages, truncated);
    }
}
