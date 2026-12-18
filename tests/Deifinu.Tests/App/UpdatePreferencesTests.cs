using Deifinu.App.Updates;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class UpdatePreferencesTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-updates-");

    [Fact]
    public void FreshPrivateAndPublicProfilesOnlyDifferBySource()
    {
        var privatePreferences = Open().Read();
        var publicPreferences = Open(publicUpdates: true).Read();

        Assert.Equal(new UpdatePreferences(UpdateSourceKind.None, null, true, false), privatePreferences);
        Assert.Equal(privatePreferences with { Source = UpdateSourceKind.GitHub }, publicPreferences);
        Assert.Empty(_root.EnumerateFileSystemInfos());
    }

    [Fact]
    public void TrustedShareAndIndependentOptionsSurviveAChangeOfBuildDefaults()
    {
        const string share = @"\\update-server\staged\beta";
        var preferences = new UpdatePreferences(UpdateSourceKind.LocalFolder, share, false, true);
        Open().Write(preferences);

        var publicStore = Open(publicUpdates: true);
        Assert.Equal(preferences, publicStore.Read());
        var disabled = preferences with { Source = UpdateSourceKind.None, CheckAtStartup = true };
        publicStore.Write(disabled);

        Assert.Equal(disabled, Open().Read());
        Assert.Equal(disabled, Open(publicUpdates: true).Read());
        Assert.Single(_root.EnumerateFileSystemInfos());
    }

    [Fact]
    public void AnExplicitGitHubChoicePersistsInPrivateBuilds()
    {
        var preferences = new UpdatePreferences(UpdateSourceKind.GitHub, null, false, false);

        Open().Write(preferences);

        Assert.Equal(preferences, Open().Read());
    }

    [Fact]
    public void StoreUsesTheModeSpecificSettingsRoot()
    {
        var local = Path.Combine(_root.FullName, "local");
        var roaming = Path.Combine(_root.FullName, "roaming");
        var portable = Path.Combine(_root.FullName, "portable");
        var installedPaths = ApplicationPaths.Resolve(ApplicationMode.Installed, local, roaming);
        var portablePaths = ApplicationPaths.Resolve(ApplicationMode.Portable, local, roaming, portable);
        var selected = new UpdatePreferences(UpdateSourceKind.LocalFolder, _root.FullName, false, true);

        new UpdatePreferenceStore(installedPaths).Write(selected);

        Assert.Equal(selected, new UpdatePreferenceStore(installedPaths).Read());
        Assert.False(Directory.Exists(installedPaths.DataRoot));
        Assert.False(Directory.Exists(portablePaths.SettingsRoot));
    }

    [Theory]
    [InlineData("null")]
    [InlineData("{}")]
    [InlineData("{")]
    [InlineData("""{"source":"gitHub","localFolder":null,"checkAtStartup":true}""")]
    [InlineData("""{"source":"futureSource","localFolder":null,"checkAtStartup":true,"includePrereleases":false}""")]
    [InlineData("""{"source":2,"localFolder":null,"checkAtStartup":true,"includePrereleases":false}""")]
    [InlineData("""{"source":"none","source":"gitHub","localFolder":null,"checkAtStartup":true,"includePrereleases":false}""")]
    [InlineData("""{"source":"localFolder","localFolder":"https://invalid.example/updates","checkAtStartup":true,"includePrereleases":true}""")]
    public void InvalidSavedPreferencesFailClosedEvenWithAPublicDefault(string contents)
    {
        File.WriteAllText(PreferencesFile, contents);

        Assert.Equal(UpdateSourceKind.None, Open(publicUpdates: true).Read().Source);
        Assert.Equal(contents, File.ReadAllText(PreferencesFile));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("relative")]
    [InlineData(@"C:relative")]
    [InlineData(@"\rooted-but-unqualified")]
    [InlineData("https://invalid.example/updates")]
    [InlineData(@"\\server")]
    [InlineData(@"\\.\pipe\updates")]
    [InlineData(@"C:\updates:alternate")]
    public void InvalidLocalSourceCannotOverwriteSavedPreferences(string? folder)
    {
        var store = Open();
        var saved = new UpdatePreferences(UpdateSourceKind.None, null, true, false);
        store.Write(saved);

        Assert.Throws<ArgumentException>(() => store.Write(saved with
        {
            Source = UpdateSourceKind.LocalFolder,
            LocalFolder = folder,
        }));

        Assert.Equal(saved, store.Read());
        Assert.Single(_root.EnumerateFileSystemInfos());
    }

    [Fact]
    public void AWriteFailureKeepsTheDestinationAndDeletesItsStagingFile()
    {
        var destination = Directory.CreateDirectory(PreferencesFile);
        var sentinel = Path.Combine(destination.FullName, "sentinel");
        File.WriteAllText(sentinel, "keep");

        var failure = Record.Exception(() =>
            Open().Write(new UpdatePreferences(UpdateSourceKind.GitHub, null, false, true))
        );

        Assert.True(failure is IOException or UnauthorizedAccessException);
        Assert.Equal("keep", File.ReadAllText(sentinel));
        Assert.Single(_root.EnumerateFileSystemInfos());
        Assert.Equal(UpdateSourceKind.None, Open(publicUpdates: true).Read().Source);
    }

    public void Dispose() => _root.Delete(recursive: true);

    private UpdatePreferenceStore Open(bool publicUpdates = false) =>
        new(_root.FullName, publicUpdates);

    private string PreferencesFile => Path.Combine(_root.FullName, "update-preferences.json");
}
