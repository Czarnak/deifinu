using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Deifinu.Worker.Openness;

/// <summary>
/// Picks the folder the Openness assemblies are loaded from. Free of Siemens types, so the tests
/// compile it in.
/// </summary>
internal static class OpennessDirectory
{
    // The same files as the openness-assemblies doctor check, so both settle on the same folder.
    private static readonly string[] RequiredAssemblies =
    {
        "Siemens.Engineering.Base.dll",
        "Siemens.Engineering.WinCCUnified.dll",
    };

    /// <exception cref="FileNotFoundException">No candidate holds the required assemblies.</exception>
    public static string Select(IEnumerable<string> candidates, Func<string, bool> fileExists)
    {
        var checkedDirectories = candidates.ToList();
        return checkedDirectories.FirstOrDefault(directory =>
                RequiredAssemblies.All(name => fileExists(Path.Combine(directory, name)))
            )
            ?? throw new FileNotFoundException(
                "TIA Portal V21 Openness assemblies were not found. Checked: "
                    + string.Join("; ", checkedDirectories)
                    + ". Set TiaPortalV21Dir to the folder that contains the Siemens.Engineering.*.dll files."
            );
    }
}
