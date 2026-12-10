using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Tests.Core;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class CliCompileTests : IDisposable
{
    private const string Project = @"C:\Projects\Scratch\Scratch.ap21_1";

    private readonly StringWriter _output = new();
    private readonly StringWriter _error = new();
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private HmiCompileParams? _compiledWith;
    private HmiCompileResult _result = new()
    {
        DeviceName = "HMI_1",
        SoftwareName = "HMI_RT_1",
        CompiledWith = "software",
        State = "Warning",
        WarningCount = 1,
        DurationMs = 12_345,
        Messages =
        {
            new HmiCompileMessage
            {
                Depth = 0,
                Path = "HMI_RT_1",
                State = "Warning",
            },
            new HmiCompileMessage
            {
                Depth = 1,
                Path = "Screens",
                Description = "Screen_1 has no start screen.",
                State = "Warning",
            },
        },
    };

    public CliCompileTests()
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
        _workers.Handlers[WorkerMethods.HmiCompile] = (request, _) =>
        {
            _compiledWith = ProtocolJson.ReadParams<HmiCompileParams>(request);
            return _result;
        };
    }

    [Fact]
    public void CompileParses()
    {
        Assert.Equal(
            new CliCommand(
                CliCommandKind.LiveCompile,
                LiveOptions: new(42, null, "HMI_1", AllowProjectChanges: true)
            ),
            CliParser.Parse([
                "live",
                "compile",
                "--pid",
                "42",
                "--device",
                "HMI_1",
                "--allow-project-changes",
            ])
        );
    }

    [Theory]
    [InlineData("live", "compile", "--pid", "42")]
    [InlineData("live", "compile", "--device", "HMI_1")]
    [InlineData("live", "compile", "--pid", "42", "--device", "HMI_1", "out")]
    public void IncompleteCompileCommandLinesAreUsageErrors(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }

    [Fact]
    public async Task WithoutPermissionNothingIsCompiled()
    {
        Assert.Equal(2, await Run("yes\n", "--pid", "42", "--device", "HMI_1"));

        Assert.Contains("--allow-project-changes", _error.ToString());
        Assert.Null(_compiledWith);
    }

    [Fact]
    public async Task AnythingButYesCancels()
    {
        Assert.Equal(1, await Run("no\n", Allowed()));

        Assert.Contains($"This compiles HMI_1 in '{Project}'", _output.ToString());
        Assert.Contains("Cancelled", _error.ToString());
        Assert.Null(_compiledWith);
    }

    [Fact]
    public async Task AConfirmedCompileReportsTheResultAndItsMessages()
    {
        Assert.Equal(0, await Run("yes\n", Allowed()));

        Assert.Equal(42, _compiledWith!.ProcessId);
        Assert.Equal(Project, _compiledWith.ProjectPath);
        Assert.Equal("HMI_1", _compiledWith.Device);
        Assert.True(_compiledWith.AllowProjectChanges);
        var output = _output.ToString();
        Assert.Contains(
            "Compiled HMI_1 (HMI_RT_1) through its software in 12.3 s: Warning, 0 errors, 1 warning.",
            output
        );
        Assert.Contains("  Warning  HMI_RT_1", output);
        Assert.Contains("    Warning  Screens: Screen_1 has no start screen.", output);
    }

    [Fact]
    public async Task ACompileWithErrorsFails()
    {
        _result.State = "Error";
        _result.ErrorCount = 2;
        _result.BecameModified = true;
        _result.MessagesTruncated = true;

        Assert.Equal(1, await Run("yes\n", Allowed()));

        var error = _error.ToString();
        Assert.Contains("Warning: Compiling made the project modified.", error);
        Assert.Contains("more messages", error);
    }

    [Fact]
    public void SaveParsesForCompileOnly()
    {
        Assert.True(CliParser.Parse(["live", "compile", .. Allowed(), "--save"]).LiveOptions!.Save);
        Assert.Equal(
            CliCommandKind.Invalid,
            CliParser.Parse(["live", "compile", .. Allowed(), "--save", "--save"]).Kind
        );
        Assert.Equal(
            CliCommandKind.Invalid,
            CliParser.Parse(["live", "probe-defaults", .. Allowed(), "out", "--save"]).Kind
        );
    }

    [Fact]
    public async Task WithoutSaveASuccessfulCompileRemindsToSave()
    {
        Assert.Equal(0, await Run("yes\n", Allowed()));

        Assert.False(_compiledWith!.Save);
        Assert.Contains("Save the project in TIA Portal", _output.ToString());
        Assert.DoesNotContain("saves the project", _output.ToString());
    }

    [Fact]
    public async Task WithSaveTheConfirmationNamesItAndTheSummarySaysSaved()
    {
        _result.Saved = true;
        _result.BecameModified = true;

        Assert.Equal(0, await Run("yes\n", [.. Allowed(), "--save"]));

        Assert.True(_compiledWith!.Save);
        var output = _output.ToString();
        Assert.Contains("Then it saves the project", output);
        Assert.Contains("Compiled and saved.", output);
        Assert.DoesNotContain("Save the project in TIA Portal", output);
        Assert.DoesNotContain("made the project modified", _error.ToString());
    }

    [Fact]
    public async Task WithSaveACompileThatWasNotSavedFails()
    {
        _result.State = "Error";
        _result.ErrorCount = 1;
        _result.NotSavedReason = "The compile reported errors, so the project was not saved.";

        Assert.Equal(1, await Run("yes\n", [.. Allowed(), "--save"]));

        Assert.Contains("Error: The compile reported errors", _error.ToString());
        Assert.DoesNotContain("Compiled and saved.", _output.ToString());
    }

    [Fact]
    public async Task ARefusedSaveIsReportedWithItsCode()
    {
        _workers.Handlers[WorkerMethods.HmiCompile] = (_, _) =>
            throw new WorkerRequestException(ErrorCodes.ProjectModified, "unsaved changes");

        Assert.Equal(1, await Run("yes\n", [.. Allowed(), "--save"]));

        Assert.Contains("Error (project_modified)", _error.ToString());
    }

    public void Dispose() => _workers.Dispose();

    private static string[] Allowed() =>
        ["--pid", "42", "--device", "HMI_1", "--allow-project-changes"];

    private Task<int> Run(string answer, params string[] options) =>
        new CliApp(() => new(), _workers, _output, _error, new StringReader(answer)).RunAsync([
            "live",
            "compile",
            .. options,
        ]);
}
