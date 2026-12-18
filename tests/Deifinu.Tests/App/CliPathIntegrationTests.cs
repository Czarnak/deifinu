using System.Text.Json;
using Deifinu.App.Installation;
using Microsoft.Win32;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class CliPathIntegrationTests
{
    private const string LocalAppData = @"C:\Profile\Local";
    private const string CliDirectory = LocalAppData + @"\DeifinuDesktop\current";

    [Theory]
    [InlineData(RegistryValueKind.String)]
    [InlineData(RegistryValueKind.ExpandString)]
    public void AddsAndRemovesOnlyItsRawTokenWithoutChangingTypeOrOtherEntries(RegistryValueKind kind)
    {
        const string original = "  %OTHER% ;\"D:\\Tools;Legacy\";C:\\Windows;";
        var fixture = new Fixture(original, kind);

        fixture.Install();
        fixture.Install();

        Assert.Equal(new UserPathSnapshot(original + ";" + CliDirectory, kind), fixture.Path.Value);
        Assert.Equal(CliPathJournalPhase.Owned, fixture.Store.Journal?.Phase);
        Assert.Single(fixture.Path.Writes);
        Assert.Equal(1, fixture.Path.Broadcasts);

        fixture.Uninstall();
        fixture.Uninstall();

        Assert.Equal(new UserPathSnapshot(original, kind), fixture.Path.Value);
        Assert.Null(fixture.Store.Journal);
        Assert.Equal(2, fixture.Path.Writes.Count);
        Assert.Equal(2, fixture.Path.Broadcasts);
    }

    [Theory]
    [InlineData("  \"%LOCALAPPDATA%\\DeifinuDesktop\\CURRENT\\\"  ")]
    [InlineData("c:/profile/local/deifinudesktop/current/.")]
    [InlineData("%TOOLS%")]
    public void ExistingEquivalentExpandableTokenRemainsUserOwned(string equivalent)
    {
        var fixture = new Fixture("C:\\Windows;" + equivalent);

        fixture.Install();
        fixture.Uninstall();

        Assert.Empty(fixture.Path.Writes);
        Assert.Null(fixture.Store.Journal);
        Assert.Equal(0, fixture.Path.Broadcasts);
    }

    [Fact]
    public void VariableTextInAPlainStringIsNotAnEquivalentUsableDirectory()
    {
        const string original = @"%LOCALAPPDATA%\DeifinuDesktop\current";
        var fixture = new Fixture(original, RegistryValueKind.String);

        fixture.Install();
        Assert.Equal(new UserPathSnapshot(original + ";" + CliDirectory, RegistryValueKind.String), fixture.Path.Value);
        fixture.Uninstall();
        Assert.Equal(new UserPathSnapshot(original, RegistryValueKind.String), fixture.Path.Value);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    public void MissingAndEmptyValuesAreRestoredDifferently(string? original)
    {
        var fixture = new Fixture(original);
        fixture.Install();
        Assert.Equal(CliDirectory, fixture.Path.Value.Raw);
        fixture.Uninstall();
        Assert.Equal(original, fixture.Path.Value.Raw);
    }

    [Fact]
    public void UnrelatedEditsAndNewValueKindSurviveUninstallation()
    {
        var fixture = new Fixture(@"C:\Original;C:\Windows");
        fixture.Install();
        fixture.Path.Value = new UserPathSnapshot(
            @"C:\Another;C:\Windows;" + CliDirectory + @";D:\New ", RegistryValueKind.String
        );

        fixture.Uninstall();

        Assert.Equal(new UserPathSnapshot(@"C:\Another;C:\Windows;D:\New ", RegistryValueKind.String), fixture.Path.Value);
        Assert.Null(fixture.Store.Journal);
    }

    [Theory]
    [InlineData(@"C:\Original;" + CliDirectory + ";" + CliDirectory)]
    [InlineData(@"C:\Original;" + CliDirectory + @";%LOCALAPPDATA%\DeifinuDesktop\current")]
    [InlineData("C:\\Original;\"" + CliDirectory + "\"")]
    [InlineData(@"C:\Different;" + CliDirectory)]
    public void AmbiguousOrEditedOwnedTokenIsNotRemoved(string edited)
    {
        var fixture = new Fixture(@"C:\Original");
        fixture.Install();
        fixture.Path.Value = fixture.Path.Value with { Raw = edited };

        fixture.Uninstall();

        Assert.Equal(edited, fixture.Path.Value.Raw);
        Assert.Single(fixture.Path.Writes);
        Assert.Null(fixture.Store.Journal);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void RecoversAnInstallWriteFailureBeforeOrAfterMutation(bool writtenBeforeException)
    {
        var fixture = new Fixture(@"C:\Original");
        fixture.Path.FailNextWrite = writtenBeforeException ? WriteFailure.After : WriteFailure.Before;

        Assert.Throws<IOException>(fixture.Install);
        Assert.Equal(CliPathJournalPhase.PendingAdd, fixture.Store.Journal?.Phase);
        fixture.Install();

        Assert.Equal(@"C:\Original;" + CliDirectory, fixture.Path.Value.Raw);
        Assert.Equal(CliPathJournalPhase.Owned, fixture.Store.Journal?.Phase);
        Assert.Single(fixture.Path.Writes);
        Assert.Equal(1, fixture.Path.Broadcasts);
    }

    [Fact]
    public void CanUninstallAfterRegistryMutationButFailedOwnershipConfirmation()
    {
        var fixture = new Fixture(null);
        fixture.Store.FailWhenWriting = CliPathJournalPhase.Owned;

        Assert.Throws<IOException>(fixture.Install);
        Assert.Equal(CliDirectory, fixture.Path.Value.Raw);
        Assert.Equal(CliPathJournalPhase.PendingAdd, fixture.Store.Journal?.Phase);
        fixture.Uninstall();

        Assert.Null(fixture.Path.Value.Raw);
        Assert.Equal(2, fixture.Path.Writes.Count);
        Assert.Null(fixture.Store.Journal);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void RecoversAnUninstallWriteFailureBeforeOrAfterMutation(bool writtenBeforeException)
    {
        var fixture = new Fixture(@"C:\Original");
        fixture.Install();
        fixture.Path.FailNextWrite = writtenBeforeException ? WriteFailure.After : WriteFailure.Before;

        Assert.Throws<IOException>(fixture.Uninstall);
        Assert.Equal(CliPathJournalPhase.PendingRemove, fixture.Store.Journal?.Phase);
        fixture.Uninstall();

        Assert.Equal(@"C:\Original", fixture.Path.Value.Raw);
        Assert.Equal(2, fixture.Path.Writes.Count);
        Assert.Equal(2, fixture.Path.Broadcasts);
        Assert.Null(fixture.Store.Journal);
    }

    [Fact]
    public void AnInterveningEditLeavesAnInterruptedInstallUnclaimed()
    {
        var fixture = new Fixture(@"C:\Original");
        fixture.Path.FailNextWrite = WriteFailure.After;
        Assert.Throws<IOException>(fixture.Install);
        fixture.Path.Value = fixture.Path.Value with { Raw = fixture.Path.Value.Raw + @";D:\New" };

        fixture.Uninstall();

        Assert.Equal(@"C:\Original;" + CliDirectory + @";D:\New", fixture.Path.Value.Raw);
        Assert.Single(fixture.Path.Writes);
        Assert.Null(fixture.Store.Journal);
    }

    [Fact]
    public void AChangeAfterJournalingAndBeforeWritingDoesNotGetOverwritten()
    {
        var fixture = new Fixture(@"C:\Original");
        fixture.Store.OnWrite = _ => fixture.Path.Value = fixture.Path.Value with { Raw = @"D:\UserEdit" };

        Assert.Throws<IOException>(fixture.Install);

        Assert.Equal(@"D:\UserEdit", fixture.Path.Value.Raw);
        Assert.Empty(fixture.Path.Writes);
        Assert.Null(fixture.Store.Journal);
    }

    [Fact]
    public void StoreSurvivesARecreatedHookWithoutKeepingTheOriginalPathInItsJournal()
    {
        using var settings = new ScratchSettings();
        var path = new FakePath(@"C:\MyOriginalTools", RegistryValueKind.ExpandString);
        new CliPathIntegration(path, new CliPathOwnershipStore(settings.Root.FullName)).Install(CliDirectory);
        var record = Path.Combine(settings.Root.FullName, CliPathOwnershipStore.JournalFileName);
        Assert.DoesNotContain("MyOriginalTools", File.ReadAllText(record));

        new CliPathIntegration(path, new CliPathOwnershipStore(settings.Root.FullName)).Uninstall(CliDirectory);

        Assert.Equal(@"C:\MyOriginalTools", path.Value.Raw);
        Assert.False(File.Exists(record));
    }

    [Fact]
    public void MalformedJournalMakesNoChangeAndIsPreserved()
    {
        using var settings = new ScratchSettings();
        var record = Path.Combine(settings.Root.FullName, CliPathOwnershipStore.JournalFileName);
        const string invalid = "{\"directory\":\"forged\",\"directory\":\"duplicate\"}";
        File.WriteAllText(record, invalid);
        var path = new FakePath(@"C:\Original", RegistryValueKind.ExpandString);

        Assert.Throws<InvalidDataException>(() =>
            new CliPathIntegration(path, new CliPathOwnershipStore(settings.Root.FullName)).Install(CliDirectory)
        );

        Assert.Empty(path.Writes);
        Assert.Equal(invalid, File.ReadAllText(record));
    }

    [Fact]
    public void UnsafeDirectorySyntaxAndMalformedExistingPathFailClosed()
    {
        var fixture = new Fixture(@"C:\Original");
        Assert.Throws<ArgumentException>(() => fixture.Logic.Install(@"C:\Path;Second"));
        Assert.Throws<InvalidDataException>(() => fixture.Logic.Install(@"C:\%OTHER%\Tools"));
        fixture.Path.Value = fixture.Path.Value with { Raw = "\"C:\\Unmatched" };
        Assert.Throws<InvalidDataException>(fixture.Install);
        fixture.Path.Value = new UserPathSnapshot(@"C:\Original", RegistryValueKind.Binary);
        Assert.Throws<InvalidDataException>(fixture.Install);
        Assert.Empty(fixture.Path.Writes);
        Assert.Null(fixture.Store.Journal);
    }

    private enum WriteFailure { None, Before, After }

    private sealed class Fixture(string? original, RegistryValueKind kind = RegistryValueKind.ExpandString)
    {
        internal FakePath Path { get; } = new(original, kind);
        internal MemoryOwnership Store { get; } = new();
        internal CliPathIntegration Logic => new(Path, Store);
        internal void Install() => Logic.Install(CliDirectory);
        internal void Uninstall() => Logic.Uninstall(CliDirectory);
    }

    private sealed class FakePath(string? original, RegistryValueKind kind) : IUserPathEnvironment
    {
        internal UserPathSnapshot Value { get; set; } = new(original, kind);
        internal WriteFailure FailNextWrite { get; set; }
        internal List<UserPathSnapshot> Writes { get; } = [];
        internal int Broadcasts { get; private set; }

        public UserPathSnapshot Read() => Value;

        public bool TryWrite(UserPathSnapshot expected, UserPathSnapshot replacement)
        {
            if (Value != expected)
            {
                return false;
            }

            var failure = FailNextWrite;
            FailNextWrite = WriteFailure.None;
            if (failure == WriteFailure.Before)
            {
                throw new IOException("Injected failure before mutation.");
            }

            Value = replacement;
            Writes.Add(replacement);
            if (failure == WriteFailure.After)
            {
                throw new IOException("Injected failure after mutation.");
            }

            return true;
        }

        public string Expand(string path) =>
            path.Replace("%LOCALAPPDATA%", LocalAppData, StringComparison.OrdinalIgnoreCase)
                .Replace("%TOOLS%", @"D:\Tools;" + CliDirectory, StringComparison.OrdinalIgnoreCase);

        public void BroadcastChange() => Broadcasts++;
    }

    private sealed class MemoryOwnership : ICliPathOwnershipStore
    {
        internal CliPathJournal? Journal { get; private set; }
        internal CliPathJournalPhase? FailWhenWriting { get; set; }
        internal Action<CliPathJournal>? OnWrite { get; set; }

        public IDisposable Acquire() => new MemoryStream();
        public CliPathJournal? Read() => Journal;

        public void Write(CliPathJournal journal)
        {
            if (FailWhenWriting == journal.Phase)
            {
                FailWhenWriting = null;
                throw new IOException("Injected ownership write failure.");
            }

            Journal = journal;
            OnWrite?.Invoke(journal);
        }

        public void Delete() => Journal = null;
    }

    private sealed class ScratchSettings : IDisposable
    {
        internal DirectoryInfo Root { get; } = Directory.CreateTempSubdirectory("deifinu-path-");
        public void Dispose() => Root.Delete(recursive: true);
    }
}
