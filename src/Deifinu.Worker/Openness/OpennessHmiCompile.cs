using System;
using System.Diagnostics;
using System.Linq;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Siemens.Engineering;
using Siemens.Engineering.Compiler;
using Siemens.Engineering.HmiUnified;
using Siemens.Engineering.HW;

namespace Deifinu.Worker.Openness;

/// <summary>
/// Compiles one Unified device's HMI software through ICompilable, asked first of the software, then of the device
/// item that hosts it, then of the device (in V21.1 only the device offers it). Reports the first of
/// <c>steps</c> progress steps; the caller reports the rest.
/// </summary>
internal static class OpennessHmiCompile
{
    public static void Run(
        Device device,
        DeviceItem host,
        HmiSoftware software,
        HmiCompileResult result,
        RequestContext context,
        int steps
    )
    {
        var (compiler, origin) = Compiler(device, host, software);
        result.CompiledWith = origin;
        context.Report(0, steps, $"Compiling {software.Name} (TIA Portal may be busy for a while)");
        var watch = Stopwatch.StartNew();
        var compiled = compiler.Compile();
        watch.Stop();
        result.DurationMs = watch.ElapsedMilliseconds;
        result.State = compiled.State.ToString();
        result.ErrorCount = compiled.ErrorCount;
        result.WarningCount = compiled.WarningCount;
        var (messages, truncated) = CompilePlan.Flatten(
            compiled.Messages,
            message => message.Messages,
            (message, depth) =>
                new HmiCompileMessage
                {
                    Depth = depth,
                    Path = message.Path,
                    Description = message.Description,
                    State = message.State.ToString(),
                }
        );
        result.Messages.AddRange(messages);
        result.MessagesTruncated = truncated;
    }

    private static (ICompilable Compiler, string Origin) Compiler(
        Device device,
        DeviceItem host,
        HmiSoftware software
    ) =>
        Service(() => software.GetService<ICompilable>()) is { } fromSoftware
            ? (fromSoftware, "software")
        : Service(() => host.GetService<ICompilable>()) is { } fromHost ? (fromHost, "deviceItem")
        : Service(() => device.GetService<ICompilable>()) is { } fromDevice ? (fromDevice, "device")
        : throw new WorkerRequestException(
            ErrorCodes.TargetNotFound,
            $"TIA Portal offers no compile service for '{software.Name}', its device item or device '{device.Name}'."
        );

    private static ICompilable? Service(Func<ICompilable?> get)
    {
        try
        {
            return get();
        }
        catch (EngineeringException exception)
            when (exception is not EngineeringObjectDisposedException)
        {
            return null;
        }
    }
}
