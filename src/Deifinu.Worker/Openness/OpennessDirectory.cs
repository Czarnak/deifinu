using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security;
using Microsoft.Win32;

namespace Deifinu.Openness;

/// <summary>Discovery and identity checks shared by the worker and system check.</summary>
internal static class OpennessDirectory
{
    public const string ApiVersion = "21.1.0.0";

    // Not every installer writes every key: the InstalledApps key was absent on a V21.1 machine (2026-12-09).
    private const string InstalledAppsKey =
        @"SOFTWARE\Siemens\Automation\InstalledApps\Totally Integrated Automation Portal V21.1";
    private const string InstalledSoftwareKey =
        @"SOFTWARE\Siemens\Automation\_InstalledSW\TIAP21.1\Global";
    private const string PublicApiKey =
        @"SOFTWARE\Siemens\Automation\Openness\21.1\PublicAPI\" + ApiVersion + @"\net48";
    private const string ApiDirectoryVariable = "TiaPortalV21_1Dir";
    private const string DefaultRoot = @"C:\Program Files\Siemens\Automation\Portal V21.1";
    private const string PublicApiSuffix = @"PublicAPI\V21.1\net48";

    private static readonly string[] RequiredAssemblies =
    {
        "Siemens.Engineering.Base.dll",
        "Siemens.Engineering.WinCCUnified.dll",
    };

    public static IEnumerable<OpennessCandidate> Candidates(
        Func<string, string?> readVariable,
        Func<RegistryView, string, string, string?> readMachineValue
    )
    {
        foreach (var variable in new[] { ApiDirectoryVariable, "TiaPortalV21Dir" })
        {
            if (Clean(readVariable(variable)) is { } directory)
            {
                yield return new OpennessCandidate(directory, directory);
            }
        }
        if (Clean(readVariable("TiaPortalLocation")) is { } environmentRoot)
        {
            yield return FromRoot(environmentRoot);
        }
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            if (
                Clean(readMachineValue(view, InstalledAppsKey, "INSTALLPATH")) is
                { } installedAppsRoot
            )
            {
                yield return FromRoot(installedAppsRoot);
            }
            if (
                Clean(readMachineValue(view, InstalledSoftwareKey, "Path")) is
                { } installedSoftwareRoot
            )
            {
                yield return FromRoot(installedSoftwareRoot);
            }
            if (
                Clean(readMachineValue(view, PublicApiKey, "Siemens.Engineering.Base"))
                    is { } baseDll
                && Path.GetDirectoryName(baseDll) is { Length: > 0 } apiDirectory
            )
            {
                yield return new OpennessCandidate(apiDirectory, apiDirectory);
            }
        }
        yield return FromRoot(DefaultRoot);
    }

    /// <exception cref="FileNotFoundException">No single folder contains both V21.1 assemblies.</exception>
    public static string Select(
        IEnumerable<string> candidates,
        Func<string, bool> fileExists,
        Func<string, AssemblyName> readIdentity
    )
    {
        var checkedDirectories = new List<string>();
        foreach (var directory in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            var problems = Problems(directory, fileExists, readIdentity);
            if (problems.Count == 0)
            {
                return directory;
            }
            checkedDirectories.Add(directory + " (" + string.Join(", ", problems) + ")");
        }

        throw new FileNotFoundException(
            "TIA Portal V21.1 Openness assemblies were not found. Checked: "
                + string.Join(" | ", checkedDirectories)
                + $". Set {ApiDirectoryVariable} to a PublicAPI\\V21.1\\net48 folder."
        );
    }

    public static List<string> Problems(
        string directory,
        Func<string, bool> fileExists,
        Func<string, AssemblyName> readIdentity
    )
    {
        var problems = new List<string>();
        foreach (var name in RequiredAssemblies)
        {
            var path = Path.Combine(directory, name);
            if (!fileExists(path))
            {
                problems.Add($"{name} is missing");
                continue;
            }
            try
            {
                var identity = readIdentity(path);
                var expected =
                    $"{Path.GetFileNameWithoutExtension(name)}, Version={ApiVersion}, Culture=neutral, PublicKeyToken=29bfe5fdf4ba5d3b";
                if (!string.Equals(identity.FullName, expected, StringComparison.OrdinalIgnoreCase))
                {
                    problems.Add($"{name} has the assembly identity {identity.FullName}");
                }
            }
            catch (Exception exception)
                when (exception
                        is IOException
                            or BadImageFormatException
                            or UnauthorizedAccessException
                            or SecurityException
                )
            {
                problems.Add($"{name} has an unreadable assembly identity");
            }
        }
        return problems;
    }

    private static OpennessCandidate FromRoot(string root) =>
        new(root, Path.Combine(root, PublicApiSuffix));

    private static string? Clean(string? path)
    {
        var cleaned = path?.Trim().Trim('"').Trim();
        return string.IsNullOrEmpty(cleaned) ? null : cleaned;
    }
}

internal sealed class OpennessCandidate(string root, string apiDirectory)
{
    public string Root { get; } = root;
    public string ApiDirectory { get; } = apiDirectory;
}
