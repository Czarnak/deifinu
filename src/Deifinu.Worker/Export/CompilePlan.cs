using System;
using System.Collections.Generic;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;

namespace Deifinu.Worker.Export;

/// <summary>
/// The Siemens-free rules of <c>hmi.compile</c>: the permission check, when to refuse or do the optional save, and
/// the message list.
/// </summary>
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

    /// <summary>
    /// With save chosen, a project that already has unsaved changes is refused before anything runs: saving would
    /// store someone's unfinished edits along with the compile (Q65, Q65a).
    /// </summary>
    /// <exception cref="WorkerRequestException">Save chosen and the project is modified.</exception>
    public static void RequireSaveAllowed(HmiCompileParams parameters, bool isModified)
    {
        if (parameters.Save && isModified)
        {
            throw new WorkerRequestException(
                ErrorCodes.ProjectModified,
                "The project has unsaved changes, so Deifinu will not compile and save it. "
                    + "Save or discard your changes in TIA Portal first, or compile without saving."
            );
        }
    }

    /// <summary>
    /// Whether to save after a compile that ended in <paramref name="state"/>, and if save was chosen but is not
    /// done, why. Only a compile without errors is saved (Q65b).
    /// </summary>
    public static (bool Save, string? NotSavedReason) SaveDecision(
        HmiCompileParams parameters,
        string state
    ) =>
        !parameters.Save ? (false, null)
        : state is "Success" or "Information" or "Warning" ? (true, null)
        : state == "Error" ? (false, "The compile reported errors, so the project was not saved.")
        : (false, $"The compile ended in state '{state}', so the project was not saved.");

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
