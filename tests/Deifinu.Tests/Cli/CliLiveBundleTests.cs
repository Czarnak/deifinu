using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Deifinu.Tests.Core;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class CliLiveBundleTests : IDisposable
{
    private const string Project = @"C:\Projects\Plant\Plant.ap21_1";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-live-bundle-");
    private readonly StringWriter _output = new();
    private readonly StringWriter _error = new();
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private readonly List<HmiExportParams> _exports = [];
    private readonly HashSet<string> _noFiles = new(StringComparer.Ordinal);
    private Action? _afterHmiExport;
    private string _projectPath = Project;
    private bool _mainReferencesOther;
    private string ManagedRoot => Path.Combine(_root.FullName, "workspaces");

    public CliLiveBundleTests()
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
            new SessionAttachResult
            {
                ProcessId = 42,
                ProjectPath = _projectPath,
                Devices =
                {
                    new LiveHmiDevice
                    {
                        DeviceName = "Panel_1",
                        SoftwareName = "HMI_RT_1",
                        ScreenCount = 2,
                    },
                },
            };
        _workers.Handlers[WorkerMethods.HmiExport] = (request, context) =>
        {
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            _exports.Add(parameters);
            var result = new HmiExportResult
            {
                DeviceName = "Panel_1",
                SoftwareName = "HMI_RT_1",
                DevicePath = "Panel_1",
                AvailableScreens =
                {
                    new LiveScreen { Name = "Main" },
                    new LiveScreen { Name = "Other" },
                },
            };
            foreach (var name in new[] { "Main", "Other" })
            {
                if (
                    (parameters.AllScreens || parameters.Screens.Contains(name))
                    && !_noFiles.Contains(name)
                )
                {
                    var relative = $"Panel_1/Screens/{name}.screen.hmi.yml";
                    var path = Path.Combine(parameters.WorkFolder, relative);
                    Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                    var window =
                        name == "Main" && _mainReferencesOther
                            ? "    Layers:\n      Layer:\n        Items:\n          Window:\n"
                                + "            ObjectType: HmiScreenWindow\n            Screen: Other\n"
                            : string.Empty;
                    File.WriteAllText(
                        path,
                        $"#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n{window}"
                    );
                    result.ExportedScreens.Add(
                        new HmiExportedScreen { Name = name, Path = relative }
                    );
                    context.Report(1, 1, "Screen " + name);
                }
            }

            result.NotFound.AddRange(
                parameters.Screens.Where(name => name is not "Main" and not "Other")
            );
            result.Manifest = WorkFolderManifest.Describe(parameters.WorkFolder);
            _afterHmiExport?.Invoke();
            return result;
        };
    }

    [Fact]
    public void ALiveBundleParses()
    {
        var command = CliParser.Parse([
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "Panel_1",
            @"C:\Out\b",
            "--screen",
            "Main",
            "--keep-export",
            @"C:\Out\export",
            "--zip",
        ]);

        Assert.Equal(CliCommandKind.VciBundleLive, command.Kind);
        Assert.Equal(new LiveOptions(42, null, "Panel_1", @"C:\Out\export"), command.LiveOptions);
        Assert.Equal(@"C:\Out\b", command.BundleOptions!.Destination);
        Assert.Equal(["Main"], command.BundleOptions.Selected);
        Assert.True(command.BundleOptions.Zip);
    }

    [Theory]
    [InlineData("vci", "bundle", "--live", "--device", "D", "out")]
    [InlineData("vci", "bundle", "--live", "--pid", "1", "out")]
    [InlineData("vci", "bundle", "--live", "--pid", "1", "--device", "D")]
    [InlineData("vci", "bundle", "--live", "--pid", "1", "--device", "D", "out", "extra")]
    [InlineData("vci", "bundle", "--live", "--pid", "1", "--device", "D", "out", "--exclude", "X")]
    [InlineData("vci", "bundle", "--live", "--pid", "1", "--device", "D", "--device", "E", "out")]
    [InlineData("vci", "bundle", "--live", "--pid", "1", "--device", "D", "out", "--keep-export")]
    public void InvalidLiveBundlesAreUsageErrors(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }

    [Fact]
    public async Task ALiveBundleExportsTheSelectedScreensAndWritesTheBundle()
    {
        var destination = Path.Combine(_root.FullName, "bundle");
        var export = Path.Combine(_root.FullName, "export");

        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "HMI_RT_1",
            destination,
            "--screen",
            "Main",
            "--keep-export",
            export
        );

        Assert.Equal(0, code);
        var call = Assert.Single(_exports);
        Assert.StartsWith(ManagedRoot + Path.DirectorySeparatorChar, call.WorkFolder);
        Assert.Empty(Directory.EnumerateDirectories(ManagedRoot));
        Assert.Equal("HMI_RT_1", call.Device);
        Assert.Equal(["Main"], call.Screens);
        Assert.True(File.Exists(Path.Combine(export, "Panel_1", "Screens", "Main.screen.hmi.yml")));
        Assert.True(Directory.Exists(destination));
        var output = _output.ToString();
        Assert.Contains("Exported 1 screen of Panel_1 (HMI_RT_1)", output);
        Assert.Contains($"Bundle written to {destination}", output);
        Assert.Contains("live-compiled-device-unconfirmed", _error.ToString());
        Assert.Contains(
            "live-compiled-device-unconfirmed",
            File.ReadAllText(Path.Combine(destination, "reports", "inventory.json"))
        );
    }

    [Fact]
    public async Task AnUnknownDeviceIsAnErrorBeforeExporting()
    {
        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "Nope",
            Path.Combine(_root.FullName, "bundle")
        );

        Assert.Equal(1, code);
        Assert.Contains("No WinCC Unified device or HMI software named 'Nope'", _error.ToString());
        Assert.Contains("Panel_1 (HMI_RT_1)", _error.ToString());
        Assert.Empty(_exports);
    }

    [Fact]
    public async Task LiveBundleJsonKeepsProgressOnStandardError()
    {
        var destination = Path.Combine(_root.FullName, "bundle");

        var code = await Run(
            "vci", "bundle", "--live", "--pid", "42", "--device", "HMI_RT_1", destination,
            "--screen", "Main", "--vci-only", "--json"
        );

        Assert.Equal(0, code);
        using var result = JsonDocument.Parse(_output.ToString());
        Assert.Equal("success", result.RootElement.GetProperty("status").GetString());
        Assert.Equal(destination, result.RootElement.GetProperty("destination").GetString());
        Assert.Contains("Attaching to TIA Portal 42", _error.ToString());
        Assert.Contains("Screen Main", _error.ToString());
        Assert.Contains("Exported 1 screen", _error.ToString());
    }

    [NativeRdfFact]
    public async Task LiveSavedChangeDuringVciExportStopsPublication()
    {
        var project = _root.CreateSubdirectory("project").FullName;
        _projectPath = Path.Combine(project, "Project.ap21_1");
        File.WriteAllText(_projectPath, "synthetic project");
        var saved = Path.Combine(project, "IM", "HMI", "I", "1", "Saved");
        var catalog = Path.Combine(saved, RdfIdentification.CatalogPath);
        Directory.CreateDirectory(Path.GetDirectoryName(catalog)!);
        // The pin must be checked before interpreting these bytes as a catalog.
        File.WriteAllText(catalog, "before");
        _afterHmiExport = () =>
        {
            var modified = File.GetLastWriteTimeUtc(catalog);
            File.WriteAllText(catalog, "edited");
            File.SetLastWriteTimeUtc(catalog, modified);
        };
        var destination = Path.Combine(_root.FullName, "bundle.deifinu");

        var code = await Run(
            "vci", "bundle", "--live", "--pid", "42", "--project", _projectPath,
            "--device", "HMI_RT_1", destination, "--screen", "Main", "--compiled", saved,
            "--zip", "--json"
        );

        Assert.Equal(1, code);
        Assert.Contains("selected inputs changed", _error.ToString());
        Assert.Single(_exports);
        using var result = JsonDocument.Parse(_output.ToString());
        Assert.Equal("failure", result.RootElement.GetProperty("status").GetString());
        Assert.False(result.RootElement.TryGetProperty("destination", out _));
        Assert.False(File.Exists(destination));
    }

    [Fact]
    public async Task AnUnknownScreenIsAnError()
    {
        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "Panel_1",
            Path.Combine(_root.FullName, "bundle"),
            "--screen",
            "Nope"
        );

        Assert.Equal(1, code);
        Assert.Contains("Panel_1 has no screen named: Nope", _error.ToString());
    }

    [Fact]
    public async Task AWholeDeviceBundleUsesOnlyConfirmedRootsAndReportsUnavailableScreens()
    {
        _noFiles.Add("Other");
        var destination = Path.Combine(_root.FullName, "bundle");

        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "Panel_1",
            destination
        );

        Assert.Equal(0, code);
        Assert.Contains("Exported 1 screen", _output.ToString());
        Assert.Contains("Selected screen exports could not be confirmed: Other", _error.ToString());
        Assert.True(
            File.Exists(
                Path.Combine(destination, "source", "Panel_1", "Screens", "Main.screen.hmi.yml")
            )
        );
        Assert.False(
            File.Exists(
                Path.Combine(destination, "source", "Panel_1", "Screens", "Other.screen.hmi.yml")
            )
        );
    }

    [Fact]
    public async Task AReferencedScreenWithoutFilesWarnsAndLeavesTheRootInTheBundle()
    {
        _mainReferencesOther = true;
        _noFiles.Add("Other");
        var destination = Path.Combine(_root.FullName, "bundle");

        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "Panel_1",
            destination,
            "--screen",
            "Main"
        );

        Assert.Equal(0, code);
        Assert.Contains("Exported 1 screen", _output.ToString());
        Assert.Contains("Referenced screens could not be exported: Other", _error.ToString());
        Assert.Equal(2, _exports.Count);
        Assert.True(
            File.Exists(
                Path.Combine(destination, "source", "Panel_1", "Screens", "Main.screen.hmi.yml")
            )
        );
    }

    [Fact]
    public async Task AnUnconfirmedRequestedRootLeavesBothOutputPathsAbsent()
    {
        _noFiles.Add("Other");
        var destination = Path.Combine(_root.FullName, "bundle");
        var export = Path.Combine(_root.FullName, "export");

        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "Panel_1",
            destination,
            "--screen",
            "Main",
            "--screen",
            "Other",
            "--keep-export",
            export
        );

        Assert.Equal(1, code);
        Assert.Contains("did not produce confirmed VCI files for: Other", _error.ToString());
        Assert.False(Directory.Exists(export));
        Assert.False(Directory.Exists(destination));
    }

    [Fact]
    public async Task KeepExportCannotUseTheReservedWorkspaceRoot()
    {
        var destination = Path.Combine(_root.FullName, "bundle");
        var export = Path.Combine(ManagedRoot, "keep");

        var code = await Run(
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "HMI_RT_1",
            destination,
            "--keep-export",
            export
        );

        Assert.Equal(1, code);
        Assert.Contains(
            "Choose an output path outside Deifinu's temporary workspace folder.",
            _error.ToString()
        );
        Assert.Equal(0, _workers.Starts);
        Assert.False(Directory.Exists(destination));
        Assert.False(Directory.Exists(export));
    }

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }

    private Task<int> Run(params string[] args) =>
        new CliApp(
            () => new(),
            _workers,
            _output,
            _error,
            workspaces: new TemporaryWorkspaceStore(ManagedRoot)
        ).RunAsync(args);

    private sealed class NativeRdfFactAttribute : FactAttribute
    {
        public NativeRdfFactAttribute()
        {
            if (!CompiledRdfAdapter.NativeBuild)
                Skip = "Requires DeifinuNativeRdf=true.";
        }
    }
}
