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
            var library = EditorFile.ReadIfPresent(inputPath[..^ScreenSuffix.Length] + TextSuffix);
            hash = Fingerprint(source.Bytes, library?.Bytes);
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
                    "The source screen or its text library changed. Read it again before editing.",
                    hash
                );
            }

            var result = Edit(new BridgeRequest(source.Text, library?.Text, batch.RootElement));
            if (result?.Source is null || result.Diagnostics is null)
            {
                return Fail("editor_failed", "The CLI editor returned an invalid response.", hash);
            }

            if (result.Diagnostics.Any(diagnostic => diagnostic.Severity == "error"))
            {
                return Report(Failure, [], hash, result.Diagnostics);
            }

            if ((library is null) != (result.TextLibrary is null))
            {
                return Fail(
                    "editor_failed",
                    "The CLI editor returned an unexpected text library.",
                    hash
                );
            }

            var changes = new List<string>(2);
            var sourceOutput = source.WithText(result.Source, changes);
            var libraryOutput = library?.WithText(result.TextLibrary!, changes);
            var newHash = Fingerprint(sourceOutput.Bytes, libraryOutput?.Bytes);
            if (options.OutputDirectory is { } destination)
            {
                WriteCopy(destination, sourceOutput, libraryOutput);
            }

            return Report(Success, changes, newHash, result.Diagnostics);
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

    private void WriteCopy(string requestedPath, EditorFile source, EditorFile? library)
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
        var stagedScreen = Path.Combine(stage.FullName, source.Name);
        var stagedLibrary = library is null ? null : Path.Combine(stage.FullName, library.Name);
        try
        {
            File.WriteAllBytes(stagedScreen, source.Bytes);
            if (stagedLibrary is not null)
            {
                File.WriteAllBytes(stagedLibrary, library!.Bytes);
            }

            Directory.Move(stage.FullName, destination);
        }
        finally
        {
            if (Directory.Exists(stage.FullName))
            {
                File.Delete(stagedScreen);
                if (stagedLibrary is not null)
                {
                    File.Delete(stagedLibrary);
                }

                Directory.Delete(stage.FullName);
            }
        }
    }

    // Hash each stream separately to delimit the screen and its optional companion.
    internal static string Fingerprint(byte[] source, byte[]? library)
    {
        var sourceHash = SHA256.HashData(source);
        return Convert.ToHexStringLower(
            library is null
                ? sourceHash
                : SHA256.HashData([.. sourceHash, .. SHA256.HashData(library)])
        );
    }

    private int Fail(string code, string message, string? hash = null, int exitCode = Failure) =>
        Report(exitCode, [], hash, [new("error", code, message)]);

    private int Report(
        int exitCode,
        IReadOnlyList<string> changed,
        string? hash,
        IReadOnlyList<EditorDiagnostic> diagnostics
    )
    {
        output.WriteLine(
            ProtocolJson.Serialize(
                new
                {
                    contract = "1.0",
                    command = Command,
                    ok = exitCode == Success,
                    changed,
                    hash,
                    diagnostics,
                }
            )
        );
        return exitCode;
    }

    internal sealed record BridgeRequest(
        string Source,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? TextLibrary,
        JsonElement Batch
    );

    internal sealed record BridgeResult(
        string? Source,
        string? TextLibrary,
        EditorDiagnostic[]? Diagnostics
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
