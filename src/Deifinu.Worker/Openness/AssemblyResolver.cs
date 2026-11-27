// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer.OpennessWorker/Openness/Infrastructure/AssemblyResolver.cs
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using Microsoft.Win32;

namespace Deifinu.Worker.Openness;

/// <summary>Loads Siemens.Engineering.* assemblies from the local TIA Portal V21 installation.</summary>
internal static class AssemblyResolver
{
    private const string RegistrySubKey =
        @"SOFTWARE\Siemens\Automation\InstalledApps\Totally Integrated Automation Portal V21";
    private const string StandardOpennessPath =
        @"C:\Program Files\Siemens\Automation\Portal V21\PublicAPI\V21\net48";
    private const string PublicApiSuffix = @"PublicAPI\V21\net48";
    private const string RequiredAssembly = "Siemens.Engineering.Base.dll";

    public static void Register() => AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve;

    private static Assembly? OnAssemblyResolve(object? sender, ResolveEventArgs args)
    {
        var requested = new AssemblyName(args.Name);
        if (requested.Name?.StartsWith("Siemens.Engineering.", StringComparison.Ordinal) != true)
        {
            return null;
        }

        var path = Path.Combine(FindOpennessDirectory(), requested.Name + ".dll");
        if (!File.Exists(path))
        {
            return null;
        }

        var loaded = Assembly.LoadFrom(path);
        return string.Equals(
            requested.FullName,
            loaded.GetName().FullName,
            StringComparison.Ordinal
        )
            ? loaded
            : throw new FileNotFoundException(
                "The TIA Portal Openness version does not match the requested assembly.",
                path
            );
    }

    private static string FindOpennessDirectory()
    {
        var candidates = CandidateDirectories().ToList();
        return candidates.FirstOrDefault(path => File.Exists(Path.Combine(path, RequiredAssembly)))
            ?? throw new FileNotFoundException(
                "TIA Portal V21 Openness assemblies were not found. Checked: "
                    + string.Join("; ", candidates)
                    + ". Set TiaPortalV21Dir to the folder that contains the Siemens.Engineering.*.dll files."
            );
    }

    private static IEnumerable<string> CandidateDirectories()
    {
        var explicitDirectory = Environment.GetEnvironmentVariable("TiaPortalV21Dir");
        if (!string.IsNullOrWhiteSpace(explicitDirectory))
        {
            yield return explicitDirectory!.Trim().Trim('"');
        }

        var roots = new List<string?> { Environment.GetEnvironmentVariable("TiaPortalLocation") };
        foreach (var view in new[] { RegistryView.Registry64, RegistryView.Registry32 })
        {
            using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view);
            using var key = machine.OpenSubKey(RegistrySubKey);
            roots.Add(key?.GetValue("INSTALLPATH") as string);
        }

        foreach (var root in roots)
        {
            if (!string.IsNullOrWhiteSpace(root))
            {
                yield return Path.Combine(root!.Trim().Trim('"'), PublicApiSuffix);
            }
        }

        yield return StandardOpennessPath;
    }
}
