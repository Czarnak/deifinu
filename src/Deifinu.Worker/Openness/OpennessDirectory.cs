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
    public const string RegistrySubKey =
        @"SOFTWARE\Siemens\Automation\InstalledApps\Totally Integrated Automation Portal V21.1";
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
        Func<RegistryView, string?> readInstallPath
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
            if (Clean(readInstallPath(view)) is { } registryRoot)
            {
                yield return FromRoot(registryRoot);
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
