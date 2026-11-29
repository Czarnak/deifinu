using System;
using System.IO;
using System.Runtime.CompilerServices;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Siemens.Engineering;

namespace Deifinu.Worker.Openness;

internal sealed class OpennessPortalLister : IPortalLister
{
    public ListPortalsResult ListPortals()
    {
        try
        {
            return ReadRunningPortals();
        }
        catch (Exception exception)
            when (exception
                    is FileNotFoundException
                        or FileLoadException
                        or BadImageFormatException
                        or TypeLoadException
            )
        {
            throw new OpennessUnavailableException(
                "TIA Portal V21.1 Openness could not be loaded: " + exception.Message,
                exception
            );
        }
    }

    // Not inlined: Siemens assemblies are loaded only when this method runs, never for "ping".
    [MethodImpl(MethodImplOptions.NoInlining)]
    private static ListPortalsResult ReadRunningPortals()
    {
        var result = new ListPortalsResult();

        // The TiaPortalProcess handles are deliberately not disposed (disposing one can close
        // TIA Portal) and nothing attaches to them.
        foreach (var process in TiaPortal.GetProcesses())
        {
            result.Portals.Add(
                new PortalInfo
                {
                    ProcessId = process.Id,
                    ProjectPath = process.ProjectPath?.FullName,
                    Mode = process.Mode.ToString(),
                }
            );
        }

        return result;
    }
}
