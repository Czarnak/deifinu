// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/Checks/OpennessAssembliesCheck.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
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
                DoctorText.Get("TiaInstallationMissing"),
                DoctorText.Get("TiaInstallationMissingFix")
            )
            : CheckOutcome.Pass(DoctorText.Format("FoundAt", found.Root));
    }

    public CheckOutcome OpennessAssemblies()
    {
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
                return CheckOutcome.Pass(DoctorText.Format("OpennessFilesAvailable", directory));
            }
            if (closestProblems is null || problems.Count < closestProblems.Count)
            {
                closestDirectory = directory;
                closestProblems = problems;
            }
        }

        return CheckOutcome.Fail(
            DoctorText.Format(
                "OpennessFilesUnexpected",
                OpennessDirectory.ApiVersion,
                closestDirectory,
                string.Join(", ", closestProblems!)
            ),
            DoctorText.Get("OpennessFilesFix")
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
                DoctorText.Format("NotFoundAt", toolPath),
                DoctorText.Format("RdfToolMissingFix", Rdf2XmlDecoder.ToolPathVariable)
            );
        }

        var version = Rdf2XmlDecoder.ReadVersion(toolPath);
        return CheckOutcome.Pass(
            version is null
                ? DoctorText.Format("FoundAt", toolPath)
                : DoctorText.Format("RdfToolVersionFound", version, toolPath)
        );
    }

    private List<string> Problems(string directory) =>
        OpennessDirectory.Problems(directory, files.FileExists, files.GetAssemblyName);

    private IEnumerable<OpennessCandidate> Candidates() =>
        OpennessDirectory.Candidates(environment.GetVariable, (view, subKey, valueName) =>
            registry.GetValue(RegistryHive.LocalMachine, view, subKey, valueName) as string
        );
}
