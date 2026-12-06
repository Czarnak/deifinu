using Deifinu.Core.Graphics;
using Xunit;

namespace Deifinu.Tests.Core.Graphics;

public sealed class InstalledRdf2XmlTests
{
    private const string SavedPathVariable = "DEIFINU_GRAPHICS_TEST_SAVED";

    [InstalledRdfFact]
    public async Task ReadsNeutralImagesFromAnExistingCompiledDeviceWithoutTiaPortal()
    {
        var saved = Environment.GetEnvironmentVariable(SavedPathVariable)!;
        var decoder = new Rdf2XmlDecoder();
        var probe = await new CompiledHmiLocator(decoder).ProbeAsync(saved);
        Assert.NotEmpty(probe.Device.Screens);
        Assert.True(probe.ImageCount > 0);

        var neutral = ImageLibraryFiles.Discover(probe.Device.SavedDirectory).NeutralPath;
        Assert.NotNull(neutral);
        using var decoded = await decoder.DecodeAsync(neutral);
        using var xml = decoded.OpenRead();
        var result = ImageLibraryDecoder.Decode(xml);

        Assert.NotEmpty(result.Graphics);
        Assert.Equal(probe.ImageCount, result.Graphics.Count + result.SkippedCount);
        Assert.All(result.Graphics, image => Assert.Equal(64, image.Sha256.Length));
    }

    private sealed class InstalledRdfFactAttribute : FactAttribute
    {
        public InstalledRdfFactAttribute()
        {
            if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(SavedPathVariable)))
            {
                Skip = $"Set {SavedPathVariable} to an existing compiled device's Saved folder.";
            }
        }
    }
}
