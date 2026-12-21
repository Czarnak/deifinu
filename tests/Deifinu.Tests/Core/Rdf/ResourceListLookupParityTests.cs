using System.Text.Json;
using Deifinu.Core.Graphics;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class ResourceListLookupParityTests
{
    [Fact]
    public void CompiledLookupAgreesWithRendererFixture()
    {
        using var fixture =
            typeof(ResourceListLookupParityTests).Assembly.GetManifestResourceStream(
                "Deifinu.Tests.ResourceListLookups.json"
            )!;
        using var document = JsonDocument.Parse(fixture);
        var index = document
            .RootElement.GetProperty("index")
            .Deserialize<CompiledListIndex>(JsonSerializerOptions.Web);
        Assert.NotNull(index);
        var lookup = new CompiledListLookup(index);
        foreach (var row in document.RootElement.GetProperty("cases").EnumerateArray())
        {
            var kind =
                row.GetProperty("kind").GetString() == "text"
                    ? CompiledListKind.Text
                    : CompiledListKind.Graphic;
            var reference = row.GetProperty("reference");
            var match = reference.ValueKind switch
            {
                JsonValueKind.String => lookup.Find(kind, reference.GetString()!),
                JsonValueKind.Number => lookup.Find(kind, reference.GetInt32()),
                JsonValueKind.Object => lookup.Find(
                    kind,
                    reference.GetProperty("objectId").GetInt32(),
                    reference.GetProperty("elementId").GetInt32()
                ),
                _ => throw new InvalidDataException("Unexpected lookup reference in the fixture."),
            };
            var expected = row.GetProperty("expected").GetString();
            var actual = match?.Definition.Default?.Text?.GetValueOrDefault("en-US")
                ?? match?.Definition.Default?.Graphic;
            Assert.True(
                expected == actual,
                $"{kind} reference {reference.GetRawText()}: expected {expected ?? "<missing>"}, "
                    + $"got {actual ?? "<missing>"}."
            );
        }
    }
}
