using System.Reflection;
using Deifinu.Openness;
using Xunit;

namespace Deifinu.Tests.Worker;

public sealed class OpennessDirectoryTests
{
    private const string Partial = @"C:\Old";
    private const string Complete = @"C:\Tia";
    private const string Later = @"C:\Other";

    private static readonly string[] Both =
    [
        "Siemens.Engineering.Base.dll",
        "Siemens.Engineering.WinCCUnified.dll",
    ];

    [Theory]
    [InlineData("Siemens.Engineering.Base.dll")]
    [InlineData("Siemens.Engineering.WinCCUnified.dll")]
    public void AFolderWithOnlyOneOfTheRequiredAssembliesIsSkipped(string onlyAssembly)
    {
        var files = FilesIn(Complete, Both).Append(Path.Combine(Partial, onlyAssembly)).ToHashSet();

        var selected = OpennessDirectory.Select(
            [Partial, Complete],
            files.Contains,
            CurrentIdentity
        );

        Assert.Equal(Complete, selected);
    }

    [Fact]
    public void TheFirstCompleteFolderWins()
    {
        var files = FilesIn(Complete, Both).Concat(FilesIn(Later, Both)).ToHashSet();

        Assert.Equal(
            Complete,
            OpennessDirectory.Select([Complete, Later], files.Contains, CurrentIdentity)
        );
    }

    [Fact]
    public void CompatibilityFolderIsSkippedWhenBothFilesArePresent()
    {
        var files = FilesIn(Partial, Both).Concat(FilesIn(Complete, Both)).ToHashSet();

        var selected = OpennessDirectory.Select([Partial, Complete], files.Contains, path =>
            Identity(path, Path.GetDirectoryName(path) == Partial ? "21.0.0.0" : "21.1.0.0")
        );

        Assert.Equal(Complete, selected);
    }

    [Fact]
    public void MixedAssemblyIdentitiesCannotBeCombined()
    {
        var files = FilesIn(Partial, Both).ToHashSet();

        var exception = Assert.Throws<FileNotFoundException>(() =>
            OpennessDirectory.Select([Partial], files.Contains, path =>
                Identity(
                    path,
                    path.EndsWith(Both[0], StringComparison.Ordinal) ? "21.0.0.0" : "21.1.0.0"
                )
            )
        );

        Assert.Contains("21.0.0.0", exception.Message);
    }

    [Fact]
    public void WithoutACompleteFolderTheErrorNamesWhatWasChecked()
    {
        var files = FilesIn(Partial, Both[..1]).ToHashSet();

        var exception = Assert.Throws<FileNotFoundException>(() =>
            OpennessDirectory.Select([Partial, Later], files.Contains, CurrentIdentity)
        );

        Assert.Contains(Partial, exception.Message);
        Assert.Contains(Later, exception.Message);
        Assert.Contains("TiaPortalV21_1Dir", exception.Message);
    }

    private static IEnumerable<string> FilesIn(string folder, IEnumerable<string> names) =>
        names.Select(name => Path.Combine(folder, name));

    private static AssemblyName CurrentIdentity(string path) => Identity(path, "21.1.0.0");

    private static AssemblyName Identity(string path, string version) =>
        new(
            $"{Path.GetFileNameWithoutExtension(path)}, Version={version}, Culture=neutral, PublicKeyToken=29bfe5fdf4ba5d3b"
        );
}
