using System.Security;
using Deifinu.Core.Doctor;
using Microsoft.Win32;

namespace Deifinu.Core.Graphics;

/// <summary>Finds the standalone WinCC Unified converter and its required Plugins directory.</summary>
internal sealed class Rdf2XmlToolResolver(
    ISystemEnvironment environment,
    IRegistryReader registry,
    IFileSystem files
)
{
    private const string RegistryRoot = @"SOFTWARE\Siemens\Automation\_InstalledSW\WinCCUnified\";
    private static readonly string[] RegistryKeys = ["EditionMain", "Global"];
    private static readonly RegistryView[] RegistryViews =
        [RegistryView.Registry64, RegistryView.Registry32];

    public static Rdf2XmlToolResolver CreateDefault() =>
        new(new SystemEnvironment(), new WindowsRegistryReader(), new SystemFileSystem());

    public Rdf2XmlTool Resolve(string? pluginsDirectory = null)
    {
        if (environment.GetVariable(Rdf2XmlDecoder.ToolPathVariable) is { } configured)
        {
            return Inspect(configured, pluginsDirectory, isOverride: true);
        }

        Rdf2XmlTool? missingPlugins = null;
        if (environment.IsWindows)
        {
            foreach (var key in RegistryKeys)
            {
                foreach (var view in RegistryViews)
                {
                    if (ReadRegisteredRoot(key, view) is not { } root)
                    {
                        continue;
                    }
                    var tool = Inspect(
                        Path.Combine(root, "bin", "RdfXmlTool", "Tools", "RDF2XML.exe"),
                        pluginsDirectory
                    );
                    if (tool.Status == Rdf2XmlToolStatus.Available)
                    {
                        return tool;
                    }
                    if (tool.Status == Rdf2XmlToolStatus.PluginsMissing)
                    {
                        missingPlugins ??= tool;
                    }
                }
            }
        }

        var fallback = Inspect(Rdf2XmlDecoder.DefaultToolPath, pluginsDirectory);
        return fallback.Status == Rdf2XmlToolStatus.ExecutableMissing && missingPlugins is not null
            ? missingPlugins
            : fallback;
    }

    private string? ReadRegisteredRoot(string key, RegistryView view)
    {
        try
        {
            return registry.GetValue(RegistryHive.LocalMachine, view, RegistryRoot + key, "Path")
                is string path && Path.IsPathFullyQualified(path)
                ? path
                : null;
        }
        catch (Exception exception)
            when (exception is IOException or UnauthorizedAccessException or SecurityException)
        {
            return null;
        }
    }

    private Rdf2XmlTool Inspect(string toolPath, string? pluginsDirectory, bool isOverride = false)
    {
        Rdf2XmlToolPaths paths;
        try
        {
            paths = GetPaths(toolPath, pluginsDirectory);
        }
        catch (Exception exception)
            when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return new(null, Rdf2XmlToolStatus.InvalidPath, isOverride);
        }

        var status = !files.FileExists(paths.Executable)
            ? Rdf2XmlToolStatus.ExecutableMissing
            : !files.DirectoryExists(paths.Plugins)
                ? Rdf2XmlToolStatus.PluginsMissing
                : Rdf2XmlToolStatus.Available;
        return new(paths, status, isOverride);
    }

    public static Rdf2XmlToolPaths GetPaths(string toolPath, string? pluginsDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(toolPath);
        var executable = Path.GetFullPath(toolPath);
        var tools = Path.GetDirectoryName(executable)
            ?? throw new ArgumentException("Expected a path to the RDF2XML executable.", nameof(toolPath));
        var plugins = Path.GetFullPath(pluginsDirectory ?? Path.Combine(tools, "..", "Plugins"));
        return new(executable, plugins);
    }
}

internal sealed record Rdf2XmlTool(Rdf2XmlToolPaths? Paths, Rdf2XmlToolStatus Status, bool IsOverride);

internal sealed record Rdf2XmlToolPaths(string Executable, string Plugins);

internal enum Rdf2XmlToolStatus
{
    Available,
    ExecutableMissing,
    PluginsMissing,
    InvalidPath,
}
