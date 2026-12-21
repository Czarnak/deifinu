using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class FaceplateDependencyReuseTests
{
    private const string DefinitionHash = "demo-definition";
    private static readonly FaceplateDependencyReference TextReference = new(
        FaceplateDependencyKind.TextList,
        ElementId: 8
    );

    [Fact]
    public void ReusesSameDependencyAndRebindsOnlyOneEquivalent()
    {
        var source = TextCatalog("saved-a", ("Statuses", TextList(12, 8, "Open")));
        var evidence = FaceplateDependencyReuse.Capture(DefinitionHash, source, [TextReference]);
        Assert.NotNull(evidence);

        var unchanged = TextCatalog(
            "saved-b",
            ("Statuses", TextList(12, 8, "Open")),
            ("Duplicate meaning", TextList(15, 20, "Open"))
        );
        Assert.Equal(
            TextReference,
            Assert.Single(Verify(unchanged, evidence).Proof!.Remappings).Target
        );

        var renumbered = TextCatalog("saved-c", ("New statuses", TextList(15, 20, "Open")));
        var proof = Verify(renumbered, evidence).Proof;
        Assert.NotNull(proof);
        Assert.Equal("saved-a", proof.SourceSnapshot);
        Assert.Equal("saved-c", proof.TargetSnapshot);
        var remap = Assert.Single(proof.Remappings);
        Assert.Equal(TextReference, remap.Source);
        Assert.Equal(
            new FaceplateDependencyReference(FaceplateDependencyKind.TextList, "New statuses"),
            remap.Target
        );
        Assert.Equal(Assert.Single(evidence.Dependencies).Sha256, remap.Sha256);
    }

    [Fact]
    public void RejectsSameIdWithChangedTextAndAmbiguousEquivalents()
    {
        var evidence = FaceplateDependencyReuse.Capture(
            DefinitionHash,
            TextCatalog("saved-a", ("Statuses", TextList(12, 8, "Open"))),
            [TextReference]
        );
        var changed = TextCatalog("saved-b", ("Statuses", TextList(12, 8, "Closed")));
        var ambiguous = TextCatalog(
            "saved-c",
            ("Renamed", TextList(22, 18, "Open")),
            ("Another equivalent", TextList(32, 28, "Open"))
        );
        var changedUnderSameIdentity = TextCatalog(
            "saved-a",
            ("Renamed", TextList(22, 18, "Open"))
        );
        Assert.False(Verify(changed, evidence).CanReuse);
        Assert.False(Verify(ambiguous, evidence).CanReuse);
        Assert.False(Verify(changedUnderSameIdentity, evidence).CanReuse);
    }

    [Fact]
    public void RequiresCompleteInventoryToClaimAnUnambiguousEquivalent()
    {
        var source = TextCatalog("saved-a", ("Statuses", TextList(12, 8, "Open")));
        var evidence = FaceplateDependencyReuse.Capture(DefinitionHash, source, [TextReference]);
        var target = new FaceplateDependencyCatalog(
            "saved-b",
            TextIndex(("Visible equivalent", TextList(22, 18, "Open")))
        );
        Assert.False(Verify(target, evidence).CanReuse);
    }

    [Fact]
    public void RequiresEvidenceFromTheExplicitSnapshotForExternalDependencies()
    {
        var source = TextCatalog("saved-a", ("Statuses", TextList(12, 8, "Open")));
        var target = TextCatalog("saved-b", ("Statuses", TextList(12, 8, "Open")));
        var evidence = FaceplateDependencyReuse.Capture(DefinitionHash, source, [TextReference]);
        Assert.False(Verify(target, null).CanReuse);
        Assert.False(
            FaceplateDependencyReuse
                .Verify(DefinitionHash, "unrelated-snapshot", evidence, target, [TextReference])
                .CanReuse
        );
        Assert.False(
            FaceplateDependencyReuse
                .Verify("other-definition", "saved-a", evidence, target, [TextReference])
                .CanReuse
        );
        Assert.False(
            FaceplateDependencyReuse
                .Verify(
                    DefinitionHash,
                    "saved-a",
                    evidence,
                    target,
                    [TextReference with { ElementId = 9 }]
                )
                .CanReuse
        );
        Assert.True(
            FaceplateDependencyReuse.Verify(DefinitionHash, null, null, target, []).CanReuse
        );
    }

    [Fact]
    public void ComparesModeConditionsRowOrderDefaultsAndTranslationFallback()
    {
        var englishFirst = new Dictionary<string, string> { ["en-US"] = "English", ["pl-PL"] = "" };
        var polishFirst = new Dictionary<string, string> { ["pl-PL"] = "", ["en-US"] = "English" };
        var first = new CompiledListEntry(0, null, null, englishFirst, null);
        var second = new CompiledListEntry(1, null, null, englishFirst, null);
        var fallback = new CompiledListEntry(null, null, null, englishFirst, null);
        var original = new CompiledListDefinition(12, 8, [first, second], fallback, "value");
        var source = TextCatalog("saved-a", ("Statuses", original));
        var evidence = FaceplateDependencyReuse.Capture(DefinitionHash, source, [TextReference]);
        Assert.NotNull(evidence);

        var variants = new[]
        {
            original with
            {
                Mode = "bit",
            },
            original with
            {
                Mode = "bit-number",
            },
            original with
            {
                Entries = [second, first],
            },
            original with
            {
                Entries = [first with { Value = null, From = -1, To = 0 }, second],
            },
            original with
            {
                Default = null,
            },
            original with
            {
                Default = fallback with { Text = polishFirst },
            },
            original with
            {
                Default = fallback with
                {
                    Text = new Dictionary<string, string> { ["en-US"] = "English" },
                },
            },
        };
        foreach (var variant in variants)
            Assert.False(Verify(TextCatalog("saved-b", ("Statuses", variant)), evidence).CanReuse);
    }

    [Fact]
    public void IncludesInactiveAndDefaultGraphicDigests()
    {
        var reference = new FaceplateDependencyReference(
            FaceplateDependencyKind.GraphicList,
            "States"
        );
        var source = GraphicCatalog("saved-a", "Open", "Closed", 'a');
        var evidence = FaceplateDependencyReuse.Capture(DefinitionHash, source, [reference]);
        Assert.NotNull(evidence);
        var renamed = GraphicCatalog("saved-b", "Open v2", "Closed v2", 'a');
        var changed = GraphicCatalog("saved-c", "Open", "Closed", 'b');
        Assert.True(
            FaceplateDependencyReuse
                .Verify(DefinitionHash, "saved-a", evidence, renamed, [reference])
                .CanReuse
        );
        Assert.False(
            FaceplateDependencyReuse
                .Verify(DefinitionHash, "saved-a", evidence, changed, [reference])
                .CanReuse
        );
    }

    [Fact]
    public void IncludesNestedDependenciesAndRejectsCycles()
    {
        var child = new FaceplateDependencyReference(FaceplateDependencyKind.Faceplate, "Child");
        var definition = new FaceplateDependencyDefinition(
            "Child",
            "child-content",
            [TextReference]
        );
        var source = new FaceplateDependencyCatalog(
            "saved-a",
            TextIndex(("Statuses", TextList(12, 8, "Open"))),
            nested: [definition]
        );
        var evidence = FaceplateDependencyReuse.Capture(DefinitionHash, source, [child]);
        Assert.NotNull(evidence);
        var changed = new FaceplateDependencyCatalog(
            "saved-b",
            TextIndex(("Statuses", TextList(12, 8, "Close"))),
            nested: [definition]
        );
        Assert.False(
            FaceplateDependencyReuse
                .Verify(DefinitionHash, "saved-a", evidence, changed, [child])
                .CanReuse
        );
        var cyclic = new FaceplateDependencyCatalog(
            "saved-c",
            nested: [definition with { Dependencies = [child] }]
        );
        Assert.Null(FaceplateDependencyReuse.Capture(DefinitionHash, cyclic, [child]));
    }

    private static FaceplateDependencyReuse Verify(
        FaceplateDependencyCatalog target,
        FaceplateDependencyEvidence? evidence
    ) =>
        FaceplateDependencyReuse.Verify(
            DefinitionHash,
            "saved-a",
            evidence,
            target,
            [TextReference]
        );

    private static FaceplateDependencyCatalog TextCatalog(
        string snapshot,
        params (string Name, CompiledListDefinition Definition)[] lists
    ) =>
        new(
            snapshot,
            TextIndex(lists),
            completeKinds: new HashSet<FaceplateDependencyKind> { FaceplateDependencyKind.TextList }
        );

    private static CompiledListIndex TextIndex(
        params (string Name, CompiledListDefinition Definition)[] lists
    ) =>
        new(
            lists.ToDictionary(list => list.Name, list => list.Definition),
            new Dictionary<string, CompiledListDefinition>()
        );

    private static CompiledListDefinition TextList(int objectId, int id, string text) =>
        new(
            objectId,
            id,
            [new(0, null, null, new Dictionary<string, string> { ["en-US"] = text }, null)],
            null,
            "value"
        );

    private static FaceplateDependencyCatalog GraphicCatalog(
        string snapshot,
        string row,
        string fallback,
        char fallbackDigest
    ) =>
        new(
            snapshot,
            new(
                new Dictionary<string, CompiledListDefinition>(),
                new Dictionary<string, CompiledListDefinition>
                {
                    ["States"] = new(
                        12,
                        8,
                        [new(3, null, null, null, row)],
                        new(null, null, null, null, fallback),
                        "value"
                    ),
                }
            ),
            new(
                new("compiled", null, null, null),
                [
                    new(row, 1, "graphics/row.png", "png", 1, 1, 100, new string('1', 64)),
                    new(
                        fallback,
                        2,
                        "graphics/default.png",
                        "png",
                        1,
                        1,
                        100,
                        new string(fallbackDigest, 64)
                    ),
                ]
            )
        );
}
