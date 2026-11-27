// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/Checks/OpennessAssembliesCheck.cs
namespace Deifinu.Core.Doctor;

/// <summary>Checks about the TIA Portal V21 installation.</summary>
internal sealed class TiaChecks(
    ISystemEnvironment environment,
    IRegistryReader registry,
    IFileSystem files
)
{
    private const string FaceplateToolPath =
        @"C:\Program Files\Siemens\Automation\WinCCUnified\bin\RdfXmlTool\Tools\RDF2XML.exe";

    private static readonly string[] RequiredAssemblies =
    [
        "Siemens.Engineering.Base.dll",
        "Siemens.Engineering.WinCCUnified.dll",
    ];

    public CheckOutcome Installation()
    {
        var found = TiaInstallationLocator
            .Candidates(environment, registry)
            .FirstOrDefault(candidate => files.DirectoryExists(candidate.Root));

        return found is null
            ? CheckOutcome.Fail(
                "No TIA Portal V21 installation was found.",
                "Install TIA Portal V21 on this computer to read screens from your projects."
            )
            : CheckOutcome.Pass($"Found at {found.Root}.");
    }

    public CheckOutcome OpennessAssemblies()
    {
        const string fix =
            "Run the TIA Portal V21 setup again and make sure that Openness and WinCC Unified are installed.";
        var directories = TiaInstallationLocator
            .Candidates(environment, registry)
            .Select(candidate => candidate.ApiDirectory)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        var complete = directories.FirstOrDefault(directory => Missing(directory).Count == 0);
        if (complete is not null)
        {
            return CheckOutcome.Pass($"Found in {complete}.");
        }

        // Report the directory that comes closest to being complete.
        var closest = directories.MinBy(directory => Missing(directory).Count)!;
        return CheckOutcome.Fail(
            $"Missing in {closest}: {string.Join(", ", Missing(closest))}.",
            fix
        );
    }

    public CheckOutcome FaceplateTool() =>
        files.FileExists(FaceplateToolPath)
            ? CheckOutcome.Pass($"Found at {FaceplateToolPath}.")
            : CheckOutcome.Warn(
                $"Not found: {FaceplateToolPath}.",
                "Install the WinCC Unified tools on this computer, which Deifinu will need to read faceplate contents."
            );

    private List<string> Missing(string directory) =>
        RequiredAssemblies.Where(name => !files.FileExists(Path.Combine(directory, name))).ToList();
}
