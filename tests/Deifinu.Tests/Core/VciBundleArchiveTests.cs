using System.IO.Compression;
using System.Text.Json;
using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class VciBundleArchiveTests : IDisposable
{
    private const string SourcePath = "Station/Panel/Screens/Résumé.screen.hmi.yml";
    private readonly DirectoryInfo _temporary = Directory.CreateTempSubdirectory(
        "deifinu-archive-test-"
    );

    [Fact]
    public void WritesTheManifestAndExactSourceBytesAtPortableZipPaths()
    {
        var (workspace, screenBytes) = PrepareWorkspace();
        var output = Path.Combine(_temporary.FullName, "nested", "inspection.deifinu");

        var written = VciBundleArchive.Write(
            VciSessionDocument.Read(workspace),
            output,
            ["Overview"],
            []
        );

        Assert.Equal(output, written);
        Assert.Equal(
            new[] { output },
            Directory.GetFileSystemEntries(Path.GetDirectoryName(output)!)
        );
        using var archive = ZipFile.OpenRead(output);
        using var manifest = JsonDocument.Parse(archive.GetEntry("bundle.json")!.Open());
        var contents = VciBundleAssertions.AssertProductManifest(manifest.RootElement);
        Assert.False(contents.TryGetProperty("graphics", out _));
        Assert.False(contents.TryGetProperty("lists", out _));
        var paths = contents.GetProperty("screens");
        Assert.NotNull(archive.GetEntry(Assert.Single(paths.EnumerateArray()).GetString()!));

        var source = archive.GetEntry("source/" + SourcePath);
        using var sourceStream = source!.Open();
        using var bytes = new MemoryStream();
        sourceStream.CopyTo(bytes);
        Assert.Equal(screenBytes, bytes.ToArray());
    }

    [Fact]
    public void RejectsExistingAndWorkspaceDestinationsWithoutWritingAnArchive()
    {
        var (workspace, _) = PrepareWorkspace();
        var document = VciSessionDocument.Read(workspace);
        var kept = Path.Combine(_temporary.FullName, "kept.deifinu");
        File.WriteAllText(kept, "preserve my file");
        var inside = Path.Combine(workspace, "inside.deifinu");

        Assert.Throws<IOException>(() => VciBundleArchive.Write(document, kept, ["Overview"], []));
        Assert.Throws<ArgumentException>(() =>
            VciBundleArchive.Write(document, inside, ["Overview"], [])
        );
        Assert.Equal("preserve my file", File.ReadAllText(kept));
        Assert.False(File.Exists(inside));
        Assert.Empty(Directory.GetDirectories(_temporary.FullName, ".deifinu-archive-*"));
    }

    [Fact]
    public void LeavesNoOutputOrStageWhenBundleConstructionFails()
    {
        var (workspace, _) = PrepareWorkspace();
        var output = Path.Combine(_temporary.FullName, "missing.deifinu");

        Assert.Throws<ArgumentException>(() =>
            VciBundleArchive.Write(
                VciSessionDocument.Read(workspace),
                output,
                ["NotInTheWorkspace"],
                []
            )
        );
        Assert.False(File.Exists(output));
        Assert.Empty(Directory.GetDirectories(_temporary.FullName, ".deifinu-archive-*"));
    }

    public void Dispose() => _temporary.Delete(recursive: true);

    private (string Workspace, byte[] Screen) PrepareWorkspace()
    {
        var workspace = _temporary.CreateSubdirectory("workspace").FullName;
        var screen = Path.Combine(workspace, SourcePath);
        Directory.CreateDirectory(Path.GetDirectoryName(screen)!);
        var bytes =
            """
            #Version: 2.0
            Screens:
              Overview:
                ObjectType: HmiScreen
                Width: 100
                Height: 80
            """u8.ToArray();
        File.WriteAllBytes(screen, bytes);
        return (workspace, bytes);
    }
}
