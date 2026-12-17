using System.IO;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32;

namespace Deifinu.App.Installation;

internal readonly record struct UserPathSnapshot(string? Raw, RegistryValueKind Kind);

internal interface IUserPathEnvironment
{
    UserPathSnapshot Read();
    bool TryWrite(UserPathSnapshot expected, UserPathSnapshot replacement);
    string Expand(string path);
    void BroadcastChange();
}

internal sealed class CliPathIntegration(IUserPathEnvironment environment, ICliPathOwnershipStore store)
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    internal void Install(string directory)
    {
        directory = NormalizeInstallationDirectory(directory);
        using var lease = store.Acquire();
        var current = environment.Read();
        if (current.Kind == RegistryValueKind.ExpandString && ContainsVariableReference(directory))
        {
            throw new InvalidDataException("The installed CLI directory would be expanded in the user PATH.");
        }

        if (!TryRecover(directory, current, out var owner))
        {
            return;
        }

        var raw = current.Raw ?? string.Empty;
        var entries = Split(raw);
        var matches = FindEquivalent(raw, entries, directory, current.Kind);
        if (matches.Count > 0)
        {
            if (owner is not null && !TryIdentifyOwned(raw, entries, matches, owner, out _))
            {
                store.Delete();
            }

            return;
        }

        var next = current with { Raw = raw.Length == 0 ? directory : raw + ";" + directory };
        var pending = new CliPathJournal(
            directory,
            CliPathJournalPhase.PendingAdd,
            Fingerprint(current),
            Fingerprint(next),
            current.Raw is null,
            current.Kind,
            entries.Count == 0 ? null : Hash(entries[^1].GetText(raw))
        );
        Replace(current, next, pending, owner, keepOwnership: true);
    }

    internal void Uninstall(string directory)
    {
        directory = NormalizeInstallationDirectory(directory);
        using var lease = store.Acquire();
        var current = environment.Read();
        if (!TryRecover(directory, current, out var owner) || owner is null)
        {
            return;
        }

        var raw = current.Raw ?? string.Empty;
        var entries = Split(raw);
        var matches = FindEquivalent(raw, entries, directory, current.Kind);
        if (!TryIdentifyOwned(raw, entries, matches, owner, out var index))
        {
            store.Delete();
            return;
        }

        var entry = entries[index];
        var updatedRaw = index > 0
            ? raw.Remove(entry.Start - 1, entry.Length + 1)
            : raw.Remove(0, entries.Count > 1 ? entry.Length + 1 : entry.Length);
        var next = current with
        {
            Raw = entries.Count == 1 && owner.BeforeWasMissing && current.Kind == owner.AddedKind
                ? null
                : updatedRaw,
        };
        var pending = owner with
        {
            Phase = CliPathJournalPhase.PendingRemove,
            BeforeFingerprint = Fingerprint(current),
            AfterFingerprint = Fingerprint(next),
        };
        Replace(current, next, pending, owner, keepOwnership: false);
    }

    private bool TryRecover(string directory, UserPathSnapshot current, out CliPathJournal? owner)
    {
        ValidateSnapshot(current);
        owner = store.Read();
        if (owner is null)
        {
            return true;
        }

        if (!string.Equals(owner.Directory, directory, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (owner.Phase == CliPathJournalPhase.Owned)
        {
            return true;
        }

        var fingerprint = Fingerprint(current);
        var changed = fingerprint == owner.AfterFingerprint;
        if (!changed && fingerprint != owner.BeforeFingerprint)
        {
            // An intervening edit makes the interrupted operation impossible to attribute.
            store.Delete();
            owner = null;
            return false;
        }

        try
        {
            var keep = owner.Phase == CliPathJournalPhase.PendingAdd ? changed : !changed;
            owner = keep ? owner with { Phase = CliPathJournalPhase.Owned } : null;
            SaveOwnership(owner);
        }
        finally
        {
            if (changed)
            {
                environment.BroadcastChange();
            }
        }

        return true;
    }

    private void Replace(
        UserPathSnapshot before,
        UserPathSnapshot after,
        CliPathJournal pending,
        CliPathJournal? previousOwner,
        bool keepOwnership
    )
    {
        store.Write(pending);
        // A write that throws may have committed in Windows. The pending marker remains for recovery.
        if (!environment.TryWrite(before, after))
        {
            SaveOwnership(previousOwner);
            throw new IOException("The user PATH changed before Deifinu could update it.");
        }

        try
        {
            if (Fingerprint(environment.Read()) != pending.AfterFingerprint)
            {
                store.Delete();
                throw new IOException("The user PATH changed before Deifinu could confirm the update.");
            }

            SaveOwnership(keepOwnership ? pending with { Phase = CliPathJournalPhase.Owned } : null);
        }
        finally
        {
            environment.BroadcastChange();
        }
    }

    private void SaveOwnership(CliPathJournal? owner)
    {
        if (owner is null)
        {
            store.Delete();
        }
        else
        {
            store.Write(owner);
        }
    }

    private List<int> FindEquivalent(
        string raw, IReadOnlyList<PathEntry> entries, string directory, RegistryValueKind kind
    )
    {
        var matches = new List<int>();
        for (var index = 0; index < entries.Count; index++)
        {
            var token = entries[index].GetText(raw);
            var resolved = kind == RegistryValueKind.ExpandString ? environment.Expand(token) : token;
            if (Split(resolved).Any(path => string.Equals(
                NormalizePath(Unquote(path.GetText(resolved))), directory, StringComparison.OrdinalIgnoreCase
            )))
            {
                matches.Add(index);
            }
        }

        return matches;
    }

    private static bool TryIdentifyOwned(
        string raw,
        IReadOnlyList<PathEntry> entries,
        IReadOnlyList<int> matches,
        CliPathJournal owner,
        out int index
    )
    {
        index = matches.Count == 1 ? matches[0] : -1;
        if (index < 0 || !string.Equals(entries[index].GetText(raw), owner.Directory, StringComparison.Ordinal))
        {
            return false;
        }

        // The raw token and its original insertion point must still identify the same entry.
        return owner.PredecessorFingerprint is null
            ? index == 0
            : index > 0 && Hash(entries[index - 1].GetText(raw)) == owner.PredecessorFingerprint;
    }

    private static List<PathEntry> Split(string raw)
    {
        if (raw.IndexOfAny(['\0', '\r', '\n']) >= 0)
        {
            throw new InvalidDataException("The user PATH contains unsupported control characters.");
        }

        var entries = new List<PathEntry>();
        if (raw.Length == 0)
        {
            return entries;
        }

        var start = 0;
        var quoted = false;
        for (var index = 0; index < raw.Length; index++)
        {
            if (raw[index] == '"')
            {
                quoted = !quoted;
            }

            if (raw[index] == ';' && !quoted)
            {
                entries.Add(new(start, index - start));
                start = index + 1;
            }
        }

        if (quoted)
        {
            throw new InvalidDataException("The user PATH contains unmatched quotes.");
        }

        entries.Add(new(start, raw.Length - start));
        return entries;
    }

    private static string Unquote(string value)
    {
        var trimmed = value.Trim();
        return trimmed.Length >= 2 && trimmed[0] == '"' && trimmed[^1] == '"' ? trimmed[1..^1] : trimmed;
    }

    private static string NormalizeInstallationDirectory(string directory) =>
        NormalizePath(directory) ?? throw new ArgumentException(
            "The installed CLI directory cannot be represented safely in the user PATH.", nameof(directory)
        );

    private static string? NormalizePath(string path)
    {
        if (path.IndexOfAny([';', '"', '\0', '\r', '\n']) >= 0 || !Path.IsPathFullyQualified(path))
        {
            return null;
        }

        try
        {
            return Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return null;
        }
    }

    private static void ValidateSnapshot(UserPathSnapshot snapshot)
    {
        if (snapshot.Kind is not (RegistryValueKind.String or RegistryValueKind.ExpandString))
        {
            throw new InvalidDataException("The user PATH registry value has an unsupported type.");
        }
    }

    private static string Fingerprint(UserPathSnapshot snapshot)
    {
        ValidateSnapshot(snapshot);
        if (snapshot.Raw is null)
        {
            return Hash("missing");
        }

        var prefix = snapshot.Kind == RegistryValueKind.ExpandString ? "expand:" : "string:";
        return Hash(prefix + snapshot.Raw);
    }

    internal static bool ContainsVariableReference(string path) => path.IndexOf('%') != path.LastIndexOf('%');

    private static string Hash(string value) => Convert.ToHexString(SHA256.HashData(StrictUtf8.GetBytes(value)));

    private readonly record struct PathEntry(int Start, int Length)
    {
        internal string GetText(string source) => source.Substring(Start, Length);
    }
}
