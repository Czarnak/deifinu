using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class LiveVciExportTests : IDisposable
{
    private const string Project = @"C:\Projects\Plant\Plant.ap21_1";
    private const string DevicePath = "Station/HMI_RT_1";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-live-export-");
    private readonly ScriptedWorkerFactory _workers = new(FakeWorkerBehavior.Real);
    private readonly List<HmiExportParams> _calls = [];
    private readonly HashSet<string> _noFiles = new(StringComparer.Ordinal);
    private readonly HashSet<string> _notInCatalog = new(StringComparer.Ordinal);
    private readonly HashSet<string> _vanishesAfterFirstBatch = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _screenContent = new(StringComparer.Ordinal);
    private Action<HmiExportResult>? _beforeResponse;

    private string Workspace => Path.Combine(_root.FullName, "workspace");

    // Main shows Detail in a screen window; Detail opens Popup; Other is unrelated.
    private static readonly Dictionary<
        string,
        (string Group, string Items, string? Script)
    > Device = new()
    {
        ["Main"] = ("", Window("Detail"), null),
        ["Detail"] = ("Content", "", "UI.SysFct.OpenScreenInPopup(\"panel\", \"Popup\");"),
        ["Popup"] = ("PopUp/Small", "", null),
        ["Other"] = ("", "", null),
    };

    public LiveVciExportTests()
    {
        _workers.Handlers[WorkerMethods.HmiExport] = (request, _) =>
        {
            var parameters = ProtocolJson.ReadParams<HmiExportParams>(request);
            _calls.Add(parameters);
            var result = new HmiExportResult
            {
                DeviceName = "Station",
                SoftwareName = "HMI_RT_1",
                DevicePath = DevicePath,
            };
            foreach (var (name, (group, items, script)) in Device)
            {
                if (
                    _notInCatalog.Contains(name)
                    || (!parameters.Tags && _vanishesAfterFirstBatch.Contains(name))
                )
                {
                    if (parameters.Screens.Contains(name))
                    {
                        result.NotFound.Add(name);
                    }
                    continue;
                }

                result.AvailableScreens.Add(new LiveScreen { Name = name, Group = group });
                if (
                    (parameters.AllScreens || parameters.Screens.Contains(name))
                    && !_noFiles.Contains(name)
                )
                {
                    var path = WriteScreen(
                        parameters.WorkFolder,
                        group,
                        name,
                        items,
                        script,
                        _screenContent.GetValueOrDefault(name)
                    );
                    result.ExportedScreens.Add(new HmiExportedScreen { Name = name, Path = path });
                }
            }

            result.NotFound.AddRange(parameters.Screens.Where(name => !Device.ContainsKey(name)));
            if (parameters.Tags)
            {
                Write(
                    parameters.WorkFolder,
                    "HMI tags/Default tag table.hmi.yml",
                    "TagTables:\n  Default tag table:\n    ObjectType: TagTable\n"
                );
            }

            result.Manifest = WorkFolderManifest.Describe(parameters.WorkFolder);
            _beforeResponse?.Invoke(result);
            return result;
        };
    }

    [Fact]
    public async Task ReferencedScreensAreExportedUntilNoneIsMissing()
    {
        var result = await Export(["Main"]);

        Assert.Equal(
            [
                ["Main"],
                ["Detail"],
                ["Popup"],
            ],
            _calls.Select(call => call.Screens.ToArray())
        );
        Assert.True(_calls[0].Tags && _calls[0].Scripts);
        Assert.All(_calls.Skip(1), call => Assert.False(call.Tags || call.Scripts));
        Assert.Equal(
            ["Content/Detail", "Main", "PopUp/Small/Popup"],
            ScreensIn(result.WorkspacePath)
        );
        Assert.True(
            File.Exists(
                Path.Combine(
                    result.WorkspacePath,
                    DevicePath,
                    "HMI tags",
                    "Default tag table.hmi.yml"
                )
            )
        );
        Assert.Equal(["Main", "Detail", "Popup"], result.ExportedScreens);
        Assert.Equal(["Main"], result.ConfirmedRoots);
        Assert.Equal(Device.Keys, result.AvailableScreens.Select(screen => screen.Name));
        Assert.True(result.Published);
        Assert.Equal(DevicePath, result.DevicePath);
    }

    [Fact]
    public async Task AnExcludedScreenIsNotFetched()
    {
        var result = await Export(["Main"], excluded: ["Popup"]);

        Assert.Equal(2, _calls.Count);
        Assert.Equal(["Content/Detail", "Main"], ScreensIn(result.WorkspacePath));
        Assert.Empty(result.MissingDependencies);
    }

    [Fact]
    public async Task NoSelectionExportsEveryScreenInOneCall()
    {
        var result = await Export([]);

        var call = Assert.Single(_calls);
        Assert.True(call.AllScreens);
        Assert.Equal(4, ScreensIn(result.WorkspacePath).Count);
        Assert.Equal(Device.Keys, result.ConfirmedRoots);
    }

    [Fact]
    public async Task UnknownScreenNamesAreReported()
    {
        var result = await Export(["Main", "Nope"]);

        Assert.Equal(["Nope"], result.MissingRoots);
        Assert.Equal(["Main"], result.ConfirmedRoots);
        Assert.False(result.Published);
        Assert.False(Directory.Exists(result.WorkspacePath));
        Assert.Single(_calls);
    }

    [Fact]
    public async Task ARequestedScreenWithoutAFileDoesNotPublish()
    {
        _noFiles.Add("Other");
        var result = await Export(["Other"]);

        Assert.Empty(result.ConfirmedRoots);
        Assert.Equal(["Other"], result.MissingRoots);
        Assert.False(result.Published);
        Assert.False(Directory.Exists(result.WorkspacePath));
    }

    [Fact]
    public async Task AWholeDeviceReadPublishesOnlyConfirmedRootsAndReportsMissingOnes()
    {
        _noFiles.UnionWith(["Detail", "Popup"]);
        var result = await Export([]);

        Assert.True(result.Published);
        Assert.Equal(["Main", "Other"], result.ConfirmedRoots);
        Assert.Equal(["Detail", "Popup"], result.MissingRoots);
        Assert.Equal(["Main", "Other"], ScreensIn(result.WorkspacePath));
        Assert.Contains(result.Warnings, warning => warning.Contains("Detail, Popup"));
        Assert.Single(_calls);
    }

    [Fact]
    public async Task AWholeDeviceWithoutAnyConfirmedScreenDoesNotPublish()
    {
        _noFiles.UnionWith(Device.Keys);
        var result = await Export([]);

        Assert.Empty(result.ConfirmedRoots);
        Assert.Equal(Device.Keys, result.MissingRoots);
        Assert.False(result.Published);
        Assert.False(Directory.Exists(result.WorkspacePath));
    }

    [Fact]
    public async Task ADependencyWithNoFilesIsNotCountedAsExportedOrRetried()
    {
        _noFiles.Add("Detail");

        var result = await Export(["Main"]);

        Assert.Equal(["Main"], result.ExportedScreens);
        Assert.Equal(["Detail"], result.MissingDependencies);
        Assert.Equal(["Main"], ScreensIn(result.WorkspacePath));
        Assert.Equal(2, _calls.Count);
    }

    [Fact]
    public async Task AReferencedScreenThatVanishesBetweenBatchesIsReported()
    {
        _vanishesAfterFirstBatch.Add("Detail");
        var result = await Export(["Main"]);

        Assert.True(result.Published);
        Assert.Empty(result.MissingRoots);
        Assert.Equal(["Detail"], result.MissingDependencies);
        Assert.Equal(["Main"], result.ExportedScreens);
        Assert.Contains(result.Warnings, warning => warning.Contains("Detail"));
        Assert.Equal(2, _calls.Count);
    }

    [Fact]
    public async Task AReferencedScreenAbsentFromTheInitialCatalogIsReportedWithoutACall()
    {
        _notInCatalog.Add("Detail");
        var result = await Export(["Main"]);

        Assert.True(result.Published);
        Assert.Equal(["Detail"], result.MissingDependencies);
        Assert.Equal(["Main"], result.ExportedScreens);
        Assert.Single(_calls);
    }

    [Theory]
    [InlineData("#Version: 2.0\nScreens:\n  OtherScreen:\n    ObjectType: HmiScreen\n")]
    [InlineData("#Version: 2.0\nScreens: [")]
    public async Task APrimaryFileWithTheWrongOrInvalidScreenCannotEnterTheWorkspace(
        string contents
    )
    {
        _screenContent["Detail"] = contents;
        var result = await Export(["Main"]);

        Assert.True(result.Published);
        Assert.Equal(["Detail"], result.MissingDependencies);
        Assert.Equal(["Main"], ScreensIn(result.WorkspacePath));
        Assert.False(
            Directory.Exists(Path.Combine(result.WorkspacePath, DevicePath, "Screens", "Content"))
        );
    }

    [Fact]
    public async Task DuplicateReferencesFetchAScreenOnce()
    {
        _screenContent["Main"] =
            $"#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n{Window("Detail")}"
            + "          SecondWindow:\n            ObjectType: HmiScreenWindow\n            Screen: Detail\n";
        var result = await Export(["Main"]);

        Assert.Equal(["Main", "Detail", "Popup"], result.ExportedScreens);
        Assert.Equal(["Detail"], _calls[1].Screens);
        Assert.Equal(3, _calls.Count);
    }

    [Theory]
    [InlineData("popup", false, true)]
    [InlineData("Popup", true, true)]
    [InlineData("popup", true, false)]
    public async Task DependencyNamesPreferAnExactMatchThenAUniqueCaseInsensitiveMatch(
        string reference,
        bool addAlternative,
        bool resolved
    )
    {
        _screenContent["Main"] =
            $"#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n{Window(reference)}";
        if (addAlternative)
        {
            _beforeResponse = result =>
                result.AvailableScreens.Add(
                    new LiveScreen { Name = "POPUP", Group = "Alternative" }
                );
        }

        var result = await Export(["Main"]);

        Assert.True(result.Published);
        if (resolved)
        {
            Assert.Equal(["Main", "Popup"], result.ExportedScreens);
            Assert.Empty(result.MissingDependencies);
            Assert.Equal(["Popup"], _calls[1].Screens);
        }
        else
        {
            Assert.Equal(["Main"], result.ExportedScreens);
            Assert.Equal([reference], result.MissingDependencies);
            Assert.Contains(result.Warnings, warning => warning.Contains(reference));
            Assert.Single(_calls);
        }
    }

    [Fact]
    public async Task TheFirstBatchMustMatchBothAttachedDeviceNames()
    {
        using var client = new WorkerClient(_workers);
        var options = Options(["Main"]) with
        {
            ExpectedDevice = new LiveHmiDevice
            {
                DeviceName = "Station",
                SoftwareName = "OtherSoftware",
            },
        };

        await Assert.ThrowsAsync<IOException>(() =>
            LiveVciExport.ExportAsync(client, options, Workspace)
        );

        Assert.False(Directory.Exists(Workspace));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ASubsequentBatchCannotChangeTheIdentityOrDevicePath(bool pathOnly)
    {
        _beforeResponse = result =>
        {
            if (_calls.Count > 1)
            {
                if (!pathOnly)
                {
                    result.SoftwareName = "OtherSoftware";
                }
                result.DevicePath = "Station";
            }
        };

        await Assert.ThrowsAsync<IOException>(() => Export(["Main"]));

        Assert.False(Directory.Exists(Workspace));
        Assert.Empty(_root.EnumerateFileSystemInfos());
    }

    [Theory]
    [InlineData('/')]
    [InlineData('\\')]
    public async Task AnExistingEmptyWorkspaceMayEndInADirectorySeparator(char separator)
    {
        var workspace = Directory.CreateDirectory(Path.Combine(_root.FullName, "empty"));
        using var client = new WorkerClient(_workers);

        var result = await LiveVciExport.ExportAsync(
            client,
            Options(["Other"]),
            workspace.FullName + separator
        );

        Assert.Equal(workspace.FullName, result.WorkspacePath);
        Assert.Equal(["Other"], ScreensIn(result.WorkspacePath));
    }

    [Fact]
    public async Task TheWorkspaceFolderMustBeNew()
    {
        var workspace = Directory.CreateDirectory(Path.Combine(_root.FullName, "used"));
        File.WriteAllText(Path.Combine(workspace.FullName, "x.txt"), "x");
        using var client = new WorkerClient(_workers);

        await Assert.ThrowsAsync<IOException>(() =>
            LiveVciExport.ExportAsync(client, Options([]), workspace.FullName)
        );
        Assert.Empty(_calls);
    }

    [Theory]
    [InlineData("retained/output")]
    [InlineData("retained/../output")]
    public async Task TheLiveExportCannotCreateAnOutputInsideTheAttachedProject(string relativePath)
    {
        var project = _root.CreateSubdirectory("Plant");
        var projectFile = Path.Combine(project.FullName, "Plant.ap21_1");
        var output = Path.Combine(project.FullName, relativePath);
        using var client = new WorkerClient(_workers);

        var error = await Assert.ThrowsAsync<IOException>(() =>
            LiveVciExport.ExportAsync(
                client,
                Options(["Other"]) with
                {
                    ProjectPath = projectFile,
                },
                output
            )
        );

        Assert.Contains("outside the attached project", error.Message);
        Assert.Empty(project.EnumerateFileSystemInfos());
        Assert.Empty(_calls);
    }

    [Fact]
    public async Task ASeparateDirectoryWithTheProjectNameAsAPrefixMayHoldTheExport()
    {
        var project = _root.CreateSubdirectory("Plant");
        var projectFile = Path.Combine(project.FullName, "Plant.ap21_1");
        var output = Path.Combine(_root.FullName, "Plant-reports", "output");
        using var client = new WorkerClient(_workers);

        var result = await LiveVciExport.ExportAsync(
            client,
            Options(["Other"]) with
            {
                ProjectPath = projectFile,
            },
            output
        );

        Assert.True(result.Published);
        Assert.Equal(["Other"], ScreensIn(output));
        Assert.Empty(project.EnumerateFileSystemInfos());
    }

    [Fact]
    public async Task CancellationPreservesAnExistingEmptyDestinationAndAllowsRetry()
    {
        Directory.CreateDirectory(Workspace);
        using var cancellation = new CancellationTokenSource();
        _beforeResponse = _ => cancellation.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            Export(["Other"], cancellationToken: cancellation.Token)
        );

        Assert.Empty(Directory.EnumerateFileSystemEntries(Workspace));
        Assert.Single(_root.EnumerateFileSystemInfos());
        _beforeResponse = null;
        Assert.True((await Export(["Other"])).Published);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ACompetingDestinationIsPreservedAndPublicationMayBeRetried(
        bool existedAtStart
    )
    {
        if (existedAtStart)
        {
            Directory.CreateDirectory(Workspace);
        }
        var marker = Path.Combine(Workspace, "existing.txt");
        _beforeResponse = _ =>
        {
            Directory.CreateDirectory(Workspace);
            File.WriteAllText(marker, "keep me");
        };

        await Assert.ThrowsAsync<IOException>(() => Export(["Other"]));

        Assert.Equal("keep me", File.ReadAllText(marker));
        Assert.Single(_root.EnumerateFileSystemInfos());
        File.Delete(marker);
        _beforeResponse = null;
        Assert.True((await Export(["Other"])).Published);
    }

    private async Task<LiveVciExportResult> Export(
        IReadOnlyList<string> screens,
        IReadOnlyList<string>? excluded = null,
        CancellationToken cancellationToken = default
    )
    {
        using var client = new WorkerClient(_workers);
        return await LiveVciExport.ExportAsync(
            client,
            Options(screens, excluded),
            Workspace,
            cancellationToken: cancellationToken
        );
    }

    private static LiveVciExportOptions Options(
        IReadOnlyList<string> screens,
        IReadOnlyList<string>? excluded = null
    ) => new(42, Project, "Station", screens, excluded ?? [], ScreenCount: Device.Count);

    private static List<string> ScreensIn(string workspace)
    {
        var screens = Path.Combine(workspace, DevicePath, "Screens");
        return Directory
            .EnumerateFiles(screens, "*.screen.hmi.yml", SearchOption.AllDirectories)
            .Select(path =>
                Path.GetRelativePath(screens, path)
                    .Replace('\\', '/')
                    .Replace(".screen.hmi.yml", string.Empty)
            )
            .Order(StringComparer.Ordinal)
            .ToList();
    }

    private static string Window(string target) =>
        "    Layers:\n      Layer:\n        Items:\n          Window:\n"
        + $"            ObjectType: HmiScreenWindow\n            Screen: {target}\n";

    private static string WriteScreen(
        string workFolder,
        string group,
        string name,
        string items,
        string? script,
        string? content
    )
    {
        var folder = group.Length == 0 ? "Screens" : "Screens/" + group;
        var relativePath = $"{folder}/{name}.screen.hmi.yml";
        Write(
            workFolder,
            relativePath,
            content ?? $"#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n{items}"
        );
        if (script is not null)
        {
            Write(workFolder, $"{folder}/{name}.screen.VirtualEventModule.hmi.js", script);
        }
        return DevicePath + "/" + relativePath;
    }

    private static void Write(string workFolder, string relative, string text)
    {
        var path = Path.Combine(workFolder, DevicePath, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
    }

    public void Dispose()
    {
        _workers.Dispose();
        _root.Delete(recursive: true);
    }
}
