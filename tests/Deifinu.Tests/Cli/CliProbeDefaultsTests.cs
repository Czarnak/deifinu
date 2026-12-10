using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Tests.Core;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class CliProbeDefaultsTests : IDisposable
{
    private const string Project = @"C:\Projects\Scratch\Scratch.ap21_1";

    private readonly StringWriter _output = new();
    private readonly StringWriter _error = new();
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-probe-test-");
    private HmiDefaultsProbeParams? _probedWith;

    public CliProbeDefaultsTests()
    {
        _workers.Lister.Result = new ListPortalsResult
        {
            Portals =
            {
                new PortalInfo
                {
                    ProcessId = 42,
                    ProjectPath = Project,
                    Mode = "WithUserInterface",
                },
            },
        };
        _workers.Handlers[WorkerMethods.SessionAttach] = (request, _) =>
        {
            var attach = ProtocolJson.ReadParams<SessionAttachParams>(request);
            return new SessionAttachResult
            {
                ProcessId = attach.ProcessId,
                ProjectPath = attach.ProjectPath,
            };
        };
        _workers.Handlers[WorkerMethods.HmiProbeDefaults] = (request, context) =>
        {
            _probedWith = ProtocolJson.ReadParams<HmiDefaultsProbeParams>(request);
            File.WriteAllText(Path.Combine(_probedWith.WorkFolder, "defaults.json"), "{}");
            context.Report(0, 2, "Item HmiRectangle");
            return new HmiDefaultsProbeResult
            {
                DeviceName = "HMI_1",
                SoftwareName = "HMI_RT_1",
                ScreenName = "DeifinuDefaultsProbe_1",
                ScreenDeleted = true,
                Probed = { "HmiRectangle" },
                Failed = { "HmiScreenWindow: not allowed here" },
                Manifest = WorkFolderManifest.Describe(_probedWith.WorkFolder),
            };
        };
    }

    private string Destination => Path.Combine(_root.FullName, "probe");

    [Fact]
    public void ProbeDefaultsParses()
    {
        Assert.Equal(
            new CliCommand(
                CliCommandKind.LiveProbeDefaults,
                LiveOptions: new(
                    42,
                    @"C:\P.ap21_1",
                    "HMI_1",
                    Destination: "out",
                    AllowProjectChanges: true
                )
            ),
            CliParser.Parse([
                "live",
                "probe-defaults",
                "--pid",
                "42",
                "--project",
                @"C:\P.ap21_1",
                "--device",
                "HMI_1",
                "--allow-project-changes",
                "out",
            ])
        );
    }

    [Theory]
    [InlineData("live", "probe-defaults", "--pid", "42", "--device", "HMI_1")]
    [InlineData("live", "probe-defaults", "--pid", "42", "out")]
    [InlineData("live", "probe-defaults", "--device", "HMI_1", "out")]
    [InlineData("live", "probe-defaults", "--pid", "42", "--device", "HMI_1", "out", "more")]
    [InlineData("live", "probe-defaults", "--pid", "42", "--device", "HMI_1", "--zip", "out")]
    public void IncompleteProbeCommandLinesAreUsageErrors(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }

    [Fact]
    public async Task WithoutPermissionTheProjectIsNotTouched()
    {
        Assert.Equal(2, await Run("yes\n", "--pid", "42", "--device", "HMI_1", Destination));

        Assert.Contains("--allow-project-changes", _error.ToString());
        Assert.Null(_probedWith);
        Assert.False(Directory.Exists(Destination));
    }

    [Theory]
    [InlineData("")]
    [InlineData("no\n")]
    [InlineData("y\n")]
    public async Task AnythingButYesCancels(string answer)
    {
        Assert.Equal(1, await Run(answer, Allowed()));

        Assert.Contains($"creates a screen in '{Project}' on HMI_1", _output.ToString());
        Assert.Contains("Cancelled", _error.ToString());
        Assert.Null(_probedWith);
        Assert.False(Directory.Exists(Destination));
    }

    [Fact]
    public async Task AFolderThatIsNotEmptyIsRefusedBeforeAsking()
    {
        Directory.CreateDirectory(Destination);
        File.WriteAllText(Path.Combine(Destination, "old.json"), "{}");

        Assert.Equal(1, await Run("yes\n", Allowed()));

        Assert.Contains("must be a new or empty folder", _error.ToString());
        Assert.DoesNotContain("Type yes", _output.ToString());
        Assert.Null(_probedWith);
    }

    [Fact]
    public async Task AConfirmedProbeWritesTheDefaultsAndRemindsToDiscardTheChanges()
    {
        Assert.Equal(0, await Run("yes\n", Allowed()));

        Assert.Equal(42, _probedWith!.ProcessId);
        Assert.Equal(Project, _probedWith.ProjectPath);
        Assert.Equal("HMI_1", _probedWith.Device);
        Assert.True(_probedWith.AllowProjectChanges);
        Assert.Equal(Path.GetFullPath(Destination), _probedWith.WorkFolder);
        Assert.True(File.Exists(Path.Combine(Destination, "defaults.json")));
        var output = _output.ToString();
        Assert.Contains("1/2: Item HmiRectangle", output);
        Assert.Contains("Read 1 item type of HMI_1 (HMI_RT_1)", output);
        Assert.Contains("Scratch screen DeifinuDefaultsProbe_1 deleted.", output);
        Assert.Contains("close it without saving", output);
        Assert.Contains("Warning: HmiScreenWindow: not allowed here", _error.ToString());
    }

    [Fact]
    public async Task AScreenLeftBehindFailsTheCommand()
    {
        var probe = _workers.Handlers[WorkerMethods.HmiProbeDefaults];
        _workers.Handlers[WorkerMethods.HmiProbeDefaults] = (request, context) =>
        {
            var result = (HmiDefaultsProbeResult)probe(request, context)!;
            result.ScreenDeleted = false;
            result.Warnings.Add(
                "The scratch screen 'DeifinuDefaultsProbe_1' could not be deleted."
            );
            return result;
        };

        Assert.Equal(1, await Run("yes\n", Allowed()));

        Assert.Contains("could not be deleted", _error.ToString());
    }

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }

    private string[] Allowed() =>
        ["--pid", "42", "--device", "HMI_1", "--allow-project-changes", Destination];

    private Task<int> Run(string answer, params string[] options) =>
        new CliApp(() => new(), _workers, _output, _error, new StringReader(answer)).RunAsync([
            "live",
            "probe-defaults",
            .. options,
        ]);
}
