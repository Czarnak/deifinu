using Deifinu.Worker.Openness;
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

        var selected = OpennessDirectory.Select([Partial, Complete], files.Contains);

        Assert.Equal(Complete, selected);
    }

    [Fact]
    public void TheFirstCompleteFolderWins()
    {
        var files = FilesIn(Complete, Both).Concat(FilesIn(Later, Both)).ToHashSet();

        Assert.Equal(Complete, OpennessDirectory.Select([Complete, Later], files.Contains));
    }

    [Fact]
    public void WithoutACompleteFolderTheErrorNamesWhatWasChecked()
    {
        var files = FilesIn(Partial, Both[..1]).ToHashSet();

        var exception = Assert.Throws<FileNotFoundException>(() =>
            OpennessDirectory.Select([Partial, Later], files.Contains)
        );

        Assert.Contains(Partial, exception.Message);
        Assert.Contains(Later, exception.Message);
        Assert.Contains("TiaPortalV21Dir", exception.Message);
    }

    private static IEnumerable<string> FilesIn(string folder, IEnumerable<string> names) =>
        names.Select(name => Path.Combine(folder, name));
}
