using System;
using System.Reflection;
using System.Runtime.InteropServices;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;

namespace Deifinu.Worker.Dispatch;

public static class PingResultFactory
{
    public static PingResult Create(Assembly workerAssembly)
    {
        var version =
            workerAssembly
                .GetCustomAttribute<AssemblyInformationalVersionAttribute>()
                ?.InformationalVersion
            ?? workerAssembly.GetName().Version?.ToString()
            ?? "unknown";

        return new PingResult
        {
            ProtocolVersion = ProtocolInfo.Version,
            // The SDK appends "+<commit>" to the informational version.
            WorkerVersion = version.Split('+')[0],
            Framework = RuntimeInformation.FrameworkDescription,
            Is64Bit = Environment.Is64BitProcess,
        };
    }
}
