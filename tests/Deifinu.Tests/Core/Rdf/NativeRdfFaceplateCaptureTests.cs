using System.IO.Compression;
using System.Text;
using System.Text.Json;
using Deifinu.Cli;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class NativeRdfFaceplateCaptureTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("deifinu-faceplate-stage-").FullName;

    [Fact]
    public async Task CliReportsWarningsDuringInspectionRegistrationAndListing()
    {
        const string token = "Gauge_V_1_0";
        var saved = await CreateMixedCapture(token);
        var registry = Path.Combine(_root, "registry");
        using var workers = new ScriptedWorkerFactory(FakeWorkerBehavior.Real);
        using var output = new StringWriter();
        using var error = new StringWriter();
        var app = new CliApp(
            () => new(), workers, output, error,
            workspaces: new TemporaryWorkspaceStore(Path.Combine(_root, "temp"))
        );
        Assert.Equal(1, await app.RunAsync(["faceplates", "inspect", registry, saved]));
        Assert.Contains("faceplate_18.rdf", error.ToString());
        Assert.Contains("rdf-tag-quality", error.ToString());
        Assert.False(Directory.Exists(registry));
        output.GetStringBuilder().Clear();
        error.GetStringBuilder().Clear();
        Assert.Equal(0, await app.RunAsync(["faceplates", "inspect", registry, saved, "--type", token, "--json"]));
        using var inspection = JsonDocument.Parse(output.ToString());
        var review = inspection.RootElement.GetProperty("review");
        Assert.Equal(2, review.GetProperty("diagnostics").GetArrayLength());
        Assert.Equal("", error.ToString());
        Assert.Equal(0, await app.RunAsync([
            "faceplates", "register", registry, saved,
            "--review", review.GetProperty("token").GetString()!, "--type", token,
        ]));
        Assert.Contains("rdf-bidirectional-write", error.ToString());
        output.GetStringBuilder().Clear();
        Assert.Equal(0, await app.RunAsync(["faceplates", "list", registry, "--json"]));
        using var listing = JsonDocument.Parse(output.ToString());
        var entry = Assert.Single(listing.RootElement.GetProperty("entries").EnumerateArray());
        Assert.Equal(2, entry.GetProperty("warnings").GetArrayLength());
    }

    private async Task<string> CreateMixedCapture(string token)
    {
        var saved = Path.Combine(_root, "project", "IM", "HMI", "I", "0", "Saved");
        var catalog = Directory.CreateDirectory(Path.Combine(saved, "general")).FullName;
        var definitions = Directory.CreateDirectory(Path.Combine(saved, "faceplates")).FullName;
        await File.WriteAllBytesAsync(
            Path.Combine(catalog, "ChromIdentification.rdf"),
            NativeRdfSelectionTests.Catalog("Marker", (17, token), (18, "Missing_V_1_0"))
        );
        await File.WriteAllBytesAsync(
            Path.Combine(definitions, "faceplate_17.rdf"),
            Fixture(17, token, withBehavior: true, binding: TagBinding())
        );
        return saved;
    }

    [Fact]
    public async Task ReviewsKnownSimulationWarningsButBlocksMixedOrStaleCaptures()
    {
        const string token = "Gauge_V_1_0";
        var saved = await CreateMixedCapture(token);
        var directory = Path.Combine(_root, "registry");
        var registry = FaceplateRegistry.Open(directory);
        var full = await NativeRdfFaceplateCapture.StageAsync(saved, CancellationToken.None);
        var fullReview = registry.Review(full.Capture, full.Dependencies);
        Assert.Single(fullReview.Definitions);
        Assert.Contains(fullReview.Diagnostics, issue => issue.Path == "faceplate_18.rdf");
        Assert.Throws<InvalidDataException>(() =>
            registry.Register(full.Capture, fullReview.Token, dependencies: full.Dependencies)
        );
        Assert.False(Directory.Exists(directory));

        var scoped = await NativeRdfFaceplateCapture.StageAsync(saved, CancellationToken.None, token);
        var review = registry.Review(scoped.Capture, scoped.Dependencies, token);
        Assert.Equal(2, review.Diagnostics.Count);
        using var wire = JsonDocument.Parse(ProtocolJson.Serialize(review));
        var warnings = wire.RootElement.GetProperty("diagnostics").EnumerateArray().ToArray();
        Assert.All(warnings, issue =>
        {
            Assert.Equal("warning", issue.GetProperty("severity").GetString());
            Assert.Equal(token, issue.GetProperty("containedType").GetString());
        });
        Assert.Equal(
            ["rdf-bidirectional-write", "rdf-tag-quality"],
            warnings.Select(issue => issue.GetProperty("code").GetString())
        );
        var changed = new FaceplateCapture(scoped.Capture.Entries, [review.Diagnostics[0]]);
        Assert.Throws<InvalidDataException>(() =>
            registry.Register(changed, review.Token, dependencies: scoped.Dependencies, selectedType: token)
        );
        var warning = review.Diagnostics[0];
        foreach (var blocking in new[]
        {
            new FaceplateDiagnostic(warning.Path, warning.Message),
            warning with { Code = "rdf-new-warning" },
            warning with { Severity = FaceplateDiagnosticSeverity.Error },
        })
        {
            var rejected = new FaceplateCapture(scoped.Capture.Entries, [blocking]);
            Assert.Throws<InvalidDataException>(() => registry.Register(rejected, registry.Review(rejected).Token));
        }
        var result = registry.Register(
            scoped.Capture, review.Token, dependencies: scoped.Dependencies, selectedType: token
        );
        Assert.Equal(1, result.Added);
        Assert.Equal(review.Diagnostics, result.Diagnostics);
        var reopened = FaceplateRegistry.Open(directory);
        var stored = Assert.Single(reopened.Entries);
        Assert.Equal(token, stored.ContainedType);
        Assert.Equal(review.Diagnostics, stored.Warnings);
        var index = Path.Combine(directory, "catalog.json");
        var original = File.ReadAllText(index);
        var retry = reopened.Review(scoped.Capture, scoped.Dependencies, token);
        var repeated = reopened.Register(
            scoped.Capture, retry.Token, dependencies: scoped.Dependencies, selectedType: token
        );
        Assert.Equal(0, repeated.Added);
        Assert.Equal(1, repeated.Existing);
        Assert.Equal(original, File.ReadAllText(index));
        File.WriteAllText(index, original.Replace("rdf-tag-quality", "rdf-unknown", StringComparison.Ordinal));
        Assert.Throws<IOException>(() => FaceplateRegistry.Open(directory));
    }

    [Fact]
    public async Task DuplicateSourceTokensAreRejectedBeforeReadingTheirDefinitions()
    {
        const string token = "Gauge_V_1_0";
        var saved = await CreateMixedCapture(token);
        await File.WriteAllBytesAsync(
            Path.Combine(saved, "general", "ChromIdentification.rdf"),
            NativeRdfSelectionTests.Catalog("Marker", (17, token), (18, token))
        );

        // ID 17 has a valid definition and ID 18 is missing. Both must fail at identity.
        var stage = await NativeRdfFaceplateCapture.StageAsync(saved, default, token);
        Assert.Empty(stage.Capture.Entries);
        Assert.Empty(stage.Dependencies);
        Assert.Equal(["faceplate_17.rdf", "faceplate_18.rdf"], stage.Capture.Diagnostics.Select(d => d.Path));
        Assert.All(stage.Capture.Diagnostics, issue =>
        {
            Assert.Equal("rdf-faceplate-identity", issue.Code);
            Assert.Equal(token, issue.ContainedType);
        });
    }

    [Fact]
    public async Task RestagingUsesNewDefinitionsAndRefusesStaleOrCanceledRegistration()
    {
        const string token = "Gauge_V_1_0";
        var saved = await CreateMixedCapture(token);
        var registryPath = Path.Combine(_root, "registry");
        var registry = FaceplateRegistry.Open(registryPath);
        var first = await NativeRdfFaceplateCapture.StageAsync(saved, default, token);
        var prior = registry.Review(first.Capture, first.Dependencies, token);
        Assert.Equal(2, prior.Diagnostics.Count);

        await File.WriteAllBytesAsync(Path.Combine(saved, "faceplates", "faceplate_17.rdf"), Fixture(17, token));
        using var canceled = new CancellationTokenSource();
        canceled.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            NativeRdfFaceplateCapture.StageAsync(saved, canceled.Token, token));

        var next = await NativeRdfFaceplateCapture.StageAsync(saved, default, token);
        var current = registry.Review(next.Capture, next.Dependencies, token);
        Assert.Empty(current.Diagnostics);
        Assert.Empty(Assert.Single(next.Capture.Entries).Warnings);
        Assert.Equal(2, Assert.Single(first.Capture.Entries).Warnings.Count);
        Assert.NotEqual(Assert.Single(first.Dependencies).DefinitionHash, Assert.Single(next.Dependencies).DefinitionHash);
        Assert.NotEqual(prior.Token, current.Token);
        Assert.Throws<InvalidDataException>(() =>
            registry.Register(next.Capture, prior.Token, dependencies: next.Dependencies, selectedType: token));
        Assert.ThrowsAny<OperationCanceledException>(() =>
            registry.Register(next.Capture, current.Token, dependencies: next.Dependencies,
                cancellationToken: canceled.Token, selectedType: token));
        Assert.Empty(FaceplateRegistry.Open(registryPath).Entries);
        Assert.False(File.Exists(Path.Combine(registryPath, "catalog.json")));
    }

    [Fact]
    public async Task BundlePlansUseTheRegistrySnapshotForTheirOwnOperation()
    {
        const string token = "Gauge_V_1_0";
        var saved = await CreateMixedCapture(token);
        await File.WriteAllBytesAsync(
            Path.Combine(saved, "faceplates", "faceplate_17.rdf"), Fixture(17, token, withBehavior: true));
        var lists = new RdfListFixture(saved);
        lists.WriteLists(RdfListKind.Text, (417, [RdfListFixture.List(17, 2, 0,
            RdfListFixture.Entry(0, 42, 0), RdfListFixture.Entry(128, 43))]));
        lists.WriteTexts(2, 1033, [(42u, "Ready"), (43u, "Default")]);
        var path = Path.Combine(_root, "registry");
        var reader = FaceplateRegistry.Open(path);
        var writer = FaceplateRegistry.Open(path);
        var source = new VciSourceReader().Read("""
            #Version: 2.0
            Screens:
              Overview:
                Layers:
                  Main:
                    Items:
                      Gauge:
                        ObjectType: HmiFaceplateContainer
                        ContainedType: Gauge_V_1_0
            """u8.ToArray(), "Device/Screens/Overview.screen.hmi.yml", []);
        var screen = new VciScreenPackage("Device", source, null, null, null, null);
        var original = await NativeRdfFaceplateCapture.StageAsync(saved, default, token);
        Register(original);
        var oldExport = await LoadBundleResources();
        Assert.Empty(oldExport.RequiredGaps);
        var first = NativeRdfDependencies.ResolveForBundle([screen], [screen], oldExport, reader);
        Assert.Empty(first.Gaps);
        var entry = Assert.Single(first.Faceplates.Entries);
        var requirement = Assert.Single(first.Faceplates.Requirements(entry));
        Assert.Equal(new(FaceplateDependencyKind.TextList, ObjectId: 417, ElementId: 17), requirement);

        lists.WriteTexts(2, 1033, [(42u, "Changed"), (43u, "Default")]);
        await Assert.ThrowsAsync<InvalidDataException>(() => oldExport.VerifyInputs!(default));
        var updated = await NativeRdfFaceplateCapture.StageAsync(saved, default, token);
        var oldEvidence = Assert.Single(original.Dependencies);
        var newEvidence = Assert.Single(updated.Dependencies);
        Assert.Equal(oldEvidence.DefinitionHash, newEvidence.DefinitionHash);
        Assert.NotEqual(oldEvidence.SourceSnapshot, newEvidence.SourceSnapshot);
        Assert.NotEqual(Assert.Single(oldEvidence.Dependencies).Sha256, Assert.Single(newEvidence.Dependencies).Sha256);

        var newExport = await LoadBundleResources();
        var stale = NativeRdfDependencies.ResolveForBundle([screen], [screen], newExport, reader);
        Assert.Equal("faceplate-dependency-recapture", Assert.Single(stale.Gaps).Code);
        Register(updated);
        var refreshed = NativeRdfDependencies.ResolveForBundle([screen], [screen], newExport, reader);
        Assert.Empty(refreshed.Gaps);
        Assert.Equal(entry.ContentHash, Assert.Single(refreshed.Faceplates.Entries).ContentHash);
        Assert.Empty(first.Gaps);
        Assert.Equal("faceplate-dependency-recapture", Assert.Single(stale.Gaps).Code);
        Assert.Equal(2, reader.GetDependencyEvidence(entry.ContentHash).Count);

        Task<CompiledGraphicsExport> LoadBundleResources() => NativeRdfGraphics.ReadAsync(
            new VciCompiledGraphicsOptions(saved) { ConfirmUnverified = true },
            [screen], [screen], ["Overview"], null, null, reader, default);

        void Register(NativeRdfFaceplateStage stage)
        {
            var review = writer.Review(stage.Capture, stage.Dependencies, token);
            Assert.Empty(review.Diagnostics);
            writer.Register(stage.Capture, review.Token, dependencies: stage.Dependencies, selectedType: token);
        }
    }

    [Fact]
    public async Task StagesSelectedTypeAndNestedChildWithoutConverterOrRegistryWrites()
    {
        var saved = Path.Combine(_root, "project", "IM", "HMI", "I", "0", "Saved");
        var catalog = Directory.CreateDirectory(Path.Combine(saved, "general")).FullName;
        var definitions = Directory.CreateDirectory(Path.Combine(saved, "faceplates")).FullName;
        await File.WriteAllBytesAsync(
            Path.Combine(catalog, "ChromIdentification.rdf"),
            NativeRdfSelectionTests.Catalog(
                "Marker",
                (17, "Outer_V_1_0"),
                (18, "Inner_V_1_1"),
                (19, "Unrelated_V_1_0")
            )
        );
        await File.WriteAllBytesAsync(Path.Combine(definitions, "faceplate_17.rdf"), Fixture(17, "Outer_V_1_0", 18));
        await File.WriteAllBytesAsync(Path.Combine(definitions, "faceplate_18.rdf"), Fixture(18, "Inner_V_1_1", withBehavior: true));
        var resources = new RdfListFixture(saved);
        resources.WriteLists(RdfListKind.Text, (417, [
            RdfListFixture.List(17, 2, 0, RdfListFixture.Entry(0, 42, 0), RdfListFixture.Entry(128, 43)),
        ]));
        resources.WriteTexts(2, 1033, [(42u, "Ready"), (43u, "Default")]);
        var registryDirectory = Path.Combine(_root, "registry");
        var registry = FaceplateRegistry.Open(registryDirectory);

        var staged = await NativeRdfFaceplateCapture.StageAsync(saved, CancellationToken.None, "Outer_V_1_0");

        Assert.Empty(staged.Capture.Diagnostics);
        Assert.Equal(["Outer_V_1_0", "Inner_V_1_1"], staged.Capture.Entries.Select(entry => entry.ContainedType));
        Assert.All(staged.Capture.Entries, entry => Assert.Single(entry.Files));
        using var outer = JsonDocument.Parse(staged.Capture.Entries[0].Files[0].Content);
        Assert.Equal(
            "Inner_V_1_1",
            outer.RootElement.GetProperty("screenItems")[0].GetProperty("properties").GetProperty("ContainedType").GetString()
        );
        Assert.Empty(registry.Entries);
        Assert.False(Directory.Exists(registryDirectory));
        var review = registry.Review(staged.Capture, staged.Dependencies);
        Assert.Empty(review.Diagnostics);
        registry.Register(staged.Capture, review.Token, dependencies: staged.Dependencies);
        var reopened = FaceplateRegistry.Open(registryDirectory);
        Assert.Equal(2, reopened.Entries.Count);
        Assert.Equal(2, staged.Dependencies.Count);
        Assert.All(reopened.Entries, entry => Assert.Single(reopened.GetDependencyEvidence(entry.ContentHash)));
        var inner = staged.Capture.Entries[1];
        using var innerDefinition = JsonDocument.Parse(inner.Files[0].Content);
        var label = innerDefinition.RootElement.GetProperty("screenItems")[0];
        Assert.Equal("Tapped", label.GetProperty("events")[0].GetProperty("eventId").GetString());
        Assert.Equal("export function Tapped() {\n return 1;\n}", label.GetProperty("events")[0].GetProperty("script").GetString());
        Assert.Contains(staged.Dependencies.Single(item => item.DefinitionHash == inner.ContentHash).Dependencies,
            item => item.Reference is { Kind: FaceplateDependencyKind.TextList, ObjectId: 417, ElementId: 17 });
        CheckPublication(saved, reopened, inner);

        var incomplete = await NativeRdfFaceplateCapture.StageAsync(saved, CancellationToken.None);
        Assert.Contains(incomplete.Capture.Diagnostics, issue => issue.Path == "faceplate_19.rdf");
    }

    private void CheckPublication(string saved, FaceplateRegistry registry, FaceplateEntry inner)
    {
        var workspace = Path.Combine(_root, "workspace");
        var screens = Directory.CreateDirectory(Path.Combine(workspace, "Station", "Hmi", "Screens"));
        File.WriteAllText(Path.Combine(screens.FullName, "Overview.screen.hmi.yml"), """
            #Version: 2.0
            Screens:
              Overview:
                ObjectType: HmiScreen
                Width: 240
                Height: 120
                Layers:
                  Main:
                    ObjectType: HmiLayerPart
                    Items:
                      Station:
                        ObjectType: HmiFaceplateContainer
                        ContainedType: Outer_V_1_0
            """);
        var document = VciSessionDocument.Read(workspace);
        var options = new VciCompiledGraphicsOptions(saved) { ConfirmUnverified = true };
        var folder = Path.Combine(_root, "bundle");
        var zip = Path.Combine(_root, "bundle.deifinu");
        Assert.False(document.Write(folder, ["Overview"], [], registry, options).Incomplete);
        VciBundleArchive.WriteWithReport(document, zip, ["Overview"], [], registry, options);
        using var archive = ZipFile.OpenRead(zip);
        using var manifest = JsonDocument.Parse(archive.GetEntry("bundle.json")!.Open());
        var faceplates = manifest.RootElement.GetProperty("contents").GetProperty("faceplates");
        var child = Assert.Single(faceplates[0].GetProperty("children").EnumerateArray());
        Assert.Equal(inner.ContentHash, child.GetProperty("contentHash").GetString());
        var childPath = child.GetProperty("path").GetString()!;
        Assert.NotNull(archive.GetEntry(childPath));
        Assert.Equal(inner.Files[0].Content.ToArray(), File.ReadAllBytes(Path.Combine(folder, childPath)));
        using var lists = JsonDocument.Parse(archive.GetEntry("lists/index.json")!.Open());
        Assert.Equal("Default", lists.RootElement.GetProperty("textLists").GetProperty("list-17")
            .GetProperty("default").GetProperty("text").GetProperty("en-US").GetString());
    }

    private static byte[] Fixture(
        uint id, string name, uint? child = null, bool withBehavior = false, byte[]? binding = null
    )
    {
        var items = Bytes(writer =>
        {
            writer.Write(child.HasValue || withBehavior ? 2 : 1);
            writer.Write(20001u);
            writer.Write((byte)0);
            writer.Write(0u);
            writer.Write(3);
            WriteName(writer, name);
            WriteSize(writer, 4, 240);
            WriteSize(writer, 5, 120);
            if (child is { } childId)
            {
                writer.Write(100004u);
                writer.Write((byte)0);
                writer.Write(5u);
                writer.Write(2);
                WriteName(writer, "Child");
                writer.Write(7049u);
                writer.Write((byte)26);
                writer.Write((byte)3);
                writer.Write(1u);
                writer.Write(childId);
                writer.Write((byte)0);
            }
            if (withBehavior)
            {
                writer.Write(10013u);
                writer.Write((byte)0);
                writer.Write(6u);
                writer.Write(1);
                WriteName(writer, "Label");
            }
        });
        var zero = new byte[4];
        var screenChildren = new List<(uint Kind, uint Layout, byte[] Payload)>
        {
            (274u, 0x06000010u, items),
            (275u, 0x0b000010u, binding ?? (withBehavior ? ListBinding() : zero)),
            (288u, 0x06000010u, zero),
            (293u, 0x04000010u, zero),
        };
        if (withBehavior)
            screenChildren.AddRange(Behavior());
        const uint rootOffset = 37 + 4 + 3 * 12;
        var screenHeader = 16u + 4u + (uint)screenChildren.Count * 12;
        var screenPayload = screenChildren.Sum(record => 16 + record.Payload.Length);
        var interfaceOffset = rootOffset + screenHeader + (uint)screenPayload;
        return Bytes(writer =>
        {
            writer.Write(Convert.FromHexString("52444600150002010a090000000300000023000000"));
            writer.Write(0x01010000u | (16u + rootOffset - 37u));
            writer.Write(screenHeader + (uint)screenPayload + 44u);
            writer.Write(0ul);
            writer.Write(3u);
            Key(writer, 273, id, rootOffset);
            Key(writer, 321, 0, interfaceOffset);
            Key(writer, 322, 0, interfaceOffset + 24);
            Key(writer, 0x01010000u | screenHeader, (uint)screenPayload, 273);
            writer.Write(id);
            writer.Write(screenChildren.Count);
            var offset = rootOffset + screenHeader;
            foreach (var (kind, _, bytes) in screenChildren)
            {
                Key(writer, kind, 0, offset);
                offset += 16 + (uint)bytes.Length;
            }
            foreach (var (kind, layout, bytes) in screenChildren)
                Record(writer, kind, layout, bytes);
            Record(writer, 321, 0x02000010, new byte[8]);
            Record(writer, 322, 0x01000010, zero);
        });
    }

    private static (uint Kind, uint Layout, byte[] Payload)[] Behavior() =>
    [
        (336, 0x02000010, Bytes(writer =>
        {
            writer.Write(1u);
            writer.Write(0u);
            writer.Write((byte)0);
            writer.Write(31u);
            writer.Write("State");
            writer.Write((byte)3);
            writer.Write(false);
            writer.Write((byte)0);
        })),
        (276, 0x03000010, Bytes(writer =>
        {
            writer.Write(1u);
            writer.Write(6u);
            writer.Write(0u);
            writer.Write((byte)0);
            writer.Write(1003u);
            writer.Write("");
            writer.Write((byte)1);
            WriteReference(writer, uint.MaxValue, 73, 2);
        })),
        (277, 0x01000010, Bytes(writer =>
        {
            writer.Write(1u);
            writer.Write(73u);
            writer.Write("Handler");
            writer.Write((byte)1);
            writer.Write("");
            writer.Write(1u);
            writer.Write(2u);
            writer.Write("Tapped");
            writer.Write((byte)1);
            writer.Write("export function Tapped() {\r\n return 1;\r\n}");
            writer.Write(0u);
            writer.Write(0u);
        })),
    ];

    private static byte[] TagBinding() => Bytes(writer =>
    {
        writer.Write(1u);
        writer.Write(6u);
        writer.Write(12u);
        writer.Write((byte)0);
        writer.Write((byte)1);
        writer.Write((byte)1);
        WriteReference(writer, uint.MaxValue, 31, 1);
        writer.Write(true);
        writer.Write(true);
        writer.Write((byte)1);
        writer.Write((byte)1);
        writer.Write(uint.MaxValue);
    });

    private static byte[] ListBinding() => Bytes(writer =>
    {
        writer.Write(1u);
        writer.Write(6u);
        writer.Write(205u);
        writer.Write((byte)0);
        writer.Write((byte)3);
        WriteReference(writer, 3, 417, 17);
        WriteReference(writer, uint.MaxValue, 31, 1);
        writer.Write((byte)1);
        writer.Write(uint.MaxValue);
    });

    private static void WriteReference(BinaryWriter writer, uint system, uint owner, uint element)
    {
        writer.Write((byte)7);
        writer.Write(system);
        writer.Write(owner);
        writer.Write(element);
    }

    private static void WriteName(BinaryWriter writer, string name)
    {
        writer.Write(2u);
        writer.Write((byte)14);
        writer.Write(name);
        writer.Write((byte)0);
    }

    private static void WriteSize(BinaryWriter writer, uint property, uint size)
    {
        writer.Write(property);
        writer.Write((byte)8);
        writer.Write(size);
        writer.Write((byte)0);
    }

    private static void Record(BinaryWriter writer, uint kind, uint layout, byte[] payload)
    {
        Key(writer, layout, (uint)payload.Length, kind);
        writer.Write(0u);
        writer.Write(payload);
    }

    private static void Key(BinaryWriter writer, uint first, uint second, uint third)
    {
        writer.Write(first);
        writer.Write(second);
        writer.Write(third);
    }

    private static byte[] Bytes(Action<BinaryWriter> write)
    {
        using var stream = new MemoryStream();
        using var writer = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true);
        write(writer);
        return stream.ToArray();
    }

    public void Dispose() => Directory.Delete(_root, recursive: true);
}
