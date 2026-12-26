using System.Collections.ObjectModel;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;
using Xunit.Abstractions;

namespace Deifinu.Tests.Core.Rdf;

public sealed class NativeRdfCaptureLookupTests(ITestOutputHelper output)
{
    [Theory]
    [InlineData(1, 1, 1)]
    [InlineData(100, 1, 1)]
    [InlineData(500, 1, 1)]
    [InlineData(500, 500, 1)]
    [InlineData(500, 1, 500)]
    public void IndependentRootsShareAllResourceLookups(int roots, int lists, int graphics)
    {
        var entries = Enumerable.Range(1, roots).Select(i => Entry($"Gauge{i}")).ToArray();
        // A matched set of invalid links bypasses the walkers but still builds the catalogs.
        // Subtract those list traversals from the valid run to isolate the walker cost.
        var invalid = Enumerable.Range(1, roots).Select(i => Entry($"Missing{i}", child: "Absent_V_1_0")).ToArray();
        var control = Measure(invalid, lists, graphics);
        Assert.Equal(roots, control.Diagnostics.Count);
        Assert.All(control.Diagnostics, gap => Assert.Equal("required-faceplate-link", gap.Code));
        Assert.Equal(1, control.ListScans);
        Assert.Equal(1, control.GraphicScans);

        _ = Measure(entries, lists, graphics); // Warm up outside the sample.
        var samples = Enumerable.Range(0, 3).Select(_ => Measure(entries, lists, graphics)).ToArray();
        foreach (var sample in samples)
        {
            Assert.Empty(sample.Diagnostics);
            Assert.Equal(1, sample.StagedScans);
            Assert.Equal(1, sample.GraphicScans);
            Assert.Equal(control.ListScans, sample.ListScans);
            Assert.Equal(entries.Select(entry => entry.ContentHash), sample.Evidence.Select(e => e.DefinitionHash));
            Assert.All(sample.Evidence, record =>
            {
                Assert.Equal("fixture", record.SourceSnapshot);
                Assert.Equal(
                    [new(FaceplateDependencyKind.TextList, "State1"), new(FaceplateDependencyKind.Graphic, "Tile1")],
                    record.Dependencies.Select(dependency => dependency.Reference)
                );
                Assert.All(record.Dependencies, dependency =>
                    Assert.True(FaceplateDependencyFingerprint.IsDigest(dependency.Sha256)));
            });
        }
        var result = samples[0];
        var digest = SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(result.Evidence));
        var milliseconds = samples.Select(s => s.Milliseconds).Order().ElementAt(1);
        var bytes = samples.Select(s => s.Bytes).Order().ElementAt(1);
        var walkerLists = result.ListScans - control.ListScans;
        output.WriteLine(
            $"roots={roots} lists={lists} images={graphics} types={result.StagedScans} walkerLists={walkerLists} " +
            $"catalogLists={control.ListScans} graphics={result.GraphicScans} " +
            FormattableString.Invariant($"medianMs={milliseconds:F2} bytes={bytes} evidence={Convert.ToHexStringLower(digest)}")
        );
    }

    [Fact]
    public void ListMappingAndCaptureShareOneGraphicLookupPerExport()
    {
        var graphics = new CountedList<GraphicsIndexEntry>(
            [new("Tile1", 1, "graphics/1.png", "png", 1, 1, 1, new string('a', 64))]
        );
        var device = new RdfDeviceIdentity("fixture", null, null, GraphicCollectionId: 8);
        var snapshot = new RdfSnapshot(device, [], Lists:
        [
            new(417, 1, "State1", RdfListKind.Text, RdfListMode.Value,
                [new(Value: 0, Text: new Dictionary<string, string> { ["en-US"] = "Ready" })]),
            new(418, 2, "Tiles", RdfListKind.Graphic, RdfListMode.Value,
                [new(Value: 0, GraphicId: 1, GraphicCollectionId: 8)]),
        ]);
        var root = Entry("Gauge");
        foreach (var blocked in new[] { false, true })
        {
            GraphicsIndexDiagnostic[] issues = blocked ? [new("invalid-graphic", "Rejected.", 1, "Tile1")] : [];
            var export = new CompiledGraphicsExport(
                new(new("compiled", null, null, null), graphics, issues),
                [],
                new(1, 1, 0, 0, issues.Length) { SavedContentId = "fixture" }
            );
            var attached = NativeRdfLists.Attach(export, device, new(snapshot, []), default);
            Assert.Equal(!blocked, attached.Lists!.GraphicLists.ContainsKey("Tiles"));
            var evidence = new List<FaceplateDependencyEvidence>();
            var diagnostics = new List<FaceplateDiagnostic>();
            NativeRdfFaceplateCapture.CheckDependencies([root], attached, new(default), diagnostics, evidence);
            if (blocked)
            {
                Assert.Empty(evidence);
                Assert.Equal("required-faceplate-dependency", Assert.Single(diagnostics).Code);
            }
            else
            {
                Assert.Single(evidence);
                Assert.Empty(diagnostics);
            }
            Assert.Equal(blocked ? 2 : 1, graphics.Scans);
        }
    }

    [Fact]
    public void SharedChildrenVersionsAndFailuresAreIsolatedByRoot()
    {
        var child = Entry("Child", version: "1.1");
        var first = Entry("Left", child: child.ContainedType);
        var second = Entry("Right", child: child.ContainedType);
        var old = Entry("Child", state: "list-999");
        var badVersion = Entry("UsesOldChild", child: old.ContainedType);
        var missing = Entry("MissingVersion", child: "Child_V_1_2");
        var cycleA = Entry("LoopA", child: "LoopB_V_1_0");
        var cycleB = Entry("LoopB", child: cycleA.ContainedType);
        FaceplateEntry[] roots = [first, cycleA, old, badVersion, missing, second, child, cycleB];
        var result = Measure(roots, 1, 1);
        Assert.Equal(
            [cycleA.ContainedType, old.ContainedType, badVersion.ContainedType, missing.ContainedType, cycleB.ContainedType],
            result.Diagnostics.Select(issue => issue.ContainedType)
        );
        Assert.Equal(
            ["required-faceplate-link", "required-faceplate-dependency", "required-faceplate-dependency",
                "required-faceplate-link", "required-faceplate-link"],
            result.Diagnostics.Select(issue => issue.Code)
        );
        Assert.Equal(
            [first.ContentHash, second.ContentHash, child.ContentHash],
            result.Evidence.Select(item => item.DefinitionHash)
        );
        var dependency = Assert.Single(result.Evidence[0].Dependencies);
        Assert.Equal(new(FaceplateDependencyKind.Faceplate, child.ContainedType), dependency.Reference);
        Assert.Equal(dependency, Assert.Single(result.Evidence[1].Dependencies));
        Assert.Equal(2, result.Evidence[2].Dependencies.Count);
        var reversed = Measure(roots.Reverse().ToArray(), 1, 1);
        Assert.Equal(result.Diagnostics, reversed.Diagnostics.AsEnumerable().Reverse());
        Assert.Equal(JsonSerializer.Serialize(result.Evidence), JsonSerializer.Serialize(reversed.Evidence.AsEnumerable().Reverse()));
    }

    [Fact]
    public void DepthNineFailsWhileItsDepthEightChildRemainsValid()
    {
        var chain = Enumerable.Range(1, 9)
            .Select(i => Entry($"Level{i}", child: i == 9 ? null : $"Level{i + 1}_V_1_0"))
            .ToArray();
        var result = Measure(chain, 1, 1);
        var gap = Assert.Single(result.Diagnostics);
        Assert.Equal("required-faceplate-link", gap.Code);
        Assert.Equal(chain[0].ContainedType, gap.ContainedType);
        Assert.Equal(chain.Skip(1).Select(entry => entry.ContentHash), result.Evidence.Select(e => e.DefinitionHash));
    }

    private static Sample Measure(FaceplateEntry[] roots, int lists, int images)
    {
        var staged = new CountedList<FaceplateEntry>(roots);
        var text = new CountedLists(Enumerable.Range(1, lists).ToDictionary(
            id => $"State{id}",
            id => new CompiledListDefinition(417, id,
                [new(0, null, null, new Dictionary<string, string> { ["en-US"] = "Ready" }, null)], null, "value")
        ));
        var graphics = new CountedList<GraphicsIndexEntry>(Enumerable.Range(1, images).Select(id =>
            new GraphicsIndexEntry($"Tile{id}", id, $"graphics/{id}.png", "png", 1, 1, 1, new string('a', 64))
        ).ToArray());
        var export = new CompiledGraphicsExport(
            new(new("compiled", null, null, null), graphics),
            [],
            new(images, images, 0, 0, 0) { SavedContentId = "fixture" }
        ) { Lists = new(text, new Dictionary<string, CompiledListDefinition>()) };
        var evidence = new List<FaceplateDependencyEvidence>();
        var diagnostics = new List<FaceplateDiagnostic>();
        var budget = new RdfReadBudget(default);
        var start = Stopwatch.GetTimestamp();
        var before = GC.GetAllocatedBytesForCurrentThread();
        NativeRdfFaceplateCapture.CheckDependencies(staged, export, budget, diagnostics, evidence);
        var bytes = GC.GetAllocatedBytesForCurrentThread() - before;
        var elapsed = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
        // The outer traversal itself enumerates the staged collection once.
        return new(staged.Scans - 1, text.Scans, graphics.Scans, elapsed, bytes, diagnostics, evidence);
    }

    private static FaceplateEntry Entry(
        string type, string version = "1.0", string? child = null, string state = "State1"
    )
    {
        object[] items = child is null
            ? [
                new { type = "HmiSymbolicIOField", elementId = 1, properties = new { ResourceList = state } },
                new { type = "HmiGraphicView", elementId = 2, properties = new { Graphic = "GraphicCollection.Tile1" } },
            ]
            : [new { type = "HmiFaceplateContainer", elementId = 1, properties = new { ContainedType = child } }];
        var definition = new
        {
            type, version, compiledName = FaceplatePackage.ExpectedCompiledName(type, version), screenItems = items,
        };
        return FaceplatePackage.Create(
            JsonSerializer.SerializeToUtf8Bytes(definition), new Dictionary<string, ReadOnlyMemory<byte>>()
        );
    }

    private sealed record Sample(
        int StagedScans, int ListScans, int GraphicScans, double Milliseconds, long Bytes,
        List<FaceplateDiagnostic> Diagnostics, List<FaceplateDependencyEvidence> Evidence
    );

    private sealed class CountedList<T>(T[] items) : ReadOnlyCollection<T>(items), IEnumerable<T>
    {
        public int Scans { get; private set; }

        IEnumerator<T> IEnumerable<T>.GetEnumerator()
        {
            Scans++;
            return GetEnumerator();
        }
    }

    private sealed class CountedLists(Dictionary<string, CompiledListDefinition> items)
        : ReadOnlyDictionary<string, CompiledListDefinition>(items), IEnumerable<KeyValuePair<string, CompiledListDefinition>>
    {
        public int Scans { get; private set; }

        IEnumerator<KeyValuePair<string, CompiledListDefinition>> IEnumerable<KeyValuePair<string, CompiledListDefinition>>.GetEnumerator()
        {
            Scans++;
            return GetEnumerator();
        }
    }
}
