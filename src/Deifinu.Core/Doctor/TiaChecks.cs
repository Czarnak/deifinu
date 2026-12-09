// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/Checks/OpennessAssembliesCheck.cs
using Deifinu.Core.Graphics;
using Deifinu.Openness;
using Microsoft.Win32;

namespace Deifinu.Core.Doctor;

/// <summary>Checks about the TIA Portal V21.1 installation.</summary>
internal sealed class TiaChecks(
    ISystemEnvironment environment,
    IRegistryReader registry,
    IFileSystem files
)
{
    public CheckOutcome Installation()
    {
        var found = Candidates()
            .FirstOrDefault(candidate =>
                files.DirectoryExists(candidate.Root)
                && (
                    candidate.Root != candidate.ApiDirectory
                    || Problems(candidate.ApiDirectory).Count == 0
                )
            );

        return found is null
            ? CheckOutcome.Fail(
                "No TIA Portal V21.1 installation was found.",
                "Install TIA Portal V21.1 on this computer to read screens from your projects."
            )
            : CheckOutcome.Pass($"Found at {found.Root}.");
    }

    public CheckOutcome OpennessAssemblies()
    {
        const string fix =
            "Install TIA Portal V21.1 with Openness and WinCC Unified, or set TiaPortalV21_1Dir to its net48 API folder.";
        var directories = Candidates()
            .Select(candidate => candidate.ApiDirectory)
            .Distinct(StringComparer.OrdinalIgnoreCase);
        string? closestDirectory = null;
        List<string>? closestProblems = null;
        foreach (var directory in directories)
        {
            var problems = Problems(directory);
            if (problems.Count == 0)
            {
                return CheckOutcome.Pass($"Found V21.1 in {directory}.");
            }
            if (closestProblems is null || problems.Count < closestProblems.Count)
            {
                closestDirectory = directory;
                closestProblems = problems;
            }
        }

        return CheckOutcome.Fail(
            $"Expected assembly version {OpennessDirectory.ApiVersion} in {closestDirectory}. {string.Join(", ", closestProblems!)}.",
            fix
        );
    }

    public CheckOutcome FaceplateTool()
    {
        var toolPath = Rdf2XmlDecoder.ResolveToolPath(
            environment.GetVariable(Rdf2XmlDecoder.ToolPathVariable)
        );
        if (!files.FileExists(toolPath))
        {
            return CheckOutcome.Warn(
                $"Not found: {toolPath}.",
                $"Install the WinCC Unified tools or set {Rdf2XmlDecoder.ToolPathVariable} to their RDF2XML.exe path."
            );
        }

        var version = Rdf2XmlDecoder.ReadVersion(toolPath);
        return CheckOutcome.Pass(
            version is null ? $"Found at {toolPath}." : $"Version {version} at {toolPath}."
        );
    }

    private List<string> Problems(string directory) =>
        OpennessDirectory.Problems(directory, files.FileExists, files.GetAssemblyName);

    private IEnumerable<OpennessCandidate> Candidates() =>
        OpennessDirectory.Candidates(environment.GetVariable, view =>
            registry.GetValue(
                RegistryHive.LocalMachine,
                view,
                OpennessDirectory.RegistrySubKey,
                "INSTALLPATH"
            ) as string
        );
}
