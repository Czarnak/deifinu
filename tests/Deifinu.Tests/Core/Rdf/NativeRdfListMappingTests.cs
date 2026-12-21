using Deifinu.Core.Graphics;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class NativeRdfListMappingTests
{
    [Fact]
    public void AmbiguousNameAndRejectedPeerDoNotStealQualifiedLookup()
    {
        var device = new RdfDeviceIdentity("Synthetic device", null, null)
        {
            ElementNames = new Dictionary<(int, int), string>
            {
                [(10, 8)] = "Shared title",
                [(20, 8)] = "Shared title",
                [(30, 8)] = "Independent title",
            },
        };
        var report = new VciGraphicsReport(0, 0, 0, 0, 0);
        var export = new CompiledGraphicsExport(
            new(new("compiled", device.Name, null, null), []),
            [],
            report
        );
        var row = new RdfListEntry(
            Value: 0,
            Text: new Dictionary<string, string> { ["en-US"] = "One" }
        );
        var snapshot = new RdfSnapshot(
            device,
            [],
            Lists:
            [
                new(10, 8, "Shared title", RdfListKind.Text, RdfListMode.Value, [row]),
                new(30, 8, "Independent title", RdfListKind.Text, RdfListMode.Value, [row]),
            ]
        );
        var diagnostic = new RdfDiagnostic(
            RdfDiagnosticSeverity.Error,
            "list-record-invalid",
            "A record was rejected.",
            514,
            8,
            20,
            RdfListKind.Text
        );
        var mapped = NativeRdfLists.Attach(export, device, new(snapshot, [diagnostic]), default);
        var lookup = new CompiledListLookup(mapped.Lists);

        Assert.Null(lookup.Find(CompiledListKind.Text, "Shared title"));
        Assert.Null(lookup.Find(CompiledListKind.Text, 8));
        Assert.Null(lookup.Find(CompiledListKind.Text, 20, 8));
        Assert.Equal("list-10-8", lookup.Find(CompiledListKind.Text, 10, 8)?.Name);
        Assert.Equal(
            "Independent title",
            lookup.Find(CompiledListKind.Text, "Independent title")?.Name
        );
    }

    [Fact]
    public void UnreadableCollectionLeavesOnlyQualifiedReferencesProvable()
    {
        var device = new RdfDeviceIdentity("Synthetic device", null, null);
        var export = new CompiledGraphicsExport(
            new(new("compiled", device.Name, null, null), []),
            [],
            new(0, 0, 0, 0, 0)
        );
        var row = new RdfListEntry(
            Value: 0,
            Text: new Dictionary<string, string> { ["en-US"] = "One" }
        );
        var snapshot = new RdfSnapshot(
            device,
            [],
            Lists: [new(10, 8, "Healthy list", RdfListKind.Text, RdfListMode.Value, [row])]
        );
        var diagnostic = new RdfDiagnostic(
            RdfDiagnosticSeverity.Error,
            "list-collection-invalid",
            "The collection is unreadable.",
            514,
            CollectionId: 20,
            ListKind: RdfListKind.Text
        );
        var mapped = NativeRdfLists.Attach(export, device, new(snapshot, [diagnostic]), default);
        var lookup = new CompiledListLookup(mapped.Lists);

        Assert.Null(lookup.Find(CompiledListKind.Text, "Healthy list"));
        Assert.Null(lookup.Find(CompiledListKind.Text, 8));
        Assert.Equal("list-10-8", lookup.Find(CompiledListKind.Text, 10, 8)?.Name);
    }
}
