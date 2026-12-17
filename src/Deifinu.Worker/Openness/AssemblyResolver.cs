// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer.OpennessWorker/Openness/Infrastructure/AssemblyResolver.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System;
using System.IO;
using System.Linq;
using System.Reflection;
using Deifinu.Openness;
using Microsoft.Win32;

namespace Deifinu.Worker.Openness;

/// <summary>Loads Siemens.Engineering.* assemblies from one local V21.1 Openness folder.</summary>
internal static class AssemblyResolver
{
    private static readonly object DirectoryLock = new();
    private static string? _selectedDirectory;

    public static void Register() => AppDomain.CurrentDomain.AssemblyResolve += OnAssemblyResolve;

    private static Assembly? OnAssemblyResolve(object? sender, ResolveEventArgs args)
    {
        var requested = new AssemblyName(args.Name);
        if (requested.Name?.StartsWith("Siemens.Engineering.", StringComparison.Ordinal) != true)
        {
            return null;
        }

        var directory = SelectDirectory();
        var path = Path.Combine(directory, requested.Name + ".dll");
        if (!File.Exists(path))
        {
            return null;
        }

        return string.Equals(
            requested.FullName,
            AssemblyName.GetAssemblyName(path).FullName,
            StringComparison.OrdinalIgnoreCase
        )
            ? Assembly.LoadFrom(path)
            : throw new FileNotFoundException(
                "The TIA Portal Openness version does not match the requested assembly.",
                path
            );
    }

    private static string SelectDirectory()
    {
        lock (DirectoryLock)
        {
            // Once one Siemens module loads, keep its installation for every subsequent request.
            return _selectedDirectory ??= OpennessDirectory.Select(
                OpennessDirectory
                    .Candidates(Environment.GetEnvironmentVariable, ReadMachineValue)
                    .Select(candidate => candidate.ApiDirectory),
                File.Exists,
                AssemblyName.GetAssemblyName
            );
        }
    }

    private static string? ReadMachineValue(RegistryView view, string subKey, string valueName)
    {
        using var machine = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, view);
        using var key = machine.OpenSubKey(subKey);
        return key?.GetValue(valueName) as string;
    }
}
