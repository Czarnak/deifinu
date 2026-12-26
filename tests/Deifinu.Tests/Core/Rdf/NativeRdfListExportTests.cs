using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;
using static Deifinu.Tests.Core.Rdf.RdfListFixture;

namespace Deifinu.Tests.Core.Rdf;

public sealed class NativeRdfListExportTests : IDisposable
{
    private const string ScreenPath = "Station/Hmi/Screens/Overview.screen.hmi.yml";
    private const string DecoyPath = "Station/Hmi/Text lists/Values.hmi.yml";
    private const string Decoy = """
        TextLists:
          list-17:
            Id: 17
            Entries:
              Zero:
                Value: 0
                Text: From editable YAML
        """;
    private const string TextScreen = """
        #Version: 2.0
        Screens:
          Overview:
            ObjectType: HmiScreen
            Width: 100
            Height: 100
            Layers:
              Main:
                ObjectType: HmiLayerPart
                Items:
                  State:
                    ObjectType: HmiTextField
                    Dynamics:
                      Text:
                        ObjectType: HmiResourceListDynamic
                        ResourceList: list-17
                        Tag: State
        """;
    private const string GraphicItem = """

                  Marker:
                    ObjectType: HmiGraphicView
                    Dynamics:
                      Graphic:
                        ObjectType: HmiResourceListDynamic
                        ResourceList: list-18
                        Tag: State
        """;

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory(
        "deifinu-native-lists-"
    );

    private string Workspace => Path.Combine(_root.FullName, "workspace");
    private string Project => Path.Combine(_root.FullName, "project", "Plant.ap21_1");
    private string Saved => Path.Combine(_root.FullName, "project", "IM", "HMI", "I", "2", "Saved");
    private VciCompiledGraphicsOptions Compiled => new(Saved) { ConfirmUnverified = true };

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void PreviewRechecksInputsWhenAReaderDelaysTheDirectoryMove(bool changed)
    {
        if (!OperatingSystem.IsWindows())
            return;

        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        var document = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_root.FullName, "viewer");
        FileStream? reader = null;
        var checkedAgain = false;
        var options = Compiled with
        {
            VerifySelectedInput = _ =>
            {
                var stage = _root.GetDirectories(".deifinu-*").SingleOrDefault();
                if (stage is null)
                    return Task.CompletedTask;
                Assert.False(Directory.Exists(output));
                if (reader is null)
                    reader = File.OpenRead(Path.Combine(stage.FullName, "bundle.json"));
                else
                {
                    reader.Dispose();
                    checkedAgain = true;
                    if (changed)
                        throw new InvalidDataException("Selection changed during retry.");
                }
                return Task.CompletedTask;
            },
        };
        try
        {
            VciSessionBundle Preview() =>
                document.WritePreview(output, ["Overview"], [], null, options, allowIncomplete: false);
            if (changed)
            {
                Assert.Throws<InvalidDataException>(Preview);
                Assert.False(Directory.Exists(output));
            }
            else
            {
                Assert.Equal(output, Preview().DirectoryPath);
                Assert.True(File.Exists(Path.Combine(output, "bundle.json")));
            }
            Assert.True(checkedAgain);
            Assert.Empty(_root.GetDirectories(".deifinu-*"));
        }
        finally
        {
            reader?.Dispose();
        }
    }

    [Theory]
    [InlineData(true, true)]
    [InlineData(false, true)]
    [InlineData(false, false)]
    public void CompetingOutputOrLateCancellationPreventsViewerPublication(bool zip, bool cancel)
    {
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        using var stop = new CancellationTokenSource();
        var document = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_root.FullName, zip ? "viewer.deifinu" : "viewer");
        var marker = Path.Combine(output, "external.txt");
        var injected = false;
        var options = Compiled with
        {
            CancellationToken = stop.Token,
            VerifySelectedInput = _ =>
            {
                var stage = _root.GetDirectories(".deifinu-*").SingleOrDefault();
                if (injected || stage is null ||
                    !File.Exists(Path.Combine(stage.FullName, zip ? "archive.tmp" : "bundle.json")))
                    return Task.CompletedTask;
                injected = true;
                Assert.False(Path.Exists(output));
                if (cancel)
                    stop.Cancel();
                else
                {
                    Directory.CreateDirectory(output);
                    File.WriteAllText(marker, "preserve");
                }
                return Task.CompletedTask;
            },
        };

        void Publish()
        {
            if (zip)
                VciBundleArchive.WriteWithReceipt(document, output, ["Overview"], [], null, options, stop.Token);
            else
                document.WritePreview(output, ["Overview"], [], null, options, allowIncomplete: false);
        }

        if (cancel)
        {
            Assert.ThrowsAny<OperationCanceledException>(Publish);
            Assert.False(Path.Exists(output));
        }
        else
        {
            Assert.ThrowsAny<IOException>(Publish);
            Assert.Equal("preserve", File.ReadAllText(marker));
            Assert.Equal(marker, Assert.Single(Directory.GetFileSystemEntries(output)));
        }
        Assert.True(injected);
        Assert.Empty(_root.GetDirectories(".deifinu-*"));
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    [InlineData(null)]
    public void ZipPublishesOnlyWhenThePrivatePayloadCanBeReleased(int? releaseOnAttempt)
    {
        if (releaseOnAttempt != 1 && !OperatingSystem.IsWindows())
            return;
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        var document = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_root.FullName, "inspection.deifinu");
        FileStream? reader = null;
        var attempts = 0;
        var options = Compiled with
        {
            VerifySelectedInput = _ =>
            {
                var stage = Assert.Single(_root.GetDirectories(".deifinu-archive-*"));
                var manifest = stage.GetFiles("bundle.json", SearchOption.AllDirectories).SingleOrDefault();
                if (manifest is null)
                    return Task.CompletedTask;

                if (reader is null)
                {
                    // A concurrent reader allows compression but can block a directory rename on Windows.
                    reader = File.OpenRead(manifest.FullName);
                }
                else
                {
                    Assert.Equal(reader.Name, manifest.FullName);
                    attempts++;
                    if (attempts == releaseOnAttempt)
                        reader.Dispose();
                    Assert.False(File.Exists(output));
                }
                return Task.CompletedTask;
            },
        };
        try
        {
            if (releaseOnAttempt is null)
            {
                Assert.ThrowsAny<IOException>(() =>
                    VciBundleArchive.WriteWithReceipt(document, output, ["Overview"], [], null, options)
                );
                Assert.True(attempts > 1);
                Assert.False(File.Exists(output));
                return;
            }
            var receipt = VciBundleArchive.WriteWithReceipt(document, output, ["Overview"], [], null, options);
            Assert.Equal(releaseOnAttempt, attempts);
            Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(output))), receipt.ArchiveSha256);
            Assert.Empty(_root.GetDirectories(".deifinu-archive-*"));
        }
        finally
        {
            reader?.Dispose();
        }
    }

    [Fact]
    public void ZipPreservesACompetingDestinationCreatedDuringFinalVerification()
    {
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        var document = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_root.FullName, "inspection.deifinu");
        var options = Compiled with
        {
            VerifySelectedInput = _ =>
            {
                if (_root.EnumerateFiles("archive.tmp", SearchOption.AllDirectories).Any())
                    File.WriteAllText(output, "keep this file");
                return Task.CompletedTask;
            },
        };

        Assert.Throws<IOException>(() =>
            VciBundleArchive.WriteWithReport(document, output, ["Overview"], [], null, options)
        );
        Assert.Equal("keep this file", File.ReadAllText(output));
        Assert.Empty(_root.GetDirectories(".deifinu-archive-*"));
    }

    [Fact]
    public void ExportsAListOnlyFolderAndZipWithNoImageLibrary()
    {
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        Put(Workspace, DecoyPath, Decoy);
        var document = VciSessionDocument.Read(Workspace);
        var folder = Path.Combine(_root.FullName, "bundle");
        var zip = Path.Combine(_root.FullName, "bundle.deifinu");

        var bundle = document.Write(folder, ["Overview"], [], compiled: Compiled);
        VciBundleArchive.WriteWithReport(document, zip, ["Overview"], [], null, Compiled);

        Assert.False(bundle.Incomplete);
        Assert.Contains(ResourceListsIndex.RelativePath, bundle.Entries);
        Assert.DoesNotContain(GraphicsIndex.RelativePath, bundle.Entries);
        using var archive = ZipFile.OpenRead(zip);
        Assert.Null(archive.GetEntry(GraphicsIndex.RelativePath));
        using var zipped = archive.GetEntry(ResourceListsIndex.RelativePath)!.Open();
        using var unzipped = File.OpenRead(Path.Combine(folder, ResourceListsIndex.RelativePath));
        AssertTextList(zipped);
        AssertTextList(unzipped);
    }

    [Fact]
    public void CompiledBundleRetainsOnlyTheSelectedDeviceMalformedSiblingDiagnostic()
    {
        const string malformed = "Station/Hmi/Screens/Broken.screen.hmi.yml";
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        Put(Workspace, malformed, "#Version: 2.0\nScreens: [");
        Put(Workspace, "Other/Device/Screens/Broken.screen.hmi.yml", "#Version: 2.0\nScreens: [");

        var document = VciSessionDocument.Read(Workspace);
        Assert.Contains(document.Diagnostics, issue =>
            issue.Path == malformed && issue.Code == "invalid-yaml"
        );
        var missing = Assert.Throws<ArgumentException>(() => document.Select([malformed], []));
        Assert.Contains(malformed, missing.Message);
        Assert.Contains("invalid", missing.Message, StringComparison.OrdinalIgnoreCase);

        var folder = Path.Combine(_root.FullName, "valid-bundle");
        Assert.False(document.Write(folder, ["Overview"], [], compiled: Compiled).Incomplete);
        using var report = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(folder, "reports", "inventory.json"))
        );
        var sibling = Assert.Single(
            report.RootElement.GetProperty("diagnostics").EnumerateArray(),
            issue => issue.GetProperty("code").GetString() == "invalid-yaml"
        );
        Assert.Equal(malformed, sibling.GetProperty("path").GetString());
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public void CompiledBundleReportsUnsavedChangesWithoutReadingContextAsSaved(
        bool copySavedCatalog,
        bool addContextOnlyFile
    )
    {
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        var context = Path.Join(Path.GetDirectoryName(Saved), "Context");
        Put(context, "config/config.levelDelta", "ignored delta");
        if (copySavedCatalog)
        {
            var catalog = Path.Combine(context, RdfIdentification.CatalogPath);
            Directory.CreateDirectory(Path.GetDirectoryName(catalog)!);
            File.Copy(Path.Combine(Saved, RdfIdentification.CatalogPath), catalog);
        }
        if (addContextOnlyFile)
            Put(context, "config/context-only.rdf", "not a saved resource");

        var folder = Path.Combine(_root.FullName, "bundle");
        var document = VciSessionDocument.Read(Workspace);
        Assert.False(document.Write(folder, ["Overview"], [], compiled: Compiled).Incomplete);
        using var report = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(folder, "reports", "inventory.json"))
        );
        Assert.Equal(
            addContextOnlyFile,
            report.RootElement.GetProperty("diagnostics").EnumerateArray().Any(
                issue => issue.GetProperty("code").GetString() == "unsaved-compile"
            )
        );
        using var lists = File.OpenRead(Path.Combine(folder, ResourceListsIndex.RelativePath));
        AssertTextList(lists);
    }

    [Fact]
    public async Task PublishesExactNestedLinksAndChildOnlyListsInFolderAndZip()
    {
        PrepareSaved();
        Put(Workspace, ScreenPath, """
            #Version: 2.0
            Screens:
              Overview:
                ObjectType: HmiScreen
                Width: 100
                Height: 100
                Layers:
                  Main:
                    ObjectType: HmiLayerPart
                    Items:
                      First:
                        ObjectType: HmiFaceplateContainer
                        ContainedType: Outer_V_1_0
                      Second:
                        ObjectType: HmiFaceplateContainer
                        ContainedType: Outer_V_1_0
            """);
        var (outer, inner) = NestedDefinitions();
        var capture = new FaceplateCapture([outer, inner], []);
        var registryPath = Path.Combine(_root.FullName, "registry");
        var registry = FaceplateRegistry.Open(registryPath);
        var export = await NativeRdfGraphics.ProbeAsync(Saved);
        var evidence = Evidence(capture, export, registry);
        registry.Register(capture, registry.Review(capture, evidence).Token, dependencies: evidence);

        var folder = Path.Combine(_root.FullName, "bundle");
        var zip = Path.Combine(_root.FullName, "bundle.deifinu");
        var document = VciSessionDocument.Read(Workspace);
        Assert.False(document.Write(folder, ["Overview"], [], registry, Compiled).Incomplete);
        VciBundleArchive.WriteWithReport(document, zip, ["Overview"], [], registry, Compiled);
        using var archive = ZipFile.OpenRead(zip);
        using var folderManifest = File.OpenRead(Path.Combine(folder, "bundle.json"));
        using var zipManifest = archive.GetEntry("bundle.json")!.Open();
        var innerPath = CheckManifest(folderManifest);
        Assert.Equal(innerPath, CheckManifest(zipManifest));
        Assert.Equal(inner.Files[0].Content.ToArray(), File.ReadAllBytes(Path.Combine(folder, innerPath)));
        Assert.NotNull(archive.GetEntry(innerPath));
        using var zippedLists = archive.GetEntry(ResourceListsIndex.RelativePath)!.Open();
        AssertTextList(zippedLists);

        var fixture = new RdfListFixture(Saved);
        fixture.WriteTexts(2, 1033, [(42u, "Changed"), (43u, "Default")]);
        var updatedExport = await NativeRdfGraphics.ProbeAsync(Saved);
        var updatedFolder = Path.Combine(_root.FullName, "updated");
        Assert.Throws<VciIncompleteSelectionException>(() =>
            document.Write(updatedFolder, ["Overview"], [], registry, Compiled)
        );
        var updatedEvidence = Evidence(capture, updatedExport, registry);
        registry.Register(capture, registry.Review(capture, updatedEvidence).Token, dependencies: updatedEvidence);
        registry = FaceplateRegistry.Open(registryPath);
        Assert.False(document.Write(updatedFolder, ["Overview"], [], registry, Compiled).Incomplete);
        Assert.Equal(2, registry.Entries.Count);
        Assert.Equal(2, registry.GetDependencyEvidence(inner.ContentHash).Count);
        using var changed = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(updatedFolder, ResourceListsIndex.RelativePath)));
        Assert.Equal("Changed", changed.RootElement.GetProperty("textLists").GetProperty("list-17")
            .GetProperty("entries")[0].GetProperty("text").GetProperty("en-US").GetString());

        string CheckManifest(Stream stream)
        {
            using var manifest = JsonDocument.Parse(stream);
            Assert.Equal("0.6", manifest.RootElement.GetProperty("schemaVersion").GetString());
            var faces = manifest.RootElement.GetProperty("contents").GetProperty("faceplates");
            Assert.Equal(2, faces.GetArrayLength());
            var child = Assert.Single(faces[0].GetProperty("children").EnumerateArray());
            Assert.Equal("2", child.GetProperty("itemId").GetString());
            Assert.Equal(inner.ContentHash, child.GetProperty("contentHash").GetString());
            Assert.Equal(inner.ContainedType, child.GetProperty("containedType").GetString());
            Assert.Equal(faces[1].GetProperty("path").GetString(), child.GetProperty("path").GetString());
            return child.GetProperty("path").GetString()!;
        }
    }

    private static FaceplateDependencyEvidence[] Evidence(
        FaceplateCapture capture,
        CompiledGraphicsExport export,
        FaceplateRegistry registry
    )
    {
        var dependencies = new NativeRdfDependencies.Capture(export, capture.Entries, registry);
        return capture.Entries.Select(entry =>
        {
            Assert.Empty(dependencies.Check(entry, out var requirements, out var catalog));
            return FaceplateDependencyReuse.Capture(entry.ContentHash, catalog, requirements)!;
        }).ToArray();
    }

    private static (FaceplateEntry Outer, FaceplateEntry Inner) NestedDefinitions() =>
        (
            FaceplatePackage.Create("""
                {"type":"Outer","version":"1.0","compiledName":"Outer_V_1_0","screenItems":[
                  {"elementId":2,"type":"HmiFaceplateContainer","properties":{"ContainedType":"Inner_V_1_0"}}
                ]}
                """u8.ToArray(), new Dictionary<string, ReadOnlyMemory<byte>>()),
            FaceplatePackage.Create("""
                {"type":"Inner","version":"1.0","compiledName":"Inner_V_1_0","screenItems":[
                  {"elementId":3,"type":"HmiSymbolicIOField","properties":{"ResourceList":{"objectId":417,"elementId":17}}}
                ]}
                """u8.ToArray(), new Dictionary<string, ReadOnlyMemory<byte>>())
        );

    [Theory]
    [InlineData("unsupported-image-locale", 7, false)]
    [InlineData("invalid-graphic", 7, true)]
    [InlineData("unsupported-graphic", 7, false)]
    [InlineData("unsupported-image-locale", 8, true)]
    public async Task ExcludedNamedImageKeepsItsIdentity(string exclusion, int unnamedId, bool reverse)
    {
        PrepareSaved();
        File.WriteAllBytes(
            Path.Combine(Saved, RdfIdentification.CatalogPath),
            NativeRdfSelectionTests.Catalog("graphic-7", 9)
        );
        var imageFolder = Directory.CreateDirectory(Path.Combine(Saved, "graphics")).FullName;
        var unnamed = """<svg xmlns="http://www.w3.org/2000/svg" width="7" height="1"/>"""u8.ToArray();
        var named = """<svg xmlns="http://www.w3.org/2000/svg" width="9" height="1"/>"""u8.ToArray();
        (int Id, uint Format, byte[] Payload)[] entries =
        [
            (unnamedId, 6, unnamed),
            (9, exclusion == "unsupported-graphic" ? 99u : 6u, exclusion == "invalid-graphic" ? [0] : named),
        ];
        if (reverse)
            Array.Reverse(entries);
        File.WriteAllBytes(
            Path.Combine(imageFolder, "imageLibrary_127.rdf"),
            RdfGraphicsLibraryTests.Fixture(127, entries, collectionId: 8)
        );
        if (exclusion == "unsupported-image-locale")
            File.WriteAllBytes(
                Path.Combine(imageFolder, "imageLibrary_1045.rdf"),
                RdfGraphicsLibraryTests.Fixture(1045, [(9, 6, named)], collectionId: 8)
            );

        new RdfListFixture(Saved).WriteLists(
            RdfListKind.Graphic,
            (453, [List(18, 8, 0, Entry(128, 9)), List(19, 8, 0, Entry(128, (uint)unnamedId))])
        );
        var export = await NativeRdfGraphics.ProbeAsync(Saved);
        var retained = Assert.Single(export.Assets);
        Assert.Equal(unnamed, retained.Data);
        Assert.Equal(unnamedId, retained.Entry.Id);
        Assert.Null(retained.Entry.Name);
        Assert.Contains(export.Index.Diagnostics!, diagnostic =>
            diagnostic is { Id: 9, Name: "graphic-7" } && diagnostic.Code == exclusion
        );
        var lists = new CompiledListLookup(export.Lists);
        Assert.Null(lists.Find(CompiledListKind.Graphic, 453, 18));
        Assert.Equal(unnamedId == 7, lists.Find(CompiledListKind.Graphic, 453, 19) is null);
    }

    [Fact]
    public void UnsupportedLocalizedImageBlocksOnlySelectionsThatUseIt()
    {
        PrepareSaved();
        var imageFolder = Path.Combine(Saved, "graphics");
        Directory.CreateDirectory(imageFolder);
        var svg = """<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"""u8.ToArray();
        File.WriteAllBytes(
            Path.Combine(imageFolder, "imageLibrary_127.rdf"),
            RdfGraphicsLibraryTests.Fixture(127, [(7, 6, svg), (9, 6, svg)], collectionId: 8)
        );
        File.WriteAllBytes(
            Path.Combine(imageFolder, "imageLibrary_1045.rdf"),
            RdfGraphicsLibraryTests.Fixture(1045, [(7, 6, svg)], collectionId: 8)
        );
        new RdfListFixture(Saved).WriteLists(
            RdfListKind.Graphic,
            (453, [List(18, 8, 0, Entry(128, 7))])
        );
        Put(Workspace, ScreenPath, TextScreen);
        var complete = VciSessionDocument
            .Read(Workspace)
            .Write(Path.Combine(_root.FullName, "text-only"), ["Overview"], [], compiled: Compiled);
        Assert.False(complete.Incomplete);
        Assert.Equal(1, complete.Graphics?.Written);

        Put(Workspace, ScreenPath, TextScreen + GraphicItem);
        var selected = VciSessionDocument.Read(Workspace);
        var output = Path.Combine(_root.FullName, "complete-with-graphic");
        Assert.Throws<VciIncompleteSelectionException>(() =>
            selected.Write(output, ["Overview"], [], compiled: Compiled)
        );
        Assert.False(Directory.Exists(output));
    }

    [Fact]
    public void OnlyAnExplicitPreviewKeepsAvailableListsWhenARequiredGraphicIsMissing()
    {
        PrepareSaved();
        Put(Workspace, ScreenPath, TextScreen);
        var complete = VciSessionDocument.Read(Workspace);
        var publishedZip = Path.Combine(_root.FullName, "complete.deifinu");
        var publishedFolder = Path.Combine(_root.FullName, "complete");
        VciBundleArchive.WriteWithReport(complete, publishedZip, ["Overview"], [], null, Compiled);
        complete.Write(publishedFolder, ["Overview"], [], compiled: Compiled);
        var priorZip = File.ReadAllBytes(publishedZip);
        var publishedLists = Path.Combine(publishedFolder, ResourceListsIndex.RelativePath);
        var priorList = File.ReadAllBytes(publishedLists);

        new RdfListFixture(Saved).WriteLists(
            RdfListKind.Graphic,
            (453, [List(18, 8, 0, Entry(128, 99))])
        );
        Put(Workspace, ScreenPath, TextScreen + GraphicItem);
        var document = VciSessionDocument.Read(Workspace);
        var folder = Path.Combine(_root.FullName, "rejected");
        var zip = Path.Combine(_root.FullName, "rejected.deifinu");
        var preview = Path.Combine(_root.FullName, "preview");

        Assert.Throws<VciIncompleteSelectionException>(() =>
            document.Write(folder, ["Overview"], [], compiled: Compiled)
        );
        Assert.Throws<VciIncompleteSelectionException>(() =>
            VciBundleArchive.WriteWithReport(document, zip, ["Overview"], [], null, Compiled)
        );
        Assert.Throws<VciIncompleteSelectionException>(() =>
            document.WritePreview(preview, ["Overview"], [], null, Compiled, allowIncomplete: false)
        );
        Assert.False(Directory.Exists(folder));
        Assert.False(File.Exists(zip));
        Assert.False(Directory.Exists(preview));
        Assert.Throws<IOException>(() =>
            document.Write(publishedFolder, ["Overview"], [], compiled: Compiled)
        );
        Assert.Throws<IOException>(() =>
            VciBundleArchive.WriteWithReport(
                document,
                publishedZip,
                ["Overview"],
                [],
                null,
                Compiled
            )
        );
        Assert.Equal(priorZip, File.ReadAllBytes(publishedZip));
        Assert.Equal(priorList, File.ReadAllBytes(publishedLists));

        var partial = document.WritePreview(
            preview,
            ["Overview"],
            [],
            null,
            Compiled,
            allowIncomplete: true
        );
        Assert.True(partial.Incomplete);
        Assert.Contains(partial.RequiredGaps, gap =>
            gap.Message.Contains("list-18", StringComparison.Ordinal)
        );
        using var inventory = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(preview, "reports", "inventory.json"))
        );
        Assert.True(inventory.RootElement.GetProperty("incomplete").GetBoolean());
        using var index = File.OpenRead(Path.Combine(preview, ResourceListsIndex.RelativePath));
        AssertTextList(index);
    }

    [Fact]
    public void ConsentDoesNotAllowPreviewOfAnInvalidSavedRoot()
    {
        PrepareSaved();
        Put(Saved, RdfIdentification.CatalogPath, "invalid identification catalog");
        Put(Workspace, ScreenPath, TextScreen);
        var document = VciSessionDocument.Read(Workspace);
        var preview = Path.Combine(_root.FullName, "preview");

        Assert.Throws<InvalidDataException>(() =>
            document.WritePreview(preview, ["Overview"], [], null, Compiled, allowIncomplete: true)
        );

        Assert.False(Directory.Exists(preview));
    }

    [Fact]
    public void AnUnrelatedBrokenImageLibraryLeavesAListOnlySelectionComplete()
    {
        PrepareSaved();
        Put(Saved, "graphics/imageLibrary_127.rdf", "unreadable image library");
        Put(Workspace, ScreenPath, TextScreen);
        var document = VciSessionDocument.Read(Workspace);
        var folder = Path.Combine(_root.FullName, "bundle");

        var bundle = document.Write(folder, ["Overview"], [], compiled: Compiled);

        Assert.False(bundle.Incomplete);
        using var inventory = JsonDocument.Parse(
            File.ReadAllBytes(Path.Combine(folder, "reports", "inventory.json"))
        );
        Assert.Contains(inventory.RootElement.GetProperty("diagnostics").EnumerateArray(), item =>
            item.GetProperty("code").GetString() == "graphic-library-unavailable"
        );
        using var index = File.OpenRead(Path.Combine(folder, ResourceListsIndex.RelativePath));
        AssertTextList(index);
    }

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

    private void PrepareSaved()
    {
        Put(Path.GetDirectoryName(Project)!, Path.GetFileName(Project), "");
        var catalog = Path.Combine(Saved, RdfIdentification.CatalogPath);
        Directory.CreateDirectory(Path.GetDirectoryName(catalog)!);
        File.WriteAllBytes(catalog, NativeRdfSelectionTests.Catalog("Marker"));
        Put(
            Saved,
            RdfIdentification.DownloadTaskPath,
            """
            <DownloadTask>
              <ProjectInfo ProjectId="f43ea021-53ad-47e0-8d06-9daeb4af2a0f" ESProjectName="Plant"
                ESDeviceName="Hmi" DeviceType="Synthetic PC" DeviceVersion="21.1.0.0" />
            </DownloadTask>
            """
        );
        var fixture = new RdfListFixture(Saved);
        fixture.WriteLists(
            RdfListKind.Text,
            (417, [List(17, 2, 0, Entry(0, 42, 0), Entry(128, 43))])
        );
        fixture.WriteTexts(2, 1033, [(42u, "Ready"), (43u, "Default")]);
        fixture.WriteTexts(2, 1045, [(42u, "Gotowe"), (43u, "")]);
    }

    private static void AssertTextList(Stream input)
    {
        using var index = JsonDocument.Parse(input);
        Assert.Empty(index.RootElement.GetProperty("graphicLists").EnumerateObject());
        var list = index.RootElement.GetProperty("textLists").GetProperty("list-17");
        Assert.Equal(417, list.GetProperty("objectId").GetInt32());
        var exact = list.GetProperty("entries")[0].GetProperty("text");
        var fallback = list.GetProperty("default").GetProperty("text");
        Assert.Equal("Ready", exact.GetProperty("en-US").GetString());
        Assert.Equal("Gotowe", exact.GetProperty("pl-PL").GetString());
        Assert.Equal("", fallback.GetProperty("pl-PL").GetString());
    }

    private static void Put(string root, string relative, string text)
    {
        var path = Path.Combine(root, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, text);
    }

    public void Dispose() => _root.Delete(recursive: true);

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
