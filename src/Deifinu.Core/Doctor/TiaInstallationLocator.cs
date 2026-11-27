// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/Checks/TiaPortalInstallationCheck.cs
using Microsoft.Win32;

namespace Deifinu.Core.Doctor;

/// <summary>A place where TIA Portal V21 may be, with the folder that holds its Openness assemblies.</summary>
internal sealed record TiaCandidate(string Root, string ApiDirectory);

/// <summary>Candidates in the order the worker's assembly resolver tries them.</summary>
internal static class TiaInstallationLocator
{
    private const string RegistrySubKey =
        @"SOFTWARE\Siemens\Automation\InstalledApps\Totally Integrated Automation Portal V21";
    private const string DefaultRoot = @"C:\Program Files\Siemens\Automation\Portal V21";
    private const string PublicApiSuffix = @"PublicAPI\V21\net48";

    public static IEnumerable<TiaCandidate> Candidates(
        ISystemEnvironment environment,
        IRegistryReader registry
    )
    {
        if (Clean(environment.GetVariable("TiaPortalV21Dir")) is { } apiDirectory)
        {
            yield return new TiaCandidate(apiDirectory, apiDirectory);
        }

        var roots = new[]
        {
            environment.GetVariable("TiaPortalLocation"),
            ReadInstallPath(registry, RegistryView.Registry64),
            ReadInstallPath(registry, RegistryView.Registry32),
            DefaultRoot,
        };
        foreach (var root in roots.Select(Clean).OfType<string>())
        {
            yield return new TiaCandidate(root, Path.Combine(root, PublicApiSuffix));
        }
    }

    private static string? ReadInstallPath(IRegistryReader registry, RegistryView view) =>
        registry.GetValue(RegistryHive.LocalMachine, view, RegistrySubKey, "INSTALLPATH") as string;

    private static string? Clean(string? path) =>
        string.IsNullOrWhiteSpace(path) ? null : path.Trim().Trim('"');
}
