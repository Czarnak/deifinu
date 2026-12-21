using System.Text.Json;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class CompiledRdfAdapterTests
{
    [Fact]
    public async Task AdapterPreservesStructuredDiagnosticsAndDistinctMissingAndEmptyResources()
    {
        RdfReadRequest request = new("synthetic", RdfFeature.Graphics);
        RdfSnapshot snapshot = new(
            new("Synthetic PC", "21.1.0.0", null),
            [new(127, "Image", 0)],
            []
        );
        RdfDiagnostic diagnostic = new(
            RdfDiagnosticSeverity.Warning,
            "example-warning",
            "Example",
            127
        );
        var reader = new InMemoryReader(request, new(snapshot, [diagnostic]));
        using var cancellation = new CancellationTokenSource();

        var result = await new CompiledRdfAdapter(reader).ReadAsync(request, cancellation.Token);

        var actual = Assert.IsType<RdfSnapshot>(result.Snapshot);
        Assert.Same(snapshot, actual);
        Assert.Empty(actual.Graphics!);
        Assert.Null(actual.Lists);
        Assert.Equal(0, Assert.Single(actual.Catalogs).RecordCount);
        Assert.Same(diagnostic, Assert.Single(result.Diagnostics));
        Assert.Equal(cancellation.Token, reader.CancellationToken);
    }

    [Fact]
    public async Task AdapterObservesCancellationBeforeAndAfterReading()
    {
        RdfReadRequest request = new("synthetic", RdfFeature.Device);
        using var cancellation = new CancellationTokenSource();
        var reader = new InMemoryReader(request, new(null, []), cancellation.Cancel);
        var adapter = new CompiledRdfAdapter(reader);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await adapter.ReadAsync(request, cancellation.Token)
        );
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
            await adapter.ReadAsync(request, cancellation.Token)
        );
        Assert.Equal(1, reader.Calls);
    }

    [Fact]
    public void GraphicsReuseBundlePathsAndHashTheExactAssetBytes()
    {
        var result = RdfResourceMapper.Graphics(
            new("Synthetic PC", null, null),
            [
                new(9, null, RdfGraphicFormat.Png, "abc"u8.ToArray(), Width: 1, Height: 1),
                new(7, "Pump A", RdfGraphicFormat.Svg, "x"u8.ToArray()),
            ]
        );

        Assert.Equal("compiled", result.Index.Source.Kind);
        Assert.Equal("Synthetic PC", result.Index.Source.Device);
        Assert.Null(result.Index.Source.CompiledAt);
        Assert.Equal([7, 9], result.Index.Graphics.Select(image => image.Id));
        Assert.Equal("graphics/Pump-A.svg", result.Index.Graphics[0].File);
        var unnamed = result.Index.Graphics[1];
        Assert.Null(unnamed.Name);
        Assert.Equal("graphics/graphic-9.png", unnamed.File);
        Assert.Equal(1, unnamed.Width);
        Assert.Equal(1, unnamed.Height);
        Assert.Equal(3, unnamed.Bytes);
        Assert.Equal(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            unnamed.Sha256
        );
        Assert.Equal("abc"u8.ToArray(), result.Assets[1].Data);
        Assert.Empty(RdfResourceMapper.Graphics(new("Synthetic PC", null, null), []).Assets);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void GraphicsRejectAliasCollisionsBeforeAssigningAssetPaths(bool reverse)
    {
        RdfGraphicAsset unnamed = new(7, null, RdfGraphicFormat.Png, "first"u8.ToArray());
        RdfGraphicAsset named = new(9, "graphic-7", RdfGraphicFormat.Png, "second"u8.ToArray());
        var device = new RdfDeviceIdentity("Synthetic PC", null, null);
        var collision = Assert.Throws<InvalidDataException>(() =>
            RdfResourceMapper.Graphics(device, reverse ? [named, unnamed] : [unnamed, named])
        );
        Assert.Contains("graphic-7", collision.Message, StringComparison.Ordinal);
        var accepted = RdfResourceMapper.Graphics(
            device,
            [unnamed, named with { Name = "Unique" }]
        );
        Assert.Equal("graphics/graphic-7.png", accepted.Assets[0].Entry.File);
        Assert.Equal(unnamed.Bytes.ToArray(), accepted.Assets[0].Data);
    }

    [Fact]
    public void ListsPreserveOrderZeroEmptyTextAndMissingDefaultsInBundleJson()
    {
        var lists = RdfResourceMapper.Lists([
            new(
                1,
                2,
                "Text",
                RdfListKind.Text,
                RdfListMode.Value,
                [
                    new(Value: 0, Text: new Dictionary<string, string> { ["en-US"] = "zero" }),
                    new(From: -2, To: -1, Text: new Dictionary<string, string> { ["en-US"] = "" }),
                ],
                new(Text: new Dictionary<string, string> { ["en-US"] = "" })
            ),
            new(
                3,
                4,
                "Graphic",
                RdfListKind.Graphic,
                RdfListMode.Value,
                [new(Value: 0, Graphic: "Pump A")]
            ),
            new(3, 5, "Empty", RdfListKind.Graphic, RdfListMode.Value, []),
        ]);
        var json = JsonSerializer.SerializeToElement(
            lists,
            new JsonSerializerOptions(JsonSerializerDefaults.Web)
        );
        var text = json.GetProperty("textLists").GetProperty("Text");
        var entries = text.GetProperty("entries");
        var fallback = text.GetProperty("default");

        Assert.Equal("0.4", json.GetProperty("schemaVersion").GetString());
        Assert.Equal(0, entries[0].GetProperty("value").GetInt32());
        Assert.Equal("zero", entries[0].GetProperty("text").GetProperty("en-US").GetString());
        Assert.Equal(-2, entries[1].GetProperty("from").GetInt32());
        Assert.Equal("", entries[1].GetProperty("text").GetProperty("en-US").GetString());
        Assert.False(fallback.TryGetProperty("value", out _));
        Assert.Equal("", fallback.GetProperty("text").GetProperty("en-US").GetString());
        var graphic = json.GetProperty("graphicLists").GetProperty("Graphic");
        Assert.False(graphic.TryGetProperty("default", out _));
        Assert.Equal(
            "Pump A",
            graphic.GetProperty("entries")[0].GetProperty("graphic").GetString()
        );
        var empty = json.GetProperty("graphicLists").GetProperty("Empty");
        Assert.Empty(empty.GetProperty("entries").EnumerateArray());
        Assert.False(empty.TryGetProperty("default", out _));
    }

    private sealed class InMemoryReader(
        RdfReadRequest expected,
        RdfReadResult result,
        Action? beforeReturn = null
    ) : IRdfReader
    {
        public CancellationToken CancellationToken { get; private set; }
        public int Calls { get; private set; }

        public ValueTask<RdfReadResult> ReadAsync(
            RdfReadRequest request,
            CancellationToken cancellationToken
        )
        {
            Assert.Equal(expected, request);
            CancellationToken = cancellationToken;
            Calls++;
            beforeReturn?.Invoke();
            return ValueTask.FromResult(result);
        }
    }
}
