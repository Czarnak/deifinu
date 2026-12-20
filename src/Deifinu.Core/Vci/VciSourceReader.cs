using System.Text;
using YamlDotNet.Core;
using YamlDotNet.Core.Events;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

internal sealed class VciSourceReader
{
    private const string SupportedVersion = "2.0";
    private const int BytesPerMiB = 1024 * 1024;
    private const int MaximumFileBytes = 32 * BytesPerMiB;
    private int _remainingBytes = 64 * BytesPerMiB;
    private int _remainingYamlEvents = 2_000_000;

    public VciSource Read(string file, string path, List<VciDiagnostic> diagnostics)
    {
        using var input = File.OpenRead(file);
        var length = input.Length;
        CheckSize(length);
        var bytes = new byte[(int)length];
        input.ReadExactly(bytes);
        if (input.ReadByte() != -1)
        {
            throw new IOException("A SIMATIC SD source file grew during ingestion.");
        }
        return Parse(bytes, path, diagnostics);
    }

    public VciSource Read(byte[] bytes, string path, List<VciDiagnostic> diagnostics)
    {
        CheckSize(bytes.Length);
        return Parse(bytes, path, diagnostics);
    }

    private VciSource Parse(byte[] bytes, string path, List<VciDiagnostic> diagnostics)
    {
        _remainingBytes -= bytes.Length;

        var libraryMetadata =
            path.EndsWith(".libinfo", StringComparison.OrdinalIgnoreCase)
            || path.EndsWith(".libint", StringComparison.OrdinalIgnoreCase);
        if (!path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase) && !libraryMetadata)
        {
            return new VciSource(path, bytes, null, false, null);
        }

        string? version = null;
        var directExport = false;
        YamlMappingNode? document = null;
        try
        {
            using var stream = new MemoryStream(bytes, writable: false);
            using var reader = new StreamReader(stream, new UTF8Encoding(false, true));
            var yaml = reader.ReadToEnd();
            (version, directExport) = ReadHeader(yaml);
            if (!libraryMetadata && version != SupportedVersion)
            {
                diagnostics.Add(
                    new(
                        "unsupported-format-version",
                        path,
                        "Expected the SIMATIC SD header #Version: 2.0."
                    )
                );
            }
            else
            {
                using var text = new StringReader(yaml);
                var parsed = new YamlStream();
                parsed.Load(new SimaticSdParser(text, this));
                if (parsed.Documents is [{ RootNode: YamlMappingNode mapping }])
                {
                    document = mapping;
                }
                else
                {
                    diagnostics.Add(
                        new("invalid-document", path, "Expected one YAML mapping document.")
                    );
                }
            }
        }
        catch (YamlException exception)
        {
            // Parser exceptions can quote source values. Report the location without the payload.
            diagnostics.Add(
                new(
                    "invalid-yaml",
                    path,
                    $"Invalid SIMATIC SD YAML at line {exception.Start.Line}."
                )
            );
        }
        catch (DecoderFallbackException)
        {
            diagnostics.Add(new("invalid-yaml", path, "Could not decode the SIMATIC SD text."));
        }

        return new VciSource(path, bytes, version, directExport, document);
    }

    private void CheckSize(long length)
    {
        if (length > MaximumFileBytes || length > _remainingBytes)
        {
            throw new IOException(
                "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
            );
        }
    }

    public static YamlNode? Property(YamlMappingNode? mapping, string name) =>
        mapping is not null && mapping.Children.TryGetValue(new YamlScalarNode(name), out var node)
            ? node
            : null;

    public static YamlMappingNode? Mapping(YamlMappingNode? mapping, string name) =>
        Property(mapping, name) as YamlMappingNode;

    public static (string Name, YamlMappingNode Screen)? ScreenRoot(VciSource source)
    {
        if (
            Mapping(source.Document, "Screens")?.Children is { Count: 1 } entries
            && entries.Single()
                is {
                    Key: YamlScalarNode { Value: { Length: > 0 } name },
                    Value: YamlMappingNode screen,
                }
        )
        {
            return (name, screen);
        }

        return null;
    }

    private static (string? Version, bool DirectExport) ReadHeader(string yaml)
    {
        using var reader = new StringReader(yaml);
        const string versionMarker = "#Version:";
        string? version = null;
        var directExport = false;
        while (reader.ReadLine() is { } line)
        {
            var header = line.Trim();
            if (header.Length != 0 && !header.StartsWith('#'))
            {
                break;
            }
            if (header.StartsWith(versionMarker, StringComparison.Ordinal))
            {
                version = header[versionMarker.Length..].Trim();
            }
            directExport |= header == "#DirectExport";
        }
        return (version, directExport);
    }

    // SIMATIC SD's exported trees use no aliases. Bound mapping and sequence nesting
    // before passing events to the recursive representation model.
    private sealed class SimaticSdParser(TextReader reader, VciSourceReader workspace) : IParser
    {
        private readonly Parser _parser = new(reader);
        private int _depth;

        public ParsingEvent? Current => _parser.Current;

        public bool MoveNext()
        {
            if (!_parser.MoveNext())
            {
                return false;
            }
            if (--workspace._remainingYamlEvents < 0)
            {
                throw new IOException(
                    "SIMATIC SD workspace exceeds the 2,000,000 YAML event limit."
                );
            }

            var current = _parser.Current!;
            if (current is AnchorAlias)
            {
                throw new YamlException(
                    current.Start,
                    current.End,
                    "YAML aliases are unsupported."
                );
            }
            if (current is MappingStart or SequenceStart && ++_depth > 100)
            {
                throw new YamlException(current.Start, current.End, "YAML nesting is too deep.");
            }
            if (current is MappingEnd or SequenceEnd)
            {
                _depth--;
            }
            return true;
        }
    }
}
