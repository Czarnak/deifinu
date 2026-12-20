using System.IO.Compression;
using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Worker;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class CliAppTests : IDisposable
{
    private readonly StringWriter _output = new();
    private readonly StringWriter _error = new();
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private DoctorResult _doctor = Report(DoctorStatus.Pass);

    [Fact]
    public async Task HelpGoesToStandardOutput()
    {
        Assert.Equal(0, await Run("--help"));

        Assert.Contains("deifinu-cli doctor [--json]", _output.ToString());
        Assert.Contains("deifinu-cli worker list-portals", _output.ToString());
        Assert.Empty(_error.ToString());
    }

    [Fact]
    public async Task AUsageErrorExitsWithTwoAndExplainsItself()
    {
        Assert.Equal(2, await Run("explode"));

        Assert.Contains("deifinu-cli doctor [--json]", _error.ToString());
        Assert.Empty(_output.ToString());
        Assert.Equal(0, _workers.Starts);
    }

    [Theory]
    [InlineData(DoctorStatus.Pass, 0)]
    [InlineData(DoctorStatus.Warn, 0)]
    [InlineData(DoctorStatus.Fail, 1)]
    public async Task DoctorExitsWithOneOnlyWhenACheckFails(DoctorStatus status, int exitCode)
    {
        _doctor = Report(status);

        Assert.Equal(exitCode, await Run("doctor"));
    }

    [Fact]
    public async Task DoctorPrintsStatusDetailAndFix()
    {
        _doctor = Report(DoctorStatus.Fail);

        await Run("doctor");

        var text = _output.ToString();
        Assert.Contains("[FAIL] Demo check: Something to see.", text);
        Assert.Contains("Fix: Do the thing.", text);
    }

    [Fact]
    public async Task DoctorJsonPrintsTheHostDoctorShape()
    {
        await Run("doctor", "--json");

        Assert.Equal(
            "{\"checks\":[{\"id\":\"demo\",\"title\":\"Demo check\",\"status\":\"pass\","
                + "\"detail\":\"Something to see.\",\"fix\":null}]}",
            _output.ToString().TrimEnd()
        );
    }

    [Fact]
    public async Task VciInventoryPrintsOnlySummaryAndDiagnosticsWithoutStartingAWorker()
    {
        var workspace = Directory.CreateTempSubdirectory("deifinu-cli-vci-");
        try
        {
            var screens = workspace.CreateSubdirectory(Path.Combine("Station", "Panel", "Screens"));
            const string source = """
                #Version: 2.0
                Screens:
                  SyntheticScreen:
                    ObjectType: HmiScreen
                    UnknownProperty: SyntheticContent
                """;
            File.WriteAllText(
                Path.Combine(screens.FullName, "SyntheticScreen.screen.hmi.yml"),
                source
            );

            var paths = ApplicationPaths.Resolve(
                ApplicationMode.Development,
                Path.Combine(workspace.FullName, "local"),
                Path.Combine(workspace.FullName, "roaming")
            );
            var worker = ProcessWorkerConnectionFactory.ForApplication(
                paths,
                Path.Combine(workspace.FullName, "app")
            );
            var app = new CliApp(() => _doctor, worker, _output, _error);

            Assert.False(Directory.Exists(paths.WorkerRoot));
            Assert.Equal(0, await app.RunAsync(["vci", "inventory", workspace.FullName, "--json"]));

            using var json = JsonDocument.Parse(_output.ToString());
            var inventory = json.RootElement.GetProperty("inventory");
            Assert.Equal(1, inventory.GetProperty("devices").GetInt32());
            Assert.Equal(1, inventory.GetProperty("screens").GetInt32());
            Assert.Equal(0, inventory.GetProperty("textLibraries").GetInt32());
            Assert.Equal(0, json.RootElement.GetProperty("diagnostics").GetArrayLength());
            Assert.DoesNotContain("SyntheticScreen", _output.ToString());
            Assert.DoesNotContain("SyntheticContent", _output.ToString());
            Assert.Empty(_error.ToString());
            Assert.False(Directory.Exists(paths.WorkerRoot));
        }
        finally
        {
            workspace.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task VciInventoryReportsAnUnreadableWorkspaceWithoutStartingAWorker()
    {
        var missing = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"));

        Assert.Equal(1, await Run("vci", "inventory", missing));

        Assert.Contains("VCI workspace", _error.ToString());
        Assert.Empty(_output.ToString());
        Assert.Equal(0, _workers.Starts);
    }

    [Theory]
    [InlineData(false, false, 2)]
    [InlineData(true, false, 1)]
    [InlineData(true, true, 1)]
    public async Task VciBundleWritesTheSelectedScreensWithoutStartingAWorker(
        bool selectOne,
        bool zip,
        int screenCount
    )
    {
        var temporary = Directory.CreateTempSubdirectory("deifinu-cli-bundle-");
        try
        {
            var workspace = temporary.CreateSubdirectory("workspace");
            var screens = workspace.CreateSubdirectory(Path.Combine("Station", "Panel", "Screens"));
            foreach (var name in new[] { "Overview", "Detail" })
            {
                File.WriteAllText(
                    Path.Combine(screens.FullName, $"{name}.screen.hmi.yml"),
                    $"""
                    #Version: 2.0
                    Screens:
                      {name}:
                        ObjectType: HmiScreen
                        Width: 100
                        Height: 80
                    """
                );
            }
            var destination = Path.Combine(temporary.FullName, "bundle.deifinu");
            List<string> args = ["vci", "bundle", workspace.FullName, destination];
            if (selectOne)
            {
                args.AddRange(["--screen", "Overview"]);
            }
            if (zip)
            {
                args.Add("--zip");
            }

            Assert.Equal(0, await Run(args.ToArray()));

            using var archive = zip ? ZipFile.OpenRead(destination) : null;
            using var manifestFile = archive is not null
                ? archive.GetEntry("bundle.json")!.Open()
                : File.OpenRead(Path.Combine(destination, "bundle.json"));
            using var manifest = JsonDocument.Parse(manifestFile);
            var contents = VciBundleAssertions.AssertProductManifest(manifest.RootElement);
            var selected = contents.GetProperty("screens");
            Assert.Equal(screenCount, selected.GetArrayLength());
            Assert.Empty(_error.ToString());
            Assert.Equal(0, _workers.Starts);
        }
        finally
        {
            temporary.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task WorkerPingPrintsTheWorkerVersion()
    {
        Assert.Equal(0, await Run("worker", "ping"));

        Assert.Contains("protocol 0.2", _output.ToString());
        Assert.Contains("64-bit", _output.ToString());
    }

    [Fact]
    public async Task ListPortalsPrintsOneLinePerPortal()
    {
        _workers.Lister.Result = new ListPortalsResult
        {
            Portals =
            {
                new PortalInfo
                {
                    ProcessId = 42,
                    ProjectPath = @"C:\Demo\Demo.ap21",
                    Mode = "WithUserInterface",
                },
                new PortalInfo
                {
                    ProcessId = 43,
                    ProjectPath = null,
                    Mode = "WithoutUserInterface",
                },
            },
        };

        Assert.Equal(0, await Run("worker", "list-portals"));

        var lines = _output
            .ToString()
            .Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
        Assert.Equal(2, lines.Length);
        Assert.Equal(@"42  WithUserInterface  C:\Demo\Demo.ap21", lines[0]);
        Assert.Equal("43  WithoutUserInterface  (no project open)", lines[1]);
    }

    [Fact]
    public async Task ListPortalsSaysWhenNothingRuns()
    {
        Assert.Equal(0, await Run("worker", "list-portals"));

        Assert.Contains("No running TIA Portal was found.", _output.ToString());
    }

    [Fact]
    public async Task AWorkerErrorExitsWithOneAndShowsItsCode()
    {
        _workers.Lister.Failure = new OpennessUnavailableException("Openness is missing.");

        Assert.Equal(1, await Run("worker", "list-portals"));

        Assert.Contains("openness_unavailable", _error.ToString());
        Assert.Contains("Openness is missing.", _error.ToString());
        Assert.Empty(_output.ToString());
    }

    [Theory]
    [InlineData("add")]
    [InlineData("select")]
    public async Task FaceplateRegistryInLeasedWorkspaceCanBeListedButNotModified(string command)
    {
        var root = Directory.CreateTempSubdirectory("deifinu-cli-registry-");
        try
        {
            var workspaces = new TemporaryWorkspaceStore(Path.Combine(root.FullName, "workspaces"));
            using var lease = workspaces.Open();
            var registry = Path.Combine(lease.Payload.FullName, "registry");
            var app = new CliApp(() => _doctor, _workers, _output, _error, workspaces: workspaces);

            Assert.Equal(0, await app.RunAsync(["faceplates", "list", registry]));
            Assert.Contains("Registry registry: 0 entries.", _output.ToString());
            Assert.Empty(_error.ToString());

            string[] arguments =
                command == "add"
                    ? ["faceplates", "add", registry, Path.Combine(root.FullName, "capture")]
                    : ["faceplates", "select", registry, "Demo_V_1_0", "hash"];
            Assert.Equal(1, await app.RunAsync(arguments));
            Assert.Contains(
                "Choose an output path outside Deifinu's temporary workspace folder.",
                _error.ToString()
            );
            Assert.False(Directory.Exists(registry));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    public void Dispose() => _workers.Dispose();

    private Task<int> Run(params string[] args) =>
        new CliApp(() => _doctor, _workers, _output, _error).RunAsync(args);

    private static DoctorResult Report(DoctorStatus status) =>
        new()
        {
            Checks =
            {
                new DoctorCheck
                {
                    Id = "demo",
                    Title = "Demo check",
                    Status = status,
                    Detail = "Something to see.",
                    Fix = status == DoctorStatus.Pass ? null : "Do the thing.",
                },
            },
        };
}
