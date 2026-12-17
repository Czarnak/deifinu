using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Win32;

namespace Deifinu.App.Installation;

internal enum CliPathJournalPhase
{
    PendingAdd,
    Owned,
    PendingRemove,
}

internal sealed record CliPathJournal(
    string Directory,
    CliPathJournalPhase Phase,
    string BeforeFingerprint,
    string AfterFingerprint,
    bool BeforeWasMissing,
    RegistryValueKind AddedKind,
    string? PredecessorFingerprint
);

internal interface ICliPathOwnershipStore
{
    IDisposable Acquire();
    CliPathJournal? Read();
    void Write(CliPathJournal journal);
    void Delete();
}

internal sealed class CliPathOwnershipStore(string settingsRoot) : ICliPathOwnershipStore
{
    internal const string JournalFileName = "cli-path-ownership.json";
    private const int MaximumJournalBytes = 32 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        AllowDuplicateProperties = false,
        RespectRequiredConstructorParameters = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        WriteIndented = true,
        Converters =
        {
            new JsonStringEnumConverter<CliPathJournalPhase>(JsonNamingPolicy.CamelCase, allowIntegerValues: false),
        },
    };

    private readonly string _journalPath = Path.Combine(settingsRoot, JournalFileName);

    public IDisposable Acquire()
    {
        Directory.CreateDirectory(settingsRoot);
        if (File.GetAttributes(settingsRoot).HasFlag(FileAttributes.ReparsePoint))
        {
            throw new IOException("The PATH ownership directory is linked.");
        }

        var lockPath = Path.Combine(settingsRoot, "cli-path-ownership.lock");
        EnsureRegularFileOrMissing(lockPath);
        return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
    }

    public CliPathJournal? Read()
    {
        EnsureRegularFileOrMissing(_journalPath);
        try
        {
            using var stream = File.Open(_journalPath, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (stream.Length > MaximumJournalBytes)
            {
                throw new InvalidDataException("The PATH ownership record is too large.");
            }

            var journal = JsonSerializer.Deserialize<CliPathJournal>(stream, Json);
            if (journal is null)
            {
                throw new InvalidDataException("The PATH ownership record is empty.");
            }

            Validate(journal);
            return journal;
        }
        catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
        catch (JsonException exception)
        {
            throw new InvalidDataException("The PATH ownership record is malformed.", exception);
        }
    }

    public void Write(CliPathJournal journal)
    {
        Validate(journal);
        EnsureRegularFileOrMissing(_journalPath);
        var payload = JsonSerializer.SerializeToUtf8Bytes(journal, Json);
        if (payload.Length > MaximumJournalBytes)
        {
            throw new InvalidDataException("The PATH ownership record is too large.");
        }

        var staging = Path.Combine(settingsRoot, $".cli-path-{Guid.NewGuid():N}.tmp");
        try
        {
            using (var stream = File.Open(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(payload);
                stream.Flush(flushToDisk: true);
            }

            File.Move(staging, _journalPath, overwrite: true);
        }
        finally
        {
            try
            {
                File.Delete(staging);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
            {
                // Preserve the record write failure if cleanup is also denied.
            }
        }
    }

    public void Delete()
    {
        EnsureRegularFileOrMissing(_journalPath);
        File.Delete(_journalPath);
    }

    private static void Validate(CliPathJournal journal)
    {
        if (
            string.IsNullOrEmpty(journal.Directory)
            || journal.Directory.IndexOfAny([';', '"', '\0', '\r', '\n']) >= 0
            || !Path.IsPathFullyQualified(journal.Directory)
            || !Enum.IsDefined(journal.Phase)
            || journal.AddedKind is not (RegistryValueKind.String or RegistryValueKind.ExpandString)
            || (journal.AddedKind == RegistryValueKind.ExpandString
                && CliPathIntegration.ContainsVariableReference(journal.Directory))
            || !IsFingerprint(journal.BeforeFingerprint)
            || !IsFingerprint(journal.AfterFingerprint)
            || journal.BeforeFingerprint == journal.AfterFingerprint
            || (journal.PredecessorFingerprint is not null
                && (journal.BeforeWasMissing || !IsFingerprint(journal.PredecessorFingerprint)))
        )
        {
            throw new InvalidDataException("The PATH ownership record is invalid.");
        }
    }

    private static bool IsFingerprint(string? value) =>
        value is { Length: 64 } && value.All(char.IsAsciiHexDigit);

    private static void EnsureRegularFileOrMissing(string path)
    {
        try
        {
            if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
            {
                throw new IOException("The PATH ownership file is not a regular file.");
            }
        }
        catch (Exception exception) when (exception is FileNotFoundException or DirectoryNotFoundException) { }
    }
}
