using System.Text.Json;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core.Graphics;

public sealed class InstalledRdf2XmlTests
{
    private const string SavedPathVariable = "DEIFINU_GRAPHICS_TEST_SAVED";
    private const string ListsSavedPathVariable = "DEIFINU_LISTS_TEST_SAVED";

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

    [InstalledRdfFact(ListsSavedPathVariable)]
    public async Task ExportsListsFromAnExistingCompiledDeviceWithoutTiaPortal()
    {
        var saved = Environment.GetEnvironmentVariable(ListsSavedPathVariable)!;
        var decoder = new Rdf2XmlDecoder();
        var probe = await new CompiledHmiLocator(decoder).ProbeAsync(saved);
        Assert.NotEmpty(probe.Device.Screens);
        var screenName = probe.Device.Screens.Values.First();
        var stage = Directory.CreateTempSubdirectory("deifinu installed lists ");
        try
        {
            var workspace = Path.Combine(stage.FullName, "workspace");
            var screens = Directory.CreateDirectory(Path.Combine(workspace, "Hmi", "Screens"));
            const string relativePath = "Hmi/Screens/Example.screen.hmi.yml";
            await File.WriteAllTextAsync(
                Path.Combine(screens.FullName, "Example.screen.hmi.yml"),
                $"""
                #Version: 2.0
                Screens:
                  {JsonSerializer.Serialize(screenName)}:
                    ObjectType: HmiScreen
                    Width: 100
                    Height: 100
                """
            );
            var session = VciSessionDocument
                .Read(workspace)
                .Write(
                    Path.Combine(stage.FullName, "bundle"),
                    [relativePath],
                    [],
                    compiled: new(saved, decoder)
                );
            using var index = JsonDocument.Parse(
                await File.ReadAllTextAsync(
                    Path.Combine(session.DirectoryPath, ResourceListsIndex.RelativePath)
                )
            );
            Assert.True(index.RootElement.GetProperty("textLists").EnumerateObject().Any());
            Assert.True(index.RootElement.GetProperty("graphicLists").EnumerateObject().Any());
        }
        finally
        {
            stage.Delete(recursive: true);
        }
    }

    private sealed class InstalledRdfFactAttribute : FactAttribute
    {
        public InstalledRdfFactAttribute(string variable = SavedPathVariable)
        {
            if (string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(variable)))
            {
                Skip = $"Set {variable} to an existing compiled device's Saved folder.";
            }
        }
    }
}
