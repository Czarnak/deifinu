using System.IO.Compression;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Graphics;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core.Graphics;

public sealed class VciCompiledGraphicsBundleTests : IDisposable
{
    private const string Png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGPQz5z9HwAEMQIzkqfM6gAAAABJRU5ErkJggg==";
    private readonly FakeRdfTool _tool = new();

    [Fact]
    public async Task LiveSubsetRequiresAnExplicitSavedFolderEvenWhenAnotherCatalogExactlyMatches()
    {
        var saved = PrepareCompiledProject();
        File.Delete(Path.Combine(Workspace, "Demo", "Hmi", "Screens", "Other.screen.hmi.yml"));
        var compiledRoot = Path.Combine(_tool.Root, "project");
        const string other = "project/IM/HMI/I/1/Saved";
        Put(
            $"{other}/general/ChromIdentification.rdf",
            """
            <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
              <object><data xsi:type="ObjectMap"><objectId>1</objectId><objectTypeId>Screen,0x00060003</objectTypeId><objectName>Overview</objectName></data></object>
            </RDF>
            """
        );
        Put($"{other}/screens/screen_1.rdf", "<RDF />");
        var oldHeuristic = await new CompiledHmiLocator(_tool.CreateDecoder()).LocateAsync(
            compiledRoot,
            ["Overview"]
        );
        Assert.Equal("I/1", oldHeuristic.Device);
        var doc = VciSessionDocument.ReadLive(
            Workspace,
            Path.Combine(compiledRoot, "Plant.ap21_1"),
            ["Overview", "Other"]
        );

        var raw = doc.Write(Path.Combine(_tool.Root, "raw"), ["Overview"], []);
        Assert.Null(raw.Graphics);
        Assert.DoesNotContain(GraphicsIndex.RelativePath, raw.Entries);
        Assert.Contains("live-compiled-device-unconfirmed", ReadInventoryCodes(raw.DirectoryPath));
        Assert.Throws<InvalidDataException>(() =>
            doc.SelectLiveCompiledFolder(compiledRoot, _tool.CreateDecoder())
        );
        Assert.Throws<InvalidDataException>(() =>
            doc.SelectLiveCompiledFolder(
                Path.Combine(_tool.Root, "elsewhere", "IM", "HMI", "I", "2", "Saved"),
                _tool.CreateDecoder()
            )
        );

        var chosen = doc.SelectLiveCompiledFolder(saved, _tool.CreateDecoder());
        var bundle = doc.Write(
            Path.Combine(_tool.Root, "explicit"),
            ["Overview"],
            [],
            compiled: chosen
        );
        using var graphics = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(bundle.DirectoryPath, GraphicsIndex.RelativePath))
        );
        Assert.Equal(
            "I/2",
            graphics.RootElement.GetProperty("source").GetProperty("device").GetString()
        );
    }

    [Fact]
    public void LiveExportTimeDoesNotMakeSavedGraphicsOrListsStale()
    {
        var saved = PrepareCompiledProject();
        var stamp = new DateTime(2026, 12, 10, 12, 0, 0, DateTimeKind.Utc);
        File.WriteAllText(
            Path.Combine(saved, "config", "CompileTimestamp.txt"),
            stamp.ToString("O")
        );
        foreach (
            var screen in Directory.EnumerateFiles(
                Workspace,
                "*.screen.hmi.yml",
                SearchOption.AllDirectories
            )
        )
        {
            File.SetLastWriteTimeUtc(screen, stamp.AddSeconds(1));
        }
        Put("project/IM/HMI/I/2/Context/config/different.txt", "Compile output changed");
        Put(
            "project/IM/HMI/I/2/Saved/general/textListLibrary.rdf",
            ListLibrary(
                17,
                "<entry><flags>0</flags><value>1</value><refElementID>42</refElementID></entry>"
            )
        );
        Put("project/IM/HMI/I/2/Saved/general/textLibrary_2_1033.rdf", TextLibrary("Idle", "Open"));
        var options = new VciCompiledGraphicsOptions(saved, _tool.CreateDecoder());
        var offline = VciSessionDocument
            .Read(Workspace)
            .Write(Path.Combine(_tool.Root, "offline"), ["Overview"], [], compiled: options);
        var live = VciSessionDocument
            .ReadLive(
                Workspace,
                Path.Combine(_tool.Root, "project", "Plant.ap21_1"),
                ["Overview", "Other"]
            )
            .Write(Path.Combine(_tool.Root, "live"), ["Overview"], [], compiled: options);

        string[] liveDiagnostics = ReadInventoryCodes(live.DirectoryPath);
        Assert.Single(liveDiagnostics, code => code == "compiled-freshness-unverified");
        Assert.DoesNotContain("live-compiled-device-unconfirmed", liveDiagnostics);
        Assert.DoesNotContain("stale-compiled-lists", liveDiagnostics);
        Assert.Contains("stale-compiled-lists", ReadInventoryCodes(offline.DirectoryPath));
        Assert.Contains(ResourceListsIndex.RelativePath, live.Entries);
        Assert.Contains("stale-compiled", ReadGraphicsCodes(offline.DirectoryPath));
        Assert.DoesNotContain("stale-compiled", ReadGraphicsCodes(live.DirectoryPath));
        Assert.Contains("unsaved-compile", ReadGraphicsCodes(live.DirectoryPath));
    }

    [Fact]
    public void NativeSavedSelectionCanBeCancelledClearedAndInvalidated()
    {
        var saved = PrepareCompiledProject();
        string? chosen = saved;
        var project = Path.Combine(_tool.Root, "project", "Plant.ap21_1");
        var workspace = VciSessionDocument.ReadLive(Workspace, project, ["Overview", "Other"]);
        using var bridge = new VciSessionBridge(
            () => null,
            new VciDesktopOptions(
                () => null,
                () => null,
                () => null,
                PickCompiledGraphicsFolder: () => chosen,
                CompiledGraphicsDecoder: _tool.CreateDecoder()
            )
        );
        var epoch = Guid.NewGuid();
        bridge.ChangeLiveAttachment(epoch);
        var opened = JsonSerializer.SerializeToElement(
            bridge.OpenHostWorkspace(workspace, new(epoch, project, "Panel", "HMI"))
        );
        var workspaceId = opened.GetProperty("WorkspaceId").GetGuid();
        var picker = RpcRequest.Create(
            "pick",
            HostMethods.PickCompiledGraphicsFolder,
            new { workspaceId }
        );
        var build = RpcRequest.Create(
            "build",
            HostMethods.BuildVciSession,
            new
            {
                workspaceId,
                selected = new[] { "Overview" },
                excluded = Array.Empty<string>(),
                includeCompiledGraphics = true,
            }
        );
        Assert.True(bridge.PickCompiledGraphicsFolder(picker).Ok);
        chosen = null;
        Assert.True(bridge.PickCompiledGraphicsFolder(picker).Ok);
        var initial = bridge.Build(build);
        Assert.True(initial.Ok, initial.Error?.Message);
        Assert.Equal(saved, initial.Result!.Value.GetProperty("compiledFolder").GetString());
        var previousSession = initial.Result!.Value.GetProperty("sessionId").GetGuid();
        var readPrevious = RpcRequest.Create(
            "read",
            HostMethods.ReadVciSessionFile,
            new { sessionId = previousSession, path = "bundle.json" }
        );

        var wrongClear = RpcRequest.Create(
            "clear",
            HostMethods.ClearCompiledGraphicsFolder,
            new { workspaceId = Guid.NewGuid() }
        );
        Assert.False(bridge.ClearCompiledGraphicsFolder(wrongClear).Ok);
        Assert.True(
            bridge
                .ClearCompiledGraphicsFolder(
                    RpcRequest.Create(
                        "clear",
                        HostMethods.ClearCompiledGraphicsFolder,
                        new { workspaceId }
                    )
                )
                .Ok
        );
        Assert.False(bridge.Build(build).Ok);
        Assert.True(bridge.ReadFile(readPrevious).Ok);

        chosen = saved;
        Assert.True(bridge.PickCompiledGraphicsFolder(picker).Ok);
        Directory.Move(saved, saved + "-moved");
        var failed = bridge.Build(build);
        Assert.False(failed.Ok);
        Assert.Contains("no longer usable", failed.Error?.Message);
        Assert.True(bridge.ReadFile(readPrevious).Ok);
        var vciOnly = bridge.Build(RpcRequest.Create(
            "build",
            HostMethods.BuildVciSession,
            new
            {
                workspaceId,
                selected = new[] { "Overview" },
                excluded = Array.Empty<string>(),
                includeCompiledGraphics = false,
            }
        ));
        Assert.True(vciOnly.Ok, vciOnly.Error?.Message);
        Assert.False(bridge.ReadFile(readPrevious).Ok);
        bridge.ChangeLiveAttachment(Guid.NewGuid());
        Assert.False(bridge.PickCompiledGraphicsFolder(picker).Ok);
    }

    private static string[] ReadInventoryCodes(string directory) =>
        ReadCodes(directory, "reports/inventory.json");

    private static string[] ReadGraphicsCodes(string directory) =>
        ReadCodes(directory, GraphicsIndex.RelativePath);

    private static string[] ReadCodes(string directory, string relativePath)
    {
        using var json = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(directory, relativePath))
        );
        return json
            .RootElement.GetProperty("diagnostics")
            .EnumerateArray()
            .Select(issue => issue.GetProperty("code").GetString()!)
            .ToArray();
    }

    [Fact]
    public void WritesWholeDeviceGraphicsAndFreshnessToASelectionArchive()
    {
        var source = PrepareCompiledProject();
        var doc = VciSessionDocument.Read(Workspace);
        var options = new VciCompiledGraphicsOptions(source, _tool.CreateDecoder());
        Assert.Throws<ArgumentException>(() =>
            VciBundleArchive.WriteWithReport(
                doc,
                Path.Combine(source, "bad.deifinu"),
                ["Overview"],
                [],
                registry: null,
                options
            )
        );

        var archivePath = Path.Combine(_tool.Root, "session.deifinu");
        var result = VciBundleArchive.WriteWithReport(
            doc,
            archivePath,
            ["Overview"],
            [],
            registry: null,
            options
        );

        Assert.Equal(archivePath, result.Path);
        Assert.Equal(new VciGraphicsReport(3, 2, 1, 1, 2), result.Graphics);
        Assert.Empty(Directory.GetFiles(source, "*.xml", SearchOption.AllDirectories));
        using var archive = ZipFile.OpenRead(archivePath);
        using var manifest = JsonDocument.Parse(archive.GetEntry("bundle.json")!.Open());
        var contents = VciBundleAssertions.AssertProductManifest(manifest.RootElement);
        Assert.Single(contents.GetProperty("screens").EnumerateArray());
        Assert.Equal(GraphicsIndex.RelativePath, contents.GetProperty("graphics").GetString());
        Assert.False(contents.TryGetProperty("lists", out _));
        using var indexStream = archive.GetEntry(GraphicsIndex.RelativePath)!.Open();
        var index = JsonSerializer.Deserialize<GraphicsIndex>(
            indexStream,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
        )!;
        Assert.Equal("I/2", index.Source.Device);
        Assert.Contains(index.Diagnostics!, issue => issue.Code == "stale-compiled");
        Assert.DoesNotContain(index.Diagnostics!, issue => issue.Code == "unsaved-compile");
        Assert.Equal(
            new string?[] { null, "marker/blue", "marker:blue" },
            index.Graphics.Select(entry => entry.Name)
        );
        Assert.Equal("graphics/graphic-1.png", index.Graphics[0].File);
        Assert.Equal("graphics/marker-blue.png", index.Graphics[1].File);
        Assert.Equal(
            3,
            index
                .Graphics.Select(entry => entry.File)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Count()
        );
        foreach (var entry in index.Graphics)
        {
            using var png = archive.GetEntry(entry.File)!.Open();
            using var bytes = new MemoryStream();
            png.CopyTo(bytes);
            Assert.Equal(Convert.FromBase64String(Png), bytes.ToArray());
        }
    }

    [Theory]
    [InlineData(257, 3)]
    [InlineData(1289, 1)] // As compiled for a TH panel (2026-12-10).
    public void TheDevicesOwnGraphicCollectionJoinsNamesReferencesAndGraphicLists(
        int graphicCollection,
        int systemId
    )
    {
        var saved = PrepareCompiledProject(graphicCollection, systemId);
        Put(
            "project/IM/HMI/I/2/Saved/graphics/graphicListLibrary.rdf",
            ListLibrary(
                17,
                "<entry><flags>0</flags><value>1</value><refElementID>2</refElementID></entry>",
                dataType: "GraphicList",
                collection: 270,
                resourceCollection: graphicCollection
            )
        );

        var (_, report) = VciBundleArchive.WriteWithReport(
            VciSessionDocument.Read(Workspace),
            Path.Combine(_tool.Root, "device.deifinu"),
            ["Overview"],
            [],
            registry: null,
            new VciCompiledGraphicsOptions(saved, _tool.CreateDecoder())
        );

        // The 2020 fixture compile adds stale-compiled to both graphics and lists.
        Assert.Equal(
            new VciGraphicsReport(3, 2, 1, 1, 2) { Lists = new VciListsReport(0, 1, 1) },
            report
        );
    }

    [Fact]
    public void TextListsAloneJoinTranslationsByReference()
    {
        var saved = PrepareCompiledProject();
        File.Delete(Path.Combine(saved, "graphics", "imageLibrary_127.rdf"));
        Put(
            "project/IM/HMI/I/2/Saved/general/textListLibrary.rdf",
            ListLibrary(
                17,
                """
                <entry><flags>0</flags><value>5</value><refElementID>42</refElementID></entry>
                <entry><flags>1</flags><value>7</value><valueRange1>7</valueRange1><valueRange2>9</valueRange2><refElementID>41</refElementID></entry>
                <entry><flags>128</flags><refElementID>41</refElementID></entry>
                """
            )
        );
        Put("project/IM/HMI/I/2/Saved/general/textLibrary_2_1033.rdf", TextLibrary("Idle", "Open"));
        Put(
            "project/IM/HMI/I/2/Saved/general/textLibrary_2_1031.rdf",
            TextLibrary("Bereit", "Offen")
        );
        Put(
            "project/IM/HMI/I/2/Saved/general/textLibrary_137_1033.rdf",
            TextLibrary("wrong", "font")
        );

        var archivePath = Path.Combine(_tool.Root, "lists.deifinu");
        var doc = VciSessionDocument.Read(Workspace);
        VciBundleArchive.WriteWithReport(
            doc,
            archivePath,
            ["Overview"],
            [],
            registry: null,
            new VciCompiledGraphicsOptions(saved, _tool.CreateDecoder())
        );

        using var archive = ZipFile.OpenRead(archivePath);
        using var manifest = JsonDocument.Parse(archive.GetEntry("bundle.json")!.Open());
        var contents = VciBundleAssertions.AssertProductManifest(manifest.RootElement);
        Assert.Contains(
            "de-DE",
            manifest
                .RootElement.GetProperty("languages")
                .EnumerateArray()
                .Select(value => value.GetString())
        );
        Assert.False(contents.TryGetProperty("graphics", out _));
        Assert.Equal("lists/index.json", contents.GetProperty("lists").GetString());
        using var index = JsonDocument.Parse(archive.GetEntry("lists/index.json")!.Open());
        Assert.Equal("0.4", index.RootElement.GetProperty("schemaVersion").GetString());
        var list = index.RootElement.GetProperty("textLists").GetProperty("list-17");
        Assert.Equal(17, list.GetProperty("id").GetInt32());
        Assert.Equal(473, list.GetProperty("objectId").GetInt32());
        Assert.Equal("value", list.GetProperty("mode").GetString());
        var entries = list.GetProperty("entries");
        Assert.Equal(5, entries[0].GetProperty("value").GetInt32());
        Assert.Equal("Open", entries[0].GetProperty("text").GetProperty("en-US").GetString());
        Assert.Equal("Offen", entries[0].GetProperty("text").GetProperty("de-DE").GetString());
        Assert.False(entries[1].TryGetProperty("value", out _));
        Assert.Equal(7, entries[1].GetProperty("from").GetInt32());
        Assert.Equal(9, entries[1].GetProperty("to").GetInt32());
        Assert.Equal(
            "Idle",
            list.GetProperty("default").GetProperty("text").GetProperty("en-US").GetString()
        );
        using var inventory = JsonDocument.Parse(
            archive.GetEntry("reports/inventory.json")!.Open()
        );
        var categories = inventory.RootElement.GetProperty("resources").GetProperty("categories");
        var coverage = Assert.Single(categories.EnumerateArray(), category =>
            category.GetProperty("kind").GetString() == "Text lists"
        );
        Assert.Equal("included", coverage.GetProperty("status").GetString());
        Assert.Equal(1, coverage.GetProperty("count").GetInt32());
    }

    [Theory]
    [InlineData(1, "bit-number")]
    [InlineData(2, "bit")]
    public void CompiledBitModesAreReadForTextListsOnly(int rangeType, string expectedMode)
    {
        var saved = PrepareCompiledProject();
        Put(
            "project/IM/HMI/I/2/Saved/general/textListLibrary.rdf",
            ListLibrary(
                17,
                """
                <entry><flags>0</flags><value>0</value><refElementID>41</refElementID></entry>
                <entry><flags>0</flags><value>1</value><refElementID>42</refElementID></entry>
                <entry><flags>128</flags><refElementID>41</refElementID></entry>
                """,
                rangeType: rangeType
            )
        );
        Put("project/IM/HMI/I/2/Saved/general/textLibrary_2_1033.rdf", TextLibrary("Off", "On"));
        Put(
            "project/IM/HMI/I/2/Saved/graphics/graphicListLibrary.rdf",
            ListLibrary(
                18,
                "<entry><flags>0</flags><value>0</value><refElementID>2</refElementID></entry>",
                dataType: "GraphicList",
                collection: 270,
                resourceCollection: 257,
                rangeType: rangeType
            )
        );
        var archivePath = Path.Combine(_tool.Root, "bit-lists.deifinu");
        VciBundleArchive.WriteWithReport(
            VciSessionDocument.Read(Workspace),
            archivePath,
            ["Overview"],
            [],
            registry: null,
            new VciCompiledGraphicsOptions(saved, _tool.CreateDecoder())
        );

        using var archive = ZipFile.OpenRead(archivePath);
        using var indexStream = Assert
            .Single(archive.Entries, entry => entry.FullName == ResourceListsIndex.RelativePath)
            .Open();
        using var index = JsonDocument.Parse(indexStream);
        var list = index.RootElement.GetProperty("textLists").GetProperty("list-17");
        Assert.Equal(expectedMode, list.GetProperty("mode").GetString());
        var entries = list.GetProperty("entries");
        Assert.Equal(0, entries[0].GetProperty("value").GetInt32());
        Assert.Equal(1, entries[1].GetProperty("value").GetInt32());
        Assert.Equal("On", entries[1].GetProperty("text").GetProperty("en-US").GetString());
        Assert.Equal(
            "Off",
            list.GetProperty("default").GetProperty("text").GetProperty("en-US").GetString()
        );
        Assert.Empty(index.RootElement.GetProperty("graphicLists").EnumerateObject());

        using var inventory = JsonDocument.Parse(
            archive.GetEntry("reports/inventory.json")!.Open()
        );
        var unsupported = Assert.Single(
            inventory.RootElement.GetProperty("diagnostics").EnumerateArray(),
            issue => issue.GetProperty("code").GetString() == "list-mode-unsupported"
        );
        Assert.Contains("270:18", unsupported.GetProperty("message").GetString());
    }

    [Fact]
    public void DesktopPreviewsAndExportsCompiledGraphicsAndLists()
    {
        var source = PrepareCompiledProject();
        var archivePath = Path.Combine(_tool.Root, "desktop-compiled.deifinu");
        Put(
            "project/IM/HMI/I/2/Saved/graphics/graphicListLibrary.rdf",
            ListLibrary(
                17,
                """
                <entry><flags>0</flags><value>1</value><refElementID>2</refElementID></entry>
                <entry><flags>128</flags><refElementID>1</refElementID></entry>
                """,
                dataType: "GraphicList",
                collection: 270,
                resourceCollection: 257
            )
        );
        using var bridge = new HostBridge(
            "test",
            () => new DoctorResult(),
            () => Workspace,
            new VciDesktopOptions(
                () => null,
                () => null,
                () => archivePath,
                PickCompiledGraphicsFolder: () => source,
                CompiledGraphicsDecoder: _tool.CreateDecoder()
            )
        );
        var workspaceId = Call(bridge, HostMethods.PickVciWorkspace)
            .GetProperty("workspace")
            .GetProperty("workspaceId")
            .GetGuid();
        var selection = new
        {
            workspaceId,
            selected = new[] { "Overview" },
            excluded = Array.Empty<string>(),
            includeCompiledGraphics = true,
        };
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(bridge, HostMethods.BuildVciSession, selection).Error?.Code
        );
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(
                bridge,
                HostMethods.PickCompiledGraphicsFolder,
                new { workspaceId = Guid.NewGuid() }
            ).Error?.Code
        );
        Assert.Equal(
            source,
            Call(bridge, HostMethods.PickCompiledGraphicsFolder, new { workspaceId })
                .GetProperty("folder")
                .GetString()
        );

        var session = Call(bridge, HostMethods.BuildVciSession, selection);
        var sessionId = session.GetProperty("sessionId").GetGuid();
        var manifestFile = Call(
            bridge,
            HostMethods.ReadVciSessionFile,
            new { sessionId, path = "bundle.json" }
        );
        using var previewManifest = JsonDocument.Parse(
            manifestFile.GetProperty("content").GetString()!
        );
        var saved = Call(bridge, HostMethods.ExportVciSession, selection).GetProperty("archive");
        Assert.Equal(JsonValueKind.Null, saved.GetProperty("archiveSha256").ValueKind);
        using var archive = ZipFile.OpenRead(archivePath);
        using var exportManifest = JsonDocument.Parse(archive.GetEntry("bundle.json")!.Open());
        foreach (var manifest in new[] { previewManifest, exportManifest })
        {
            var contents = VciBundleAssertions.AssertProductManifest(manifest.RootElement);
            Assert.Equal(GraphicsIndex.RelativePath, contents.GetProperty("graphics").GetString());
            Assert.Equal(
                ResourceListsIndex.RelativePath,
                contents.GetProperty("lists").GetString()
            );
        }
        Assert.NotNull(archive.GetEntry(GraphicsIndex.RelativePath));
        Assert.NotNull(archive.GetEntry(ResourceListsIndex.RelativePath));

        var indexResult = Call(
            bridge,
            HostMethods.ReadVciSessionFile,
            new { sessionId, path = GraphicsIndex.RelativePath }
        );
        using var index = JsonDocument.Parse(indexResult.GetProperty("content").GetString()!);
        Assert.Equal(3, index.RootElement.GetProperty("graphics").GetArrayLength());

        var lists = Call(
            bridge,
            HostMethods.ReadVciSessionFile,
            new { sessionId, path = ResourceListsIndex.RelativePath }
        );
        using var listIndex = JsonDocument.Parse(lists.GetProperty("content").GetString()!);
        Assert.Equal("0.4", listIndex.RootElement.GetProperty("schemaVersion").GetString());
        var graphicList = listIndex
            .RootElement.GetProperty("graphicLists")
            .GetProperty("MarkerState");
        Assert.Equal(270, graphicList.GetProperty("objectId").GetInt32());
        Assert.Equal(
            "marker/blue",
            graphicList.GetProperty("entries")[0].GetProperty("graphic").GetString()
        );
        Assert.Equal(
            "graphic-1",
            graphicList.GetProperty("default").GetProperty("graphic").GetString()
        );

        const string graphicPath = "graphics/marker-blue.png";
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(
                bridge,
                HostMethods.ReadVciSessionFile,
                new { sessionId, path = graphicPath }
            ).Error?.Code
        );
        var graphic = Call(
            bridge,
            HostMethods.ReadVciSessionFile,
            new
            {
                sessionId,
                path = graphicPath,
                encoding = "base64",
            }
        );
        Assert.Equal(Png, graphic.GetProperty("content").GetString());
        Assert.Equal(
            ErrorCodes.InvalidRequest,
            Send(
                bridge,
                HostMethods.ReadVciSessionFile,
                new
                {
                    sessionId,
                    path = "graphics/../bundle.json",
                    encoding = "base64",
                }
            ).Error?.Code
        );

        File.WriteAllText(
            Path.Combine(source, "general", "ChromIdentification.rdf"),
            "<RDF xmlns='http://www.siemens.com/rdf'><broken>"
        );
        var unreadable = Send(bridge, HostMethods.BuildVciSession, selection);
        Assert.Equal(ErrorCodes.InvalidRequest, unreadable.Error?.Code);
        Assert.Contains(
            "compiled HMI catalog is unreadable",
            unreadable.Error!.Message,
            StringComparison.Ordinal
        );
    }

    private string Workspace => Path.Combine(_tool.Root, "workspace");

    private static JsonElement Call(HostBridge bridge, string method, object? parameters = null)
    {
        var response = Send(bridge, method, parameters);
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    private static RpcResponse Send(HostBridge bridge, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(
            bridge.Handle(
                AppOrigin.StartPage,
                ProtocolJson.SerializeLine(RpcRequest.Create("graphics-test", method, parameters))
            )!
        );

    [Fact]
    public void AnUnsavedCompileNextToSavedIsReportedButNotRead()
    {
        // TIA Portal leaves I/<n>/Context behind when it closes without saving (live-Openness Q58).
        var saved = PrepareCompiledProject();
        Put("project/IM/HMI/I/2/Context/general/ChromIdentification.rdf", "<RDF />");

        var issue = Assert.Single(UnsavedCompileIssues(saved), issue =>
            issue.Code == "unsaved-compile"
        );
        Assert.Contains("I/2", issue.Message);
        Assert.Contains("save the project in TIA Portal", issue.Message);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void AContextThatMatchesSavedIsNotReported(bool empty)
    {
        // Right after a compile with nothing changed, Context is Saved plus config.levelDelta (live-Openness Q63).
        var saved = PrepareCompiledProject();
        var context = Path.Combine(Path.GetDirectoryName(saved)!, "Context");
        Directory.CreateDirectory(context);
        if (!empty)
        {
            foreach (var file in Directory.EnumerateFiles(saved, "*", SearchOption.AllDirectories))
            {
                var copy = Path.Combine(context, Path.GetRelativePath(saved, file));
                Directory.CreateDirectory(Path.GetDirectoryName(copy)!);
                File.Copy(file, copy);
            }

            Put("project/IM/HMI/I/2/Context/config/config.levelDelta", "1");
        }

        Assert.DoesNotContain(UnsavedCompileIssues(saved), issue =>
            issue.Code == "unsaved-compile"
        );
    }

    [Fact]
    public void AContextFileMissingFromSavedIsReported()
    {
        var saved = PrepareCompiledProject();
        Put("project/IM/HMI/I/2/Context/deltas/deltalist", "6");

        Assert.Contains(UnsavedCompileIssues(saved), issue => issue.Code == "unsaved-compile");
    }

    private IReadOnlyList<GraphicsIndexDiagnostic> UnsavedCompileIssues(string saved)
    {
        var archivePath = Path.Combine(_tool.Root, $"unsaved-{Guid.NewGuid():N}.deifinu");

        VciBundleArchive.WriteWithReport(
            VciSessionDocument.Read(Workspace),
            archivePath,
            ["Overview"],
            [],
            registry: null,
            new VciCompiledGraphicsOptions(saved, _tool.CreateDecoder())
        );

        using var archive = ZipFile.OpenRead(archivePath);
        using var indexStream = archive.GetEntry(GraphicsIndex.RelativePath)!.Open();
        var index = JsonSerializer.Deserialize<GraphicsIndex>(
            indexStream,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
        )!;
        return index.Diagnostics ?? [];
    }

    [Fact]
    public void CompiledBundleRetainsMalformedSiblingDiagnosticWithoutJoiningIt()
    {
        const string malformed = "Demo/Hmi/Screens/Broken.screen.hmi.yml";
        var saved = PrepareCompiledProject();
        Put("workspace/" + malformed, "#Version: 2.0\nScreens: [");
        Put("workspace/Other/Device/Screens/Broken.screen.hmi.yml", "#Version: 2.0\nScreens: [");
        var session = VciSessionDocument.Read(Workspace);
        Assert.Contains(session.Diagnostics, issue =>
            issue.Path == malformed && issue.Code == "invalid-yaml"
        );
        var missing = Assert.Throws<ArgumentException>(() => session.Select([malformed], []));
        Assert.Contains(malformed, missing.Message);
        Assert.Contains("invalid", missing.Message, StringComparison.OrdinalIgnoreCase);
        var folder = Path.Combine(_tool.Root, "valid-bundle");
        session.Write(folder, ["Overview"], [], compiled: new(saved, _tool.CreateDecoder()));

        using var report = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(folder, "reports", "inventory.json"))
        );
        var sibling = Assert.Single(
            report.RootElement.GetProperty("diagnostics").EnumerateArray(),
            issue => issue.GetProperty("code").GetString() == "invalid-yaml"
        );
        Assert.Equal(malformed, sibling.GetProperty("path").GetString());
    }

    private string PrepareCompiledProject(int graphicCollection = 257, int systemId = 3)
    {
        WriteScreen("Overview", "marker/blue");
        WriteScreen("Other", "marker:blue");
        const string saved = "project/IM/HMI/I/2/Saved";
        Put(
            $"{saved}/general/ChromIdentification.rdf",
            $"""
            <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
              <subcatalog>
                <element><data xsi:type="ObjectMap"><objectId>1</objectId><objectTypeId>Screen,0x00060003</objectTypeId><objectName>Overview</objectName></data></element>
                <element><data xsi:type="ObjectMap"><objectId>2</objectId><objectTypeId>Screen,0x00060003</objectTypeId><objectName>Other</objectName></data></element>
                <element><data xsi:type="ObjectMap"><objectId>{graphicCollection}</objectId><objectTypeId>GraphicLibrary,0x00000052</objectTypeId><objectName>GraphicCollection</objectName></data></element>
                <element><data xsi:type="ElementMap"><chromTypeId>270</chromTypeId>
                  <element><elementId>17</elementId><name>MarkerState</name></element>
                </data></element>
              </subcatalog>
            </RDF>
            """
        );
        Put($"{saved}/config/CompileTimestamp.txt", "2020-01-01T00:00:00.0000000Z");
        Put($"{saved}/screens/screen_1.rdf", ScreenRdf(2, systemId, graphicCollection));
        Put($"{saved}/screens/screen_2.rdf", ScreenRdf(3, systemId, graphicCollection));
        Put(
            $"{saved}/graphics/imageLibrary_127.rdf",
            $"""
            <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
              <globalCatalog><subcatalog xsi:type="ResourceLibrary"><subcatalog xsi:type="GraphicResourceLibrary">
                {Resource(1, Png)}{Resource(2, Png)}{Resource(3, Png)}{Resource(4, "broken")}
              </subcatalog></subcatalog></globalCatalog>
            </RDF>
            """
        );
        return Path.GetFullPath(Path.Combine(_tool.Root, saved));
    }

    private void WriteScreen(string screen, string graphic) =>
        Put(
            $"workspace/Demo/Hmi/Screens/{screen}.screen.hmi.yml",
            $"""
            #Version: 2.0
            Screens:
              {screen}:
                ObjectType: HmiScreen
                Width: 100
                Height: 100
                Layers:
                  ItemsLayer:
                    ObjectType: HmiLayerPart
                    Items:
                      Marker:
                        ObjectType: HmiGraphicView
                        Graphic: GraphicCollection.{graphic}
            """
        );

    private static string ScreenRdf(int id, int systemId, int graphicCollection) =>
        FormattableString.Invariant(
            $"""
            <RDF xmlns="http://www.siemens.com/rdf">
              <screenItem><elementId>1</elementId>
                <property><id>Name,0x1</id><value>Marker</value></property>
                <property><id>Graphic,0x2</id><value><systemId>{systemId}</systemId><objectId>{graphicCollection}</objectId><elementId>{id}</elementId></value></property>
              </screenItem>
            </RDF>
            """
        );

    private static string Resource(int id, string bytes) =>
        FormattableString.Invariant(
            $"""
            <element xsi:type="BinaryResourceLibraryEntryContainerElement"><data xsi:type="BinaryResourceLibraryEntry">
              <elementID>{id}</elementID><format>PNG,5</format><resource xsi:type="xsd:base64Binary">{bytes}</resource>
            </data></element>
            """
        );

    private static string ListLibrary(
        int id,
        string entries,
        string dataType = "TextList",
        int collection = 473,
        int resourceCollection = 2,
        int rangeType = 0
    ) =>
        FormattableString.Invariant(
            $"""
            <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
              <subcatalog instanceID="{collection}">
                <element><data xsi:type="{dataType}">
                  <elementId>{id}</elementId><refObjectId>{resourceCollection}</refObjectId>
                  <name/><userId>0</userId><rangeType>{rangeType}</rangeType>{entries}
                </data></element>
              </subcatalog>
            </RDF>
            """
        );

    private static string TextLibrary(string idle, string open) => $"""
        <RDF xmlns="http://www.siemens.com/rdf" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
          <element><data xsi:type="TextResourceLibraryEntry"><elementID>41</elementID><text>{idle}</text><static>0</static></data></element>
          <element><data xsi:type="TextResourceLibraryEntry"><elementID>42</elementID><text>{open}</text><static>0</static></data></element>
        </RDF>
        """;

    private void Put(string relativePath, string content)
    {
        var path = Path.Combine(_tool.Root, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, content);
    }

    public void Dispose() => _tool.Dispose();
}
