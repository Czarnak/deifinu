using Deifinu.Core.Graphics;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfStressTests : IDisposable
{
    private readonly DirectoryInfo scratch = Directory.CreateTempSubdirectory("deifinu-rdf-stress-");

    [Fact]
    public async Task OversizedInputFailsBeforeTheFileIsReadAndReleasesItsHandle()
    {
        var path = Path.Combine(scratch.FullName, "too-large.rdf");
        using (var stream = File.Create(path))
            stream.SetLength(RdfReadBudget.MaxFileBytes + 1L);
        var budget = new RdfReadBudget(CancellationToken.None)
        {
            VerifyRead = (_, _) => throw new InvalidOperationException("The read was never admitted."),
        };

        var error = await Assert.ThrowsAsync<InvalidDataException>(() => budget.ReadFileAsync(path));

        Assert.Contains("32 MiB", error.Message);
        using var exclusive = File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
    }

    [Fact]
    public async Task CumulativeLimitAllowsTheBoundaryAndRejectsAnAdditionalByte()
    {
        var path = Path.Combine(scratch.FullName, "budget.rdf");
        using (var stream = File.Create(path))
            stream.SetLength(RdfReadBudget.MaxFileBytes);
        var budget = new RdfReadBudget(CancellationToken.None);
        var accepted = 0L;
        while (accepted < RdfReadBudget.MaxCumulativeBytes)
            accepted += (await budget.ReadFileAsync(path)).Length;
        Assert.Equal(RdfReadBudget.MaxCumulativeBytes, accepted);

        var excessPath = Path.Combine(scratch.FullName, "excess.rdf");
        File.WriteAllBytes(excessPath, [1]);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => budget.ReadFileAsync(excessPath));

        Assert.Contains("128 MiB", error.Message);
        using var exclusive = File.Open(excessPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
    }

    [Fact]
    public async Task CaptureAndBundleReadsEnforceTheRdfFileLimit()
    {
        var saved = scratch.CreateSubdirectory("project/IM/HMI/I/0/Saved").FullName;
        var catalog = Path.Combine(saved, RdfIdentification.CatalogPath);
        Directory.CreateDirectory(Path.GetDirectoryName(catalog)!);
        using (var stream = File.Create(catalog))
            stream.SetLength(RdfReadBudget.MaxFileBytes + 1L);
        var capture = await Assert.ThrowsAsync<InvalidDataException>(() =>
            NativeRdfFaceplateCapture.StageAsync(saved, default));
        var bundle = await Assert.ThrowsAsync<InvalidDataException>(() =>
            NativeRdfGraphics.ReadAsync(
                new VciCompiledGraphicsOptions(saved) { ConfirmUnverified = true },
                [], [], ["Overview"], null, null, null, default));
        Assert.Contains("32 MiB", capture.Message, StringComparison.Ordinal);
        Assert.Equal(capture.Message, bundle.Message);
        using var exclusive = File.Open(catalog, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
    }

    [Fact]
    public async Task CancellationAtTheReadVerificationBoundaryReleasesTheFile()
    {
        var path = Path.Combine(scratch.FullName, "cancel.rdf");
        File.WriteAllBytes(path, [1, 2, 3]);
        using var cancellation = new CancellationTokenSource();
        var budget = new RdfReadBudget(cancellation.Token)
        {
            VerifyRead = (checkedPath, data) =>
            {
                Assert.Equal(path, checkedPath);
                Assert.Equal(new byte[] { 1, 2, 3 }, data.ToArray());
                cancellation.Cancel();
            },
        };

        var error = await Assert.ThrowsAnyAsync<OperationCanceledException>(() => budget.ReadFileAsync(path));

        Assert.Equal(cancellation.Token, error.CancellationToken);
        using var exclusive = File.Open(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
    }

    [Fact]
    public async Task OversizedFaceplateIsRejectedAfterAValidIdentificationRead()
    {
        var saved = scratch.CreateSubdirectory("project/IM/HMI/I/0/Saved").FullName;
        var catalog = Path.Combine(saved, RdfIdentification.CatalogPath);
        Directory.CreateDirectory(Path.GetDirectoryName(catalog)!);
        await File.WriteAllBytesAsync(catalog, NativeRdfSelectionTests.Catalog("Marker", (17, "Gauge_V_1_0")));
        var file = Path.Combine(saved, "faceplates", "faceplate_17.rdf");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        using (var stream = File.Create(file))
            stream.SetLength(RdfReadBudget.MaxFileBytes + 1L);
        var stage = await NativeRdfFaceplateCapture.StageAsync(saved, default);
        var diagnostic = Assert.Single(stage.Capture.Diagnostics);
        Assert.Equal("rdf-faceplate-invalid", diagnostic.Code);
        Assert.Contains("32 MiB", diagnostic.Message, StringComparison.Ordinal);
        Assert.Empty(stage.Capture.Entries);
        Assert.Empty(stage.Dependencies);
        using var exclusive = File.Open(file, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
    }

    [Fact]
    public void CompiledSvgRejectsAnExternalEntityReference()
    {
        var svg = """
            <!DOCTYPE svg [<!ENTITY external SYSTEM "file:///nonexistent-rdf-test-only">]>
            <svg xmlns="http://www.w3.org/2000/svg"><text>&external;</text></svg>
            """u8.ToArray();

        var error = Assert.Throws<InvalidDataException>(() =>
            ImageLibraryDecoder.ValidateGraphic(7, "svg", svg, 4_096, CancellationToken.None, allowGzip: true)
        );

        Assert.Contains("SVG XML", error.Message);
    }

    public void Dispose() => scratch.Delete(recursive: true);
}
