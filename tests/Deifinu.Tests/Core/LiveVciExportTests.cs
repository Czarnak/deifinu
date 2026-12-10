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
                result.AvailableScreens.Add(new LiveScreen { Name = name, Group = group });
                if (parameters.AllScreens || parameters.Screens.Contains(name))
                {
                    WriteScreen(parameters.WorkFolder, group, name, items, script);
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
        Assert.Equal(DevicePath, result.DevicePath);
    }

    [Fact]
    public async Task AnExcludedScreenIsNotFetched()
    {
        var result = await Export(["Main"], excluded: ["Popup"]);

        Assert.Equal(2, _calls.Count);
        Assert.Equal(["Content/Detail", "Main"], ScreensIn(result.WorkspacePath));
    }

    [Fact]
    public async Task NoSelectionExportsEveryScreenInOneCall()
    {
        var result = await Export([]);

        var call = Assert.Single(_calls);
        Assert.True(call.AllScreens);
        Assert.Equal(4, ScreensIn(result.WorkspacePath).Count);
    }

    [Fact]
    public async Task UnknownScreenNamesAreReported()
    {
        var result = await Export(["Main", "Nope"]);

        Assert.Equal(["Nope"], result.NotFound);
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

    private async Task<LiveVciExportResult> Export(
        IReadOnlyList<string> screens,
        IReadOnlyList<string>? excluded = null
    )
    {
        using var client = new WorkerClient(_workers);
        return await LiveVciExport.ExportAsync(
            client,
            Options(screens, excluded),
            Path.Combine(_root.FullName, "workspace")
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

    private static void WriteScreen(
        string workFolder,
        string group,
        string name,
        string items,
        string? script
    )
    {
        var folder = group.Length == 0 ? "Screens" : "Screens/" + group;
        Write(
            workFolder,
            $"{folder}/{name}.screen.hmi.yml",
            $"#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n{items}"
        );
        if (script is not null)
        {
            Write(workFolder, $"{folder}/{name}.screen.VirtualEventModule.hmi.js", script);
        }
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
