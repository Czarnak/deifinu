using System.Text;
using Deifinu.Core.Faceplates;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class FaceplateRegistryTests : IDisposable
{
    private const string Token = "DemoValve_V_1_0";
    private const string VersionGuid = "d9b544ea-2d78-4cd7-a7d2-4eb52bd33f71";
    private const string Definition = """
        {
          "type": "DemoValve",
          "version": "1.0",
          "compiledName": "DemoValve_V_1_0",
          "source": "decoded-capture-a",
          "screenItems": [{"Graphic": {"graphic": "graphics/symbol.png"}, "left": 7}]
        }
        """;
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("deifinu-registry-");

    [Fact]
    public void ImportsAndReopensAnExactVersionWithOriginalDefinitionAndReferencedFiles()
    {
        var capturePath = Capture("input", Definition, [1, 2, 3]);
        var catalogPath = Path.Combine(_temp.FullName, "example registry");
        var capture = FaceplateCapture.Read(capturePath);
        Assert.Empty(capture.Diagnostics);
        var input = Assert.Single(capture.Entries);
        Assert.Equal(new Guid(VersionGuid), input.VersionGuid);
        Assert.Equal(
            ["definition.json", "decoded.xml", "graphics/symbol.png"],
            input.Files.Select(file => file.RelativePath).ToArray()
        );

        var registry = FaceplateRegistry.Open(catalogPath);
        Assert.False(Directory.Exists(catalogPath));
        Assert.Equal("example registry", registry.Name);
        Assert.Equal(1, registry.Import(capture).Added);
        Assert.Equal(1, registry.Import(capture).Existing);
        var reopened = FaceplateRegistry.Open(catalogPath);
        var resolution = reopened.Resolve(Token);
        Assert.Equal(FaceplateResolutionStatus.Resolved, resolution.Status);
        var entry = Assert.IsType<FaceplateEntry>(resolution.Entry);
        Assert.Equal(input.ContentHash, entry.ContentHash);
        Assert.Equal(input.VersionGuid, entry.VersionGuid);
        Assert.Equal(input.Files[0].Content.ToArray(), entry.Files[0].Content.ToArray());
        Assert.Equal(new byte[] { 1, 2, 3 }, entry.Files[2].Content.ToArray());
        Assert.Equal(FaceplateResolutionStatus.Missing, reopened.Resolve("DemoValve_V_1_1").Status);
        Assert.Equal(FaceplateResolutionStatus.Missing, reopened.Resolve("demovalve_V_1_0").Status);
    }

    [Fact]
    public void CanonicalHashIgnoresPropertyOrderAndProvenanceButDetectsAssetConflicts()
    {
        const string reordered = """
            {"screenItems":[{"left":7,"Graphic":{"graphic":"graphics/symbol.png"}}],
            "compiledName":"DemoValve_V_1_0","version":"1.0","type":"DemoValve","source":"decoded-capture-b"}
            """;
        var first = FaceplateCapture.Read(Capture("first", Definition, [1, 2, 3]));
        var reorderedSame = FaceplateCapture.Read(Capture("reordered", reordered, [1, 2, 3]));
        var different = FaceplateCapture.Read(Capture("different", reordered, [1, 2, 4]));
        var firstHash = Assert.Single(first.Entries).ContentHash;
        var differentHash = Assert.Single(different.Entries).ContentHash;
        Assert.Equal(firstHash, Assert.Single(reorderedSame.Entries).ContentHash);
        Assert.NotEqual(firstHash, differentHash);

        var catalogPath = Path.Combine(_temp.FullName, "registry");
        var registry = FaceplateRegistry.Open(catalogPath);
        registry.Import(first);
        Assert.Equal(1, registry.Import(reorderedSame).Existing);
        Assert.Equal(1, registry.Import(different).Conflicts);
        var conflict = registry.Resolve(Token);
        Assert.Equal(FaceplateResolutionStatus.Conflict, conflict.Status);
        Assert.Null(conflict.Entry);
        Assert.Equal(2, conflict.Candidates.Count);
        Assert.Throws<ArgumentException>(() => registry.Select(Token, new string('0', 64)));
        registry.Select(Token, differentHash);
        var preferred = FaceplateRegistry.Open(catalogPath).Resolve(Token);
        Assert.Equal(FaceplateResolutionStatus.Resolved, preferred.Status);
        Assert.Equal(differentHash, preferred.Entry?.ContentHash);
        Assert.Equal(2, preferred.Candidates.Count);
    }

    [Fact]
    public void ReportsMissingGraphicsAndRejectsGraphicPathsOutsideTheVersion()
    {
        var partial = FaceplateCapture.Read(Capture("partial", Definition, null));
        Assert.Equal(["graphics/symbol.png"], Assert.Single(partial.Entries).MissingGraphics);
        Assert.Single(partial.Diagnostics);
        var invalid = FaceplateCapture.Read(
            Capture(
                "invalid",
                Definition.Replace("graphics/symbol.png", "graphics/../../symbol.png"),
                null
            )
        );
        Assert.Empty(invalid.Entries);
        Assert.Single(invalid.Diagnostics);
    }

    [Fact]
    public void ImportsSingletonAndArrayScriptFieldsWithoutRewritingTheDefinition()
    {
        const string definition = """
            {
              "type": "DemoValve",
              "version": "1.0",
              "compiledName": "DemoValve_V_1_0",
              "faceplate": {"events": {"eventName": null, "eventId": "Loaded", "script": "return 1;"}},
              "screenItems": [{"events": [{"eventId": "Down", "eventHandler": {"elementId": 5}}]}],
              "scriptModules": [
                {},
                {"objectID": 2, "scripts": {"elementID": 5, "functionName": "Press", "code": "return 1;"}},
                {"name": "Events", "scripts": [{"elementID": 9, "code": "return 2;"}], "extension": true}
              ]
            }
            """;
        var path = Capture("typed", definition, null);
        var capture = FaceplateCapture.Read(path);
        Assert.Empty(capture.Diagnostics);
        var entry = Assert.Single(capture.Entries);
        var raw = Assert.Single(entry.Files, file => file.RelativePath == "definition.json");
        Assert.Equal(
            File.ReadAllBytes(Path.Combine(path, "DemoValve", "v1.0", "DemoValve.json")),
            raw.Content.ToArray()
        );
    }

    [Theory]
    [InlineData("\"screenItems\": {}", "screenItems")]
    [InlineData("\"screenItems\": [{\"elementId\": 1.5}]", "screenItems[0].elementId")]
    [InlineData("\"faceplate\": {\"dynamics\": {\"Text\": []}}", "faceplate.dynamics.Text")]
    [InlineData("\"faceplate\": {\"parts\": [true]}", "faceplate.parts[0]")]
    [InlineData("\"interface\": [{\"name\": 7}]", "interface[0].name")]
    [InlineData("\"localTags\": [{\"dataType\": false}]", "localTags[0].dataType")]
    [InlineData("\"scriptModules\": [null]", "scriptModules[0]")]
    [InlineData("\"scriptModules\": [{\"objectID\": 1.5}]", "scriptModules[0].objectID")]
    [InlineData("\"scriptModules\": [{\"scripts\": {\"code\": 4}}]", "scriptModules[0].scripts.code")]
    [InlineData("\"scriptModules\": [{\"scripts\": [false]}]", "scriptModules[0].scripts[0]")]
    [InlineData("\"faceplate\": {\"events\": false}", "faceplate.events")]
    [InlineData(
        "\"screenItems\": [{\"events\": [{\"eventName\": 9}]}]",
        "screenItems[0].events[0].eventName"
    )]
    public void MixedCaptureImportsOnlyDefinitionsTheViewerCanRead(string property, string field)
    {
        var capturePath = Capture("mixed", Definition, [1, 2, 3]);
        var invalid = Directory.CreateDirectory(Path.Combine(capturePath, "DemoValve", "v1.1"));
        File.WriteAllText(
            Path.Combine(invalid.FullName, "DemoValve.json"),
            $$"""{"type":"DemoValve","version":"1.1","compiledName":"DemoValve_V_1_1",{{property}}}"""
        );

        var capture = FaceplateCapture.Read(capturePath);
        Assert.Equal(Token, Assert.Single(capture.Entries).ContainedType);
        var diagnostic = Assert.Single(capture.Diagnostics);
        Assert.Equal("DemoValve/v1.1", diagnostic.Path);
        Assert.Contains(field, diagnostic.Message);
        var registry = FaceplateRegistry.Open(Path.Combine(_temp.FullName, "registry"));
        Assert.Equal(1, registry.Import(capture).Added);
        Assert.Equal(FaceplateResolutionStatus.Missing, registry.Resolve("DemoValve_V_1_1").Status);
    }

    [Fact]
    public void RefusesToOpenARegistryWithTamperedContent()
    {
        var registryPath = Path.Combine(_temp.FullName, "registry");
        var capture = FaceplateCapture.Read(Capture("input", Definition, [1, 2, 3]));
        var registry = FaceplateRegistry.Open(registryPath);
        registry.Import(capture);
        var entry = Assert.Single(registry.Entries);
        var asset = Path.Combine(
            registryPath,
            "entries",
            entry.ContentHash,
            "graphics",
            "symbol.png"
        );
        File.WriteAllBytes(asset, [3, 2, 1]);

        Assert.Throws<IOException>(() => FaceplateRegistry.Open(registryPath));
    }


    [Fact]
    public void ReviewedRegistrationRequiresAChoiceAndRejectsChangedRegistryOrCapture()
    {
        var initial = FaceplateCapture.Read(Capture("initial", Definition, [1]));
        var conflict = FaceplateCapture.Read(Capture("alternative", Definition, [2]));
        var registryPath = Path.Combine(_temp.FullName, "review");
        var registry = FaceplateRegistry.Open(registryPath);
        var firstReview = registry.Review(initial);
        Assert.False(Directory.Exists(registryPath));
        registry.Register(initial, firstReview.Token);

        var review = registry.Review(conflict);
        var candidate = Assert.Single(review.Definitions);
        Assert.True(candidate.RequiresSelection);
        Assert.Equal(2, candidate.CandidateHashes.Count);
        Assert.Throws<InvalidDataException>(() => registry.Register(conflict, review.Token));
        Assert.Single(FaceplateRegistry.Open(registryPath).Entries);

        var initialHash = Assert.Single(initial.Entries).ContentHash;
        FaceplateRegistry.Open(registryPath).Select(Token, initialHash);
        Assert.Throws<InvalidDataException>(() => registry.Register(conflict, review.Token));
        var updatedReview = registry.Review(conflict);
        var changed = FaceplateCapture.Read(Capture("changed", Definition, [3]));
        Assert.Throws<InvalidDataException>(() => registry.Register(changed, updatedReview.Token));

        var choices = new Dictionary<string, string> { [Token] = candidate.ContentHash };
        Assert.Equal(1, registry.Register(conflict, updatedReview.Token, choices).Added);
        Assert.Equal(candidate.ContentHash, FaceplateRegistry.Open(registryPath).Resolve(Token).Entry?.ContentHash);
    }

    [Fact]
    public void ReviewTokenMatchesTheRegistryDirectoryAndSelectedScope()
    {
        var capture = FaceplateCapture.Read(Capture("input", Definition, [1]));
        var selectedType = Assert.Single(capture.Entries).ContainedType;
        var registry = FaceplateRegistry.Open(Path.Combine(_temp.FullName, "original"));
        var otherRegistry = FaceplateRegistry.Open(Path.Combine(_temp.FullName, "other"));
        var review = registry.Review(capture, selectedType: selectedType);

        Assert.Throws<InvalidDataException>(() => registry.Register(capture, review.Token));
        Assert.Throws<InvalidDataException>(() =>
            otherRegistry.Register(capture, review.Token, selectedType: selectedType)
        );
        Assert.Empty(registry.Entries);
        Assert.Empty(otherRegistry.Entries);
        Assert.Equal(1, registry.Register(capture, review.Token, selectedType: selectedType).Added);
    }

    [Fact]
    public void RecaptureAddsSnapshotEvidenceWithoutChangingTheDefinitionOrSelection()
    {
        var initial = FaceplateCapture.Read(Capture("initial", Definition, [1]));
        var hash = Assert.Single(initial.Entries).ContentHash;
        var source = new FaceplateDependencyReference(FaceplateDependencyKind.TextList, ElementId: 8);
        var a = new FaceplateDependencyEvidence(hash, "saved-a", [new(source, new('a', 64))]);
        var b = new FaceplateDependencyEvidence(hash, "saved-b", [new(source, new('b', 64))]);
        var registryPath = Path.Combine(_temp.FullName, "recapture");
        var registry = FaceplateRegistry.Open(registryPath);
        registry.Register(initial, registry.Review(initial, [a]).Token, dependencies: [a]);
        registry.Select(Token, hash);

        var review = registry.Review(initial, [b]);
        var candidate = Assert.Single(review.Definitions);
        Assert.Equal(hash, candidate.SelectedHash);
        Assert.False(candidate.RequiresSelection);
        using var canceled = new CancellationTokenSource();
        canceled.Cancel();
        Assert.Throws<OperationCanceledException>(() =>
            registry.Register(initial, review.Token, dependencies: [b], cancellationToken: canceled.Token)
        );

        // Model termination after staging a metadata-only recapture. The active index
        // and original dependency proof remain usable until the next successful commit.
        var transaction = Directory.CreateDirectory(Path.Combine(registryPath, ".registry-transaction"));
        var recaptured = registry.Snapshot() with { Evidence = [a, b] };
        File.WriteAllBytes(Path.Combine(transaction.FullName, "catalog.json"), FaceplateRegistryStore.IndexBytes(recaptured));
        File.WriteAllText(Path.Combine(transaction.FullName, "created.json"), "[]");
        var interrupted = FaceplateRegistry.Open(registryPath);
        Assert.Single(interrupted.GetDependencyEvidence(hash, "saved-a"));
        Assert.Empty(interrupted.GetDependencyEvidence(hash, "saved-b"));

        Assert.Equal(1, registry.Register(initial, review.Token, dependencies: [b]).Existing);
        var reopened = FaceplateRegistry.Open(registryPath);
        Assert.Single(reopened.Entries);
        Assert.Equal(hash, Assert.Single(reopened.Review(initial).Definitions).SelectedHash);
        Assert.Equal(
            a.Dependencies,
            Assert.Single(reopened.GetDependencyEvidence(hash, a.SourceSnapshot)).Dependencies
        );
        Assert.Equal(
            b.Dependencies,
            Assert.Single(reopened.GetDependencyEvidence(hash, b.SourceSnapshot)).Dependencies
        );
        Assert.Equal(
            1,
            reopened.Register(initial, reopened.Review(initial, [b]).Token, dependencies: [b]).Existing
        );
    }

    [Fact]
    public void ReopensPriorCatalogAfterInterruptedPublicationAndRecoversOnRetry()
    {
        var initial = FaceplateCapture.Read(Capture("initial", Definition, [1]));
        var next = FaceplateCapture.Read(Capture("next", Definition, [2]));
        var oldHash = Assert.Single(initial.Entries).ContentHash;
        var nextHash = Assert.Single(next.Entries).ContentHash;
        var registryPath = Path.Combine(_temp.FullName, "interrupted");
        var registry = FaceplateRegistry.Open(registryPath);
        registry.Import(initial);
        registry.Select(Token, oldHash);

        // Model termination after moving an entry but before replacing catalog.json.
        var otherPath = Path.Combine(_temp.FullName, "other");
        FaceplateRegistry.Open(otherPath).Import(next);
        Directory.Move(
            Path.Combine(otherPath, "entries", nextHash),
            Path.Combine(registryPath, "entries", nextHash)
        );
        var journal = Directory.CreateDirectory(Path.Combine(registryPath, ".registry-transaction"));
        File.WriteAllText(
            Path.Combine(journal.FullName, "created.json"),
            System.Text.Json.JsonSerializer.Serialize(new[] { nextHash })
        );

        var reopened = FaceplateRegistry.Open(registryPath);
        Assert.Equal(oldHash, Assert.Single(reopened.Entries).ContentHash);
        Assert.Equal(oldHash, reopened.Resolve(Token).Entry?.ContentHash);
        Assert.True(journal.Exists);
        var review = reopened.Review(next);
        var choices = new Dictionary<string, string> { [Token] = oldHash };
        Assert.Equal(1, reopened.Register(next, review.Token, choices).Added);
        Assert.False(Directory.Exists(journal.FullName));
        var committed = FaceplateRegistry.Open(registryPath);
        Assert.Equal(2, committed.Entries.Count);
        Assert.Equal(oldHash, committed.Resolve(Token).Entry?.ContentHash);
    }

    [Fact]
    public void FailureAtSecondEntryLeavesTheOriginalRegistryReadable()
    {
        var initial = FaceplateCapture.Read(Capture("initial", Definition, [1]));
        var registryPath = Path.Combine(_temp.FullName, "failed");
        var registry = FaceplateRegistry.Open(registryPath);
        registry.Import(initial);
        var initialHash = Assert.Single(initial.Entries).ContentHash;

        var first = Capture("pairs", Definition, [2]);
        var second = Directory.CreateDirectory(Path.Combine(first, "DemoValve", "v1.1"));
        File.WriteAllText(
            Path.Combine(second.FullName, "DemoValve.json"),
            """{"type":"DemoValve","version":"1.1","compiledName":"DemoValve_V_1_1","screenItems":[]}"""
        );
        var batch = FaceplateCapture.Read(first);
        Assert.Equal(2, batch.Entries.Count);
        var blockedEntry = Path.Combine(registryPath, "entries", batch.Entries[1].ContentHash);
        File.WriteAllText(blockedEntry, "Blocks an entry directory.");
        Assert.Throws<IOException>(() => registry.Import(batch));
        Assert.Equal(initialHash, Assert.Single(FaceplateRegistry.Open(registryPath).Entries).ContentHash);
        Assert.False(Directory.Exists(Path.Combine(registryPath, "entries", batch.Entries[0].ContentHash)));
    }


    [Fact]
    public async Task ConcurrentSelectionSurvivesReviewedRegistrationOrMakesItStale()
    {
        var initial = FaceplateCapture.Read(Capture("initial", Definition, [1]));
        var next = FaceplateCapture.Read(
            Capture(
                "new-version",
                Definition.Replace("1.0", "1.1").Replace("_1_0", "_1_1"),
                [2],
                "1.1"
            )
        );
        var hash = Assert.Single(initial.Entries).ContentHash;
        var registryPath = Path.Combine(_temp.FullName, "concurrent");
        var registering = FaceplateRegistry.Open(registryPath);
        registering.Import(initial);
        var selecting = FaceplateRegistry.Open(registryPath);
        var review = registering.Review(next);
        using var start = new ManualResetEventSlim();
        var registration = Task.Run(() =>
        {
            start.Wait();
            try
            {
                registering.Register(next, review.Token);
                return true;
            }
            catch (InvalidDataException error)
            {
                Assert.Contains("changed", error.Message);
                return false;
            }
        });
        var selection = Task.Run(() =>
        {
            start.Wait();
            selecting.Select(Token, hash);
        });

        start.Set();
        await Task.WhenAll(registration, selection);
        var reopened = FaceplateRegistry.Open(registryPath);
        Assert.Equal(hash, Assert.Single(reopened.Review(initial).Definitions).SelectedHash);
        Assert.Equal(await registration ? 2 : 1, reopened.Entries.Count);
    }

    [Fact]
    public void PreflightsTheCumulativeCatalogBeforePublishingNewEntries()
    {
        var firstInput = Capture("large", LargeDefinition(10), null);
        var nextInput = Capture(
            "beyond-limit",
            LargeDefinition(1).Replace("1.0", "1.1").Replace("_1_0", "_1_1"),
            null,
            "1.1"
        );
        WriteLargeGraphics(firstInput, "1.0", 10, 12);
        WriteLargeGraphics(nextInput, "1.1", 1, 10);
        var path = Path.Combine(_temp.FullName, "catalog-budget");
        var registry = FaceplateRegistry.Open(path);
        Assert.Equal(1, registry.Import(FaceplateCapture.Read(firstInput)).Added);
        var previousIndex = File.ReadAllBytes(Path.Combine(path, "catalog.json"));
        var next = FaceplateCapture.Read(nextInput);
        var review = registry.Review(next);

        var error = Assert.Throws<IOException>(() => registry.Register(next, review.Token));

        Assert.Contains("byte limit", error.Message);
        Assert.Equal(previousIndex, File.ReadAllBytes(Path.Combine(path, "catalog.json")));
        Assert.Single(Directory.EnumerateDirectories(Path.Combine(path, "entries")));
        Assert.Equal(Token, Assert.Single(FaceplateRegistry.Open(path).Entries).ContainedType);
    }


    [Fact]
    public void CancellationAfterWritingTheStagedFilesLeavesNoNewEntries()
    {
        var initial = FaceplateCapture.Read(Capture("initial", Definition, [1]));
        var next = FaceplateCapture.Read(
            Capture(
                "new-version",
                Definition.Replace("1.0", "1.1").Replace("_1_0", "_1_1"),
                [2],
                "1.1"
            )
        );
        var path = Path.Combine(_temp.FullName, "cancel-staged");
        var registry = FaceplateRegistry.Open(path);
        registry.Import(initial);
        var review = registry.Review(next);
        var entry = Assert.Single(next.Entries);
        var files = entry.Files.ToArray();
        using var cancellation = new CancellationTokenSource();
        using var memory = new CancelOnStageMemory(files[^1].Content.ToArray(), cancellation);
        files[^1] = files[^1] with { Content = memory.Memory };
        var canceledCapture = new FaceplateCapture([entry with { Files = files }], []);

        Assert.Throws<OperationCanceledException>(() =>
            registry.Register(canceledCapture, review.Token, cancellationToken: cancellation.Token)
        );

        Assert.Equal(Token, Assert.Single(FaceplateRegistry.Open(path).Entries).ContainedType);
        Assert.False(Directory.Exists(Path.Combine(path, ".registry-transaction")));
        Assert.Single(Directory.EnumerateDirectories(Path.Combine(path, "entries")));
        Assert.Equal(1, registry.Register(next, review.Token).Added);
    }

    private sealed class CancelOnStageMemory(byte[] bytes, CancellationTokenSource cancellation)
        : System.Buffers.MemoryManager<byte>
    {
        private int _reads;

        public override Memory<byte> Memory => CreateMemory(bytes.Length);

        public override Span<byte> GetSpan()
        {
            // Registration first hashes the reviewed bytes. It next reads them while
            // writing the last staged file, immediately before publication.
            if (++_reads == 2)
                cancellation.Cancel();

            return bytes;
        }

        public override System.Buffers.MemoryHandle Pin(int elementIndex = 0) =>
            throw new NotSupportedException();

        public override void Unpin() => throw new NotSupportedException();

        protected override void Dispose(bool disposing) { }
    }

    private static string LargeDefinition(int count) =>
        Definition.Replace(
            "[{\"Graphic\": {\"graphic\": \"graphics/symbol.png\"}, \"left\": 7}]",
            System.Text.Json.JsonSerializer.Serialize(
                Enumerable.Range(0, count).Select(number => new
                {
                    Graphic = new { graphic = $"graphics/{number}.png" },
                    left = number,
                })
            )
        );

    private static void WriteLargeGraphics(string path, string version, int count, int sizeMiB)
    {
        var graphics = Directory.CreateDirectory(Path.Combine(path, "DemoValve", "v" + version, "graphics"));
        for (var number = 0; number < count; number++)
        {
            using var stream = File.Create(Path.Combine(graphics.FullName, $"{number}.png"));
            stream.SetLength(sizeMiB * 1024L * 1024);
        }
    }

    private string Capture(string folder, string definition, byte[]? asset, string versionNumber = "1.0")
    {
        var capture = Path.Combine(_temp.FullName, folder);
        var family = Path.Combine(capture, "DemoValve");
        var version = Path.Combine(family, "v" + versionNumber);
        Directory.CreateDirectory(version);
        File.WriteAllText(
            Path.Combine(family, "_type.json"),
            $$"""{"name":"DemoValve","versions":[{"versionNumber":"{{versionNumber}}","Guid":"{{VersionGuid}}"}]}"""
        );
        File.WriteAllText(Path.Combine(version, "DemoValve.json"), definition, Encoding.UTF8);
        File.WriteAllText(Path.Combine(version, "DemoValve.xml"), "<Faceplate />");
        if (asset is not null)
        {
            var graphics = Path.Combine(version, "graphics");
            Directory.CreateDirectory(graphics);
            File.WriteAllBytes(Path.Combine(graphics, "symbol.png"), asset);
            File.WriteAllText(Path.Combine(graphics, "unreferenced.txt"), "Unused fixture.");
        }
        return capture;
    }

    public void Dispose() => _temp.Delete(recursive: true);
}
