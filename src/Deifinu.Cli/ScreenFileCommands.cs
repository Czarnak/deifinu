using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

internal sealed class ScreenFileCommands(TextWriter output, TemporaryWorkspaceStore workspaces)
{
    private const string Command = "edit screen-file";
    internal const string ScreenSuffix = ".screen.hmi.yml";
    internal const string TextSuffix = ".screen.TextLibrary.hmi.yml";
    internal const string EventSuffix = ".screen.VirtualEventModule.hmi.js";
    internal const string FontSuffix = ".screen.FontLibrary.hmi.yml";
    internal const string TriggerSuffix = ".screen.VirtualTriggerModule.hmi.js";
    internal static readonly string[] CompanionSuffixes =
    [
        TextSuffix,
        EventSuffix,
        FontSuffix,
        TriggerSuffix,
    ];
    private const int MaximumInputBytes = 32 * 1024 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    internal static readonly JsonSerializerOptions BridgeJson = new(JsonSerializerDefaults.Web);

    public int Run(ScreenFileOptions? options)
    {
        if (options is null)
        {
            return Fail(
                "invalid_arguments",
                "Use edit screen-file <source> --ops <batch.json> (--out <new-directory> | --dry-run).",
                exitCode: UsageError
            );
        }

        string? hash = null;
        try
        {
            var inputPath = Path.GetFullPath(options.ScreenFile);
            if (!inputPath.EndsWith(ScreenSuffix, StringComparison.OrdinalIgnoreCase))
            {
                return Fail(
                    "invalid_screen_file",
                    $"Choose a {ScreenSuffix} file exported by TIA Portal."
                );
            }

            var source = EditorFile.Read(inputPath);
            var stem = inputPath[..^ScreenSuffix.Length];
            var library = EditorFile.ReadIfPresent(stem + TextSuffix);
            var eventModule = EditorFile.ReadIfPresent(stem + EventSuffix);
            hash = Fingerprint(source.Bytes, library?.Bytes, eventModule?.Bytes);
            using var batch = JsonDocument.Parse(EditorFile.Read(options.BatchFile).Text);
            if (!IsValidBatch(batch.RootElement))
            {
                return Fail(
                    "invalid_batch",
                    "Supply a screen name, an operations array, and optionally a 64-digit hexadecimal expectHash.",
                    hash
                );
            }

            if (
                batch.RootElement.TryGetProperty("expectHash", out var expected)
                && !hash.Equals(expected.GetString(), StringComparison.OrdinalIgnoreCase)
            )
            {
                return Fail(
                    "stale_hash",
                    "The source screen, text library, or event module changed. Read it again before editing.",
                    hash
                );
            }

            var operationNames = batch
                .RootElement.GetProperty("operations")
                .EnumerateArray()
                .Where(operation => operation.ValueKind == JsonValueKind.Object)
                .Select(operation =>
                    operation.TryGetProperty("op", out var name)
                    && name.ValueKind == JsonValueKind.String
                        ? name.GetString()
                        : null
                )
                .ToArray();
            var readFont = operationNames.Any(name =>
                name is "pasteItems" or "duplicateSeries" or "setItemTexts" or "setItemFonts"
            );
            var fontLibrary = readFont ? EditorFile.ReadIfPresent(stem + FontSuffix) : null;
            var readTrigger = operationNames.Contains("setPropertyScript");
            var triggerModule = readTrigger ? EditorFile.ReadIfPresent(stem + TriggerSuffix) : null;
            var result = Edit(
                new BridgeRequest(
                    source.Text,
                    library?.Text,
                    batch.RootElement,
                    eventModule?.Text,
                    Path.GetFileName(stem),
                    fontLibrary?.Text,
                    TriggerModule: triggerModule?.Text
                )
            );
            if (result?.Source is null || result.Diagnostics is null)
            {
                return Fail("editor_failed", "The CLI editor returned an invalid response.", hash);
            }

            if (result.Diagnostics.Any(diagnostic => diagnostic.Severity == "error"))
            {
                return Report(Failure, [], hash, result.Diagnostics);
            }
            if (result.SeriesTags is { Length: > 0 })
            {
                return Fail(
                    "series_tags_require_project",
                    "Duplicate tag-bound items with edit apply on an editable project so the destination tags can be checked.",
                    hash
                );
            }
            if (
                result.FaceplateBindings?.Any(binding => binding.BindingKind == "structureTag")
                == true
            )
            {
                return Fail(
                    "faceplate_structure_requires_project",
                    "Bind faceplate structure tags with edit apply on an editable project so the interface and tag types can be checked.",
                    hash
                );
            }

            if (
                (library is not null && result.TextLibrary is null)
                || (eventModule is not null && result.EventModule is null)
                || (fontLibrary is not null && result.FontLibrary is null)
                || (triggerModule is not null && result.TriggerModule is null)
            )
            {
                return Fail(
                    "editor_failed",
                    "The CLI editor removed an existing screen companion.",
                    hash
                );
            }

            var changes = new List<string>(4);
            var sourceOutput = source.WithText(result.Source, changes);
            var libraryOutput = CompanionOutput(
                stem + TextSuffix,
                library,
                result.TextLibrary,
                changes
            );
            var eventOutput = CompanionOutput(
                stem + EventSuffix,
                eventModule,
                result.EventModule,
                changes
            );
            var fontOutput = CompanionOutput(
                stem + FontSuffix,
                fontLibrary,
                result.FontLibrary,
                changes
            );
            var triggerOutput = CompanionOutput(
                stem + TriggerSuffix,
                triggerModule,
                result.TriggerModule,
                changes
            );
            var newHash = Fingerprint(sourceOutput.Bytes, libraryOutput?.Bytes, eventOutput?.Bytes);
            if (options.OutputDirectory is { } destination)
            {
                WriteCopy(
                    destination,
                    [
                        sourceOutput,
                        libraryOutput,
                        eventOutput,
                        readFont ? fontOutput : EditorFile.ReadIfPresent(stem + FontSuffix),
                        readTrigger
                            ? triggerOutput
                            : EditorFile.ReadIfPresent(stem + TriggerSuffix),
                    ]
                );
            }

            return Report(Success, changes, newHash, result.Diagnostics, result.SeriesPreview);
        }
        catch (JsonException)
        {
            return Fail(
                "invalid_json",
                "Could not read the edit batch or the editor response as JSON.",
                hash
            );
        }
        catch (DecoderFallbackException)
        {
            return Fail("invalid_encoding", "Editor inputs must be valid UTF-8.", hash);
        }
        catch (InvalidOperationException exception)
        {
            return Fail("editor_failed", exception.Message, hash);
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            return Fail("file_error", exception.Message, hash);
        }
    }

    internal static BridgeResult Edit(BridgeRequest request) =>
        JsonSerializer.Deserialize<BridgeResult>(
            EditorScriptHost.EditScreen(JsonSerializer.Serialize(request, BridgeJson)),
            BridgeJson
        ) ?? throw new InvalidOperationException("The CLI editor returned an invalid response.");

    internal static EditorFile? CompanionOutput(
        string path,
        EditorFile? previous,
        string? text,
        List<string> changes
    )
    {
        if (previous is not null)
            return text is null
                ? throw new InvalidOperationException(
                    "The editor removed an existing screen companion."
                )
                : previous.WithText(text, changes);
        if (text is null)
            return null;

        var created = EditorFile.Create(path, text);
        changes.Add(created.Name);
        return created;
    }

    internal static bool IsValidBatch(JsonElement batch) =>
        batch.ValueKind == JsonValueKind.Object
        && batch.TryGetProperty("screen", out var screen)
        && screen.ValueKind == JsonValueKind.String
        && !string.IsNullOrWhiteSpace(screen.GetString())
        && batch.TryGetProperty("operations", out var operations)
        && operations.ValueKind == JsonValueKind.Array
        && (
            !batch.TryGetProperty("expectHash", out var hash)
            || (
                hash.ValueKind == JsonValueKind.String
                && hash.GetString() is { Length: 64 } text
                && text.All(Uri.IsHexDigit)
            )
        );

    private void WriteCopy(string requestedPath, IReadOnlyList<EditorFile?> package)
    {
        var destination = Path.TrimEndingDirectorySeparator(Path.GetFullPath(requestedPath));
        workspaces.RequireExternalOutputPath(destination);
        if (Path.Exists(destination))
        {
            throw new IOException("Choose a new directory for the edited screen copy.");
        }

        var parent = Path.GetDirectoryName(destination)
            ?? throw new IOException("Choose an output directory below the drive root.");
        if (!Directory.Exists(parent))
        {
            throw new DirectoryNotFoundException("The parent of the output directory must exist.");
        }

        var stage = Directory.CreateDirectory(
            Path.Combine(parent, $".deifinu-edit-{Guid.NewGuid():N}")
        );
        try
        {
            foreach (var file in package.OfType<EditorFile>())
            {
                File.WriteAllBytes(Path.Combine(stage.FullName, file.Name), file.Bytes);
            }

            Directory.Move(stage.FullName, destination);
        }
        finally
        {
            if (Directory.Exists(stage.FullName))
            {
                foreach (var file in package.OfType<EditorFile>())
                {
                    File.Delete(Path.Combine(stage.FullName, file.Name));
                }

                Directory.Delete(stage.FullName);
            }
        }
    }

    // Hash each stream separately to delimit the screen and its optional companion.
    internal static string Fingerprint(byte[] source, byte[]? library, byte[]? eventModule = null)
    {
        var sourceHash = SHA256.HashData(source);
        var hash = library is null
            ? sourceHash
            : SHA256.HashData([.. sourceHash, .. SHA256.HashData(library)]);
        return Convert.ToHexStringLower(
            eventModule is null
                ? hash
                : SHA256.HashData([.. hash, 0x45, .. SHA256.HashData(eventModule)])
        );
    }

    private int Fail(string code, string message, string? hash = null, int exitCode = Failure) =>
        Report(exitCode, [], hash, [new("error", code, message)]);

    private int Report(
        int exitCode,
        IReadOnlyList<string> changed,
        string? hash,
        IReadOnlyList<EditorDiagnostic> diagnostics,
        SeriesPreviewRow[]? seriesPreview = null
    )
    {
        output.WriteLine(
            ProtocolJson.Serialize(
                new ScreenFileReport(
                    "1.0",
                    Command,
                    exitCode == Success,
                    changed,
                    hash,
                    diagnostics,
                    seriesPreview is { Length: > 0 } ? new(seriesPreview) : null
                )
            )
        );
        return exitCode;
    }

    internal sealed record BridgeRequest(
        string Source,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TextLibrary,
        JsonElement Batch,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            string? EventModule = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            string? SourceStem = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            string? FontLibrary = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            IReadOnlyList<string>? ProjectLanguages = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            string? TriggerModule = null,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            IReadOnlyDictionary<string, JsonElement>? FaceplateEvents = null
    );

    internal sealed record BridgeResult(
        string? Source,
        string? TextLibrary,
        EditorDiagnostic[]? Diagnostics,
        string? EventModule = null,
        string? FontLibrary = null,
        ClipboardTagReference[]? PastedTags = null,
        IReadOnlyList<string>? LocalizedLanguages = null,
        IReadOnlyList<FaceplateInterfaceBinding>? FaceplateBindings = null,
        string? TriggerModule = null,
        ClipboardTagReference[]? SeriesTags = null,
        SeriesPreviewRow[]? SeriesPreview = null
    );

    internal sealed record ClipboardTagReference(string Item, string Tag, string? Property = null);

    internal sealed record SeriesPreviewRow(
        int Index,
        string Name,
        int Dx,
        int Dy,
        IReadOnlyList<SeriesPreviewTag> Tags,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            IReadOnlyList<string>? Children = null
    );

    internal sealed record SeriesPreviewTag(string Item, string From, string To);

    private sealed record ScreenFileReportData(IReadOnlyList<SeriesPreviewRow> SeriesPreview);

    private sealed record ScreenFileReport(
        string Contract,
        string Command,
        bool Ok,
        IReadOnlyList<string> Changed,
        string? Hash,
        IReadOnlyList<EditorDiagnostic> Diagnostics,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
            ScreenFileReportData? Data
    );

    internal sealed record FaceplateInterfaceBinding(
        string Item,
        string Layer,
        string FaceplateType,
        string InterfaceName,
        string BindingKind,
        string? Tag = null,
        string? DataType = null
    );

    internal sealed record EditorDiagnostic(
        string Severity,
        string Code,
        string Message,
        string? Screen = null,
        string? Item = null,
        string? Property = null,
        JsonElement? Value = null,
        string? Suggestion = null
    );

    internal sealed record EditorFile(string Name, byte[] Bytes, string Text, bool HasBom)
    {
        public static EditorFile Create(string path, string text) =>
            new(Path.GetFileName(path), Utf8.GetBytes(text), text, HasBom: false);

        public static EditorFile? ReadIfPresent(string path)
        {
            try
            {
                return Read(path);
            }
            catch (FileNotFoundException)
            {
                return null;
            }
        }

        public static EditorFile Read(string path)
        {
            using var file = File.OpenRead(path);
            if (file.Length > MaximumInputBytes)
            {
                throw new IOException(
                    $"{Path.GetFileName(path)} exceeds the 32 MiB editor input limit."
                );
            }

            var bytes = new byte[file.Length];
            file.ReadExactly(bytes);
            var hasBom = bytes.AsSpan().StartsWith(Encoding.UTF8.Preamble);
            var text = Utf8.GetString(bytes.AsSpan(hasBom ? Encoding.UTF8.Preamble.Length : 0));
            return new(Path.GetFileName(path), bytes, text, hasBom);
        }

        public EditorFile WithText(string text, List<string> changes)
        {
            if (Text.Equals(text, StringComparison.Ordinal))
            {
                return this;
            }

            changes.Add(Name);
            var encoded = Utf8.GetBytes(text);
            return this with
            {
                Text = text,
                Bytes = HasBom ? [.. Encoding.UTF8.Preamble, .. encoded] : encoded,
            };
        }
    }
}
