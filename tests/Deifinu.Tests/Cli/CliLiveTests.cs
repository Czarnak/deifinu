using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class CliLiveTests : IDisposable
{
    private const string Project = @"C:\Projects\Plant\Plant.ap21_1";

    private readonly StringWriter _output = new();
    private readonly StringWriter _error = new();
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private SessionAttachParams? _attachedWith;

    public CliLiveTests()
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
                new PortalInfo { ProcessId = 43, Mode = "WithUserInterface" },
            },
        };
        _workers.Handlers[WorkerMethods.SessionAttach] = (request, _) =>
        {
            _attachedWith = ProtocolJson.ReadParams<SessionAttachParams>(request);
            return new SessionAttachResult
            {
                WorkerAttachmentId = Guid.NewGuid(),
                ProcessId = _attachedWith.ProcessId,
                ProjectPath = _attachedWith.ProjectPath,
                IsModified = true,
                Warnings = { LiveSessionRules.UnsavedChangesWarning },
                Devices =
                {
                    new LiveHmiDevice
                    {
                        DeviceName = "PC-System_1",
                        SoftwareName = "HMI_RT_4",
                        TypeIdentifier = "System:Device.PC",
                        ScreenCount = 120,
                    },
                    new LiveHmiDevice
                    {
                        DeviceName = "Panel_1",
                        SoftwareName = "HMI_RT_5",
                        ScreenCount = 34,
                    },
                },
            };
        };
    }

    [Theory]
    [InlineData(new[] { "live", "devices", "--pid", "42" }, 42, null, false)]
    [InlineData(new[] { "live", "devices", "--json", "--pid", "7" }, 7, null, true)]
    [InlineData(
        new[] { "live", "devices", "--pid", "7", "--project", @"C:\P\P.ap21_1" },
        7,
        @"C:\P\P.ap21_1",
        false
    )]
    public void LiveDevicesParses(string[] args, int pid, string? project, bool json)
    {
        Assert.Equal(
            new CliCommand(CliCommandKind.LiveDevices, json, LiveOptions: new(pid, project)),
            CliParser.Parse(args)
        );
    }

    [Theory]
    [InlineData("live", "devices")]
    [InlineData("live", "devices", "--pid")]
    [InlineData("live", "devices", "--pid", "0")]
    [InlineData("live", "devices", "--pid", "-3")]
    [InlineData("live", "devices", "--pid", "12a")]
    [InlineData("live", "devices", "--pid", "1", "--pid", "2")]
    [InlineData("live", "devices", "--pid", "1", "--project")]
    [InlineData("live", "devices", "--pid", "1", "--project", "--json")]
    [InlineData("live", "devices", "--pid", "1", "--json", "--json")]
    [InlineData("live", "devices", "--pid", "1", "--screen", "Main")]
    public void InvalidLiveCommandLinesAreUsageErrors(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }

    [Fact]
    public async Task LiveDevicesAttachesToTheOpenProjectAndListsTheDevices()
    {
        Assert.Equal(0, await Run("live", "devices", "--pid", "42"));

        Assert.Equal(42, _attachedWith!.ProcessId);
        Assert.Equal(Project, _attachedWith.ProjectPath);
        var lines = Lines(_output);
        Assert.StartsWith("Attaching to TIA Portal 42.", lines[0]);
        Assert.Equal($"Project: {Project}", lines[1]);
        Assert.Equal("WinCC Unified devices: 2", lines[2]);
        Assert.Equal("PC-System_1  HMI_RT_4  System:Device.PC  120 screens", lines[3]);
        Assert.Equal("Panel_1  HMI_RT_5  (type unknown)  34 screens", lines[4]);
        Assert.Contains("Warning: The project has unsaved changes.", _error.ToString());
    }

    [Fact]
    public async Task AnExplicitProjectIsPassedOnUnchecked()
    {
        Assert.Equal(
            0,
            await Run("live", "devices", "--pid", "42", "--project", @"C:\Other.ap21_1")
        );

        // The worker, not the CLI, compares it with the open project.
        Assert.Equal(@"C:\Other.ap21_1", _attachedWith!.ProjectPath);
    }

    [Fact]
    public async Task JsonOutputIsTheAttachResult()
    {
        Assert.Equal(0, await Run("live", "devices", "--pid", "42", "--json"));

        var text = _output.ToString();
        Assert.StartsWith("{\"processId\":42,", text);
        Assert.Contains("\"screenCount\":120", text);
        Assert.DoesNotContain("workerAttachmentId", text);
        Assert.Single(Lines(_output));
    }

    [Theory]
    [InlineData("99", "No running TIA Portal has process ID 99")]
    [InlineData("43", "TIA Portal 43 has no project open")]
    public async Task AnUnknownOrEmptyPortalIsAnErrorBeforeAttaching(string pid, string message)
    {
        Assert.Equal(1, await Run("live", "devices", "--pid", pid));

        Assert.Contains($"Error ({ErrorCodes.TargetNotFound}): {message}", _error.ToString());
        Assert.Null(_attachedWith);
    }

    [Fact]
    public async Task AWorkerSessionErrorKeepsItsCode()
    {
        _workers.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            throw new WorkerRequestException(
                ErrorCodes.OpennessAccessDenied,
                LiveSessionRules.AccessDeniedMessage
            );

        Assert.Equal(1, await Run("live", "devices", "--pid", "42"));

        Assert.Contains("Error (openness_access_denied): TIA Portal refused", _error.ToString());
    }

    public void Dispose() => _workers.Dispose();

    private Task<int> Run(params string[] args) =>
        new CliApp(() => new(), _workers, _output, _error).RunAsync(args);

    private static string[] Lines(StringWriter writer) =>
        writer.ToString().Split(Environment.NewLine, StringSplitOptions.RemoveEmptyEntries);
}
