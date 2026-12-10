using System;
using System.IO;
using System.Linq;
using System.Threading;
using Deifinu.Contracts.Protocol;

namespace Deifinu.Worker.Dispatch;

/// <summary>What a handler gets besides its parameters: the host's cancellation and a progress channel.</summary>
public sealed class RequestContext
{
    public static readonly RequestContext None = new(CancellationToken.None, _ => { });

    private readonly Action<WorkerProgress> _report;

    public RequestContext(CancellationToken cancellation, Action<WorkerProgress> report)
    {
        Cancellation = cancellation;
        _report = report;
    }

    /// <summary>Set when the host sends a cancel notification for this request.</summary>
    public CancellationToken Cancellation { get; }

    public void Report(int done, int? total, string? message = null) =>
        _report(
            new WorkerProgress
            {
                Done = done,
                Total = total,
                Message = message,
            }
        );
}

/// <summary>A handler's own failure, reported to the host under <see cref="Code"/>.</summary>
public sealed class WorkerRequestException : Exception
{
    public WorkerRequestException(string code, string message, Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
    }

    public string Code { get; }
}

/// <summary>The folder a host hands a request for its large results.</summary>
public static class WorkFolder
{
    /// <summary>Accepts only an absolute path to an existing, empty folder: the worker never writes elsewhere.</summary>
    /// <exception cref="WorkerRequestException">The path is missing, relative, absent or not empty.</exception>
    public static string Require(string? path)
    {
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathRooted(path))
        {
            throw Invalid("\"workFolder\" must be an absolute folder path.");
        }

        var full = Path.GetFullPath(path);
        if (!Directory.Exists(full))
        {
            throw Invalid($"The work folder '{full}' does not exist.");
        }

        return Directory.EnumerateFileSystemEntries(full).Any()
            ? throw Invalid($"The work folder '{full}' is not empty.")
            : full;
    }

    private static WorkerRequestException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);
}
