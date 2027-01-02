using System.Text;
using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed partial class NativeRdfListExportTests
{
    [Fact]
    public async Task SimulatedLiveExportDoesNotRequestListsOrUseEditableYaml()
    {
        PrepareSaved();
        Put(Saved, RdfListLibrary.TextPath, "unsupported list catalog");
        using var workers = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        var exports = new List<HmiExportParams>();
        var laterRequests = new List<string>();
        workers.Handlers[WorkerMethods.SessionAttach] = (_, _) =>
            new SessionAttachResult
            {
                ProcessId = 42,
                ProjectPath = Project,
                Devices =
                {
                    new LiveHmiDevice
                    {
                        DeviceName = "Station",
                        SoftwareName = "Hmi",
                        ScreenCount = 1,
                    },
                },
            };
        workers.Handlers[WorkerMethods.HmiExport] = (request, _) =>
        {
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            exports.Add(parameters);
            workers.Current.InputOverride = new RecordingWriter(
                workers.Current.Input,
                laterRequests
            );
            Put(parameters.WorkFolder, ScreenPath, TextScreen);
            Put(parameters.WorkFolder, DecoyPath, Decoy);
            return new HmiExportResult
            {
                DeviceName = "Station",
                SoftwareName = "Hmi",
                DevicePath = "Station/Hmi",
                AvailableScreens = { new LiveScreen { Name = "Overview" } },
                ExportedScreens =
                {
                    new HmiExportedScreen { Name = "Overview", Path = ScreenPath },
                },
                Manifest = WorkFolderManifest.Describe(parameters.WorkFolder),
            };
        };
        using var output = new StringWriter();
        using var error = new StringWriter();
        var app = new CliApp(
            () => new(),
            workers,
            output,
            error,
            workspaces: new TemporaryWorkspaceStore(Path.Combine(_root.FullName, "temp"))
        );
        var destination = Path.Combine(_root.FullName, "bundle");

        var code = await app.RunAsync([
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--project",
            Project,
            "--device",
            "Station",
            destination,
            "--screen",
            "Overview",
            "--compiled",
            Saved,
        ]);

        Assert.Equal(1, code);
        Assert.Contains("list-17", error.ToString());
        Assert.Single(exports);
        Assert.Empty(laterRequests);
        Assert.False(Directory.Exists(destination));
    }

    private sealed class RecordingWriter(TextWriter inner, List<string> requests) : TextWriter
    {
        public override Encoding Encoding => inner.Encoding;

        public override Task WriteLineAsync(string? value)
        {
            if (value is not null)
                requests.Add(value);
            return inner.WriteLineAsync(value);
        }
    }
}
