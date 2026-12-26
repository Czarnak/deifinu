using System.Security.Cryptography;
using Deifinu.Core.Editor;
using static Deifinu.Cli.ScreenFileCommands;

namespace Deifinu.Cli;

internal sealed record ScreenPackage(
    string Path,
    string Stem,
    EditorFile Source,
    EditorFile? Library,
    EditorFile? FontLibrary,
    EditorFile? EventModule,
    EditorFile? TriggerModule
)
{
    public const string StaleMessage =
        "The screen or one of its companion files changed. Read the screen package again before editing.";

    private static readonly string[] Suffixes =
        [ScreenSuffix, TextSuffix, FontSuffix, EventSuffix, TriggerSuffix];

    public string Hash => Fingerprint(
        Source.Bytes, Library?.Bytes, FontLibrary?.Bytes, EventModule?.Bytes, TriggerModule?.Bytes
    );

    public static ScreenPackage Read(
        string path,
        IEnumerable<string> sources,
        IReadOnlyList<string> resources,
        Func<string, EditorFile> read,
        IEnumerable<string>? occupied = null
    )
    {
        var stem = path[..^ScreenSuffix.Length];
        var prefix = stem + ".screen.";
        bool IsSibling(string member) =>
            member.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
            && !member.AsSpan(stem.Length).Contains('/');

        var matches = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var member in sources)
        {
            if (!IsSibling(member))
                continue;

            var suffix = member[stem.Length..];
            if (!Suffixes.Contains(suffix, StringComparer.OrdinalIgnoreCase)
                || resources.Contains(member, StringComparer.OrdinalIgnoreCase)
                || !matches.TryAdd(suffix, member))
            {
                throw new EditorProjectException(
                    "unsupported_screen_companion",
                    $"The screen package contains an ambiguous, unsupported or shared file '{member}'."
                );
            }
        }

        foreach (var member in occupied ?? [])
        {
            if (IsSibling(member) && !matches.Values.Contains(member, StringComparer.Ordinal))
                throw new EditorProjectException(
                    "untracked_screen_companion",
                    $"The retained screen package does not declare '{member}'."
                );
        }

        EditorFile? Optional(string suffix) =>
            matches.TryGetValue(suffix, out var member) ? read(member) : null;
        return new(
            path,
            stem,
            Optional(ScreenSuffix) ?? throw new IOException("The screen package has no primary source."),
            Optional(TextSuffix),
            Optional(FontSuffix),
            Optional(EventSuffix),
            Optional(TriggerSuffix)
        );
    }

    // The bridge may add companions, but cannot drop an existing one.
    public ScreenPackage? WithEdits(BridgeResult result, List<string> changes)
    {
        if (
            result.Source is null
            || (Library is not null && result.TextLibrary is null)
            || (EventModule is not null && result.EventModule is null)
            || (FontLibrary is not null && result.FontLibrary is null)
            || (TriggerModule is not null && result.TriggerModule is null)
        )
            return null;

        return this with
        {
            Source = Source.WithText(result.Source, changes),
            Library = Companion(Library, TextSuffix, result.TextLibrary),
            EventModule = Companion(EventModule, EventSuffix, result.EventModule),
            FontLibrary = Companion(FontLibrary, FontSuffix, result.FontLibrary),
            TriggerModule = Companion(TriggerModule, TriggerSuffix, result.TriggerModule),
        };

        EditorFile? Companion(EditorFile? previous, string suffix, string? text)
        {
            if (text is null)
                return null;
            if (previous is not null)
                return previous.WithText(text, changes);

            var created = EditorFile.Create(Stem + suffix, text);
            changes.Add(created.Name);
            return created;
        }
    }

    // See docs/architecture.md. Each present role contributes a marker and one fixed-size digest.
    public static string Fingerprint(
        byte[] source, byte[]? text, byte[]? font, byte[]? events, byte[]? trigger
    )
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var bytes in new[] { source, text, font, events, trigger })
        {
            hash.AppendData([(byte)(bytes is null ? 0 : 1)]);
            if (bytes is not null)
                hash.AppendData(SHA256.HashData(bytes));
        }
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }
}
