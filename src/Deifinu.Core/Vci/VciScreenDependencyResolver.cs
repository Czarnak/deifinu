using System.Globalization;
using System.Text;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

internal static class VciScreenDependencyResolver
{
    private const string ScreenWindow = "Screen window";
    private const string PopUp = "Pop-up";
    private const string ScreenChange = "Screen change";

    public static IReadOnlyList<VciSessionScreen> Resolve(IReadOnlyList<VciScreenPackage> packages)
    {
        var screens = packages.Select(ReadScreen).OfType<Screen>().ToArray();
        var byScope = screens
            .GroupBy(screen => screen.Scope, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                group => group.Key,
                group => group.ToLookup(screen => screen.Name, StringComparer.OrdinalIgnoreCase),
                StringComparer.OrdinalIgnoreCase
            );
        return screens.Select(screen => Resolve(screen, byScope[screen.Scope])).ToArray();
    }

    /// <summary>
    /// Screen names that screens reference but that no screen of their device or folder has. Computed and
    /// unsupported targets are not included.
    /// </summary>
    public static IReadOnlySet<string> MissingTargets(IReadOnlyList<VciScreenPackage> packages)
    {
        var screens = packages.Select(ReadScreen).OfType<Screen>().ToArray();
        var names = screens
            .GroupBy(screen => screen.Scope, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(
                group => group.Key,
                group =>
                    group.Select(screen => screen.Name).ToHashSet(StringComparer.OrdinalIgnoreCase),
                StringComparer.OrdinalIgnoreCase
            );
        var missing = new HashSet<string>(StringComparer.Ordinal);
        foreach (var screen in screens)
        {
            foreach (var reference in References(screen))
            {
                if (reference.Target is { } target && !names[screen.Scope].Contains(target))
                {
                    missing.Add(target);
                }
            }
        }

        return missing;
    }

    private static Screen? ReadScreen(VciScreenPackage package)
    {
        return VciSourceReader.ScreenRoot(package.Screen) is { } root
            ? new(package, root.Name, Scope(package), root.Screen)
            : null;
    }

    public static string Scope(VciScreenPackage package) =>
        VciDeviceResources.ScreenDevice(package) is { } device
            ? "device:" + device
            : "folder:" + package.Screen.Path[..(package.Screen.Path.LastIndexOf('/') + 1)];

    private static VciSessionScreen Resolve(Screen screen, ILookup<string, Screen> byName)
    {
        var dependencies = new HashSet<VciScreenDependency>();
        var diagnostics = new HashSet<string>(StringComparer.Ordinal);
        foreach (var reference in References(screen))
        {
            if (reference.Target is null)
            {
                diagnostics.Add(
                    $"{reference.Reason} target is computed or unsupported. Select the target screen manually."
                );
                continue;
            }

            var candidates = byName[reference.Target];
            var matches = candidates
                .Where(candidate => candidate.Name == reference.Target)
                .Take(2)
                .ToArray();
            if (matches.Length == 0)
            {
                matches = candidates.Take(2).ToArray();
            }
            if (matches.Length == 0)
            {
                diagnostics.Add(
                    $"{reference.Reason} target “{reference.Target}” was not found in the source device or folder."
                );
            }
            else if (matches.Length > 1)
            {
                diagnostics.Add(
                    $"{reference.Reason} target “{reference.Target}” is ambiguous. Select the target screen manually."
                );
            }
            else if (matches[0].Package.Screen.Path != screen.Package.Screen.Path)
            {
                dependencies.Add(new(matches[0].Package.Screen.Path, reference.Reason));
            }
        }

        return new(
            screen.Package.Screen.Path,
            screen.Name,
            dependencies
                .OrderBy(dependency => dependency.Path, StringComparer.Ordinal)
                .ThenBy(dependency => dependency.Reason, StringComparer.Ordinal)
                .ToArray(),
            diagnostics.Order(StringComparer.Ordinal).ToArray()
        );
    }

    private static IEnumerable<Reference> References(Screen screen)
    {
        foreach (var reference in WindowReferences(screen.Properties))
        {
            yield return reference;
        }
        foreach (var module in new[] { screen.Package.EventModule, screen.Package.TriggerModule })
        {
            if (module is not null)
            {
                foreach (
                    var reference in ScriptReferences(Encoding.UTF8.GetString(module.Content.Span))
                )
                {
                    yield return reference;
                }
            }
        }
    }

    private static IEnumerable<Reference> WindowReferences(YamlMappingNode node)
    {
        if (
            (VciSourceReader.Property(node, "ObjectType") as YamlScalarNode)?.Value
            == "HmiScreenWindow"
        )
        {
            var target = VciSourceReader.Property(node, "Screen");
            if (target is YamlScalarNode { Value: { Length: > 0 } name })
            {
                yield return new(name, ScreenWindow);
            }
            else if (target is not null and not YamlScalarNode)
            {
                yield return new(null, ScreenWindow);
            }
        }

        foreach (var section in new[] { "Layers", "Items" })
        {
            if (VciSourceReader.Mapping(node, section) is { } children)
            {
                foreach (var child in children.Children.Values.OfType<YamlMappingNode>())
                {
                    foreach (var reference in WindowReferences(child))
                    {
                        yield return reference;
                    }
                }
            }
        }
    }

    private static IEnumerable<Reference> ScriptReferences(string script)
    {
        var reader = new ScriptReader(script);
        var previous = default(Token);
        while (reader.Read(out var token))
        {
            var call = reader;
            if (
                !previous.Is(script, ".") && ScriptCallReason(token, script, ref call) is { } reason
            )
            {
                // ChangeScreen takes the screen name first. The pop-up variants take it second.
                var target =
                    reason == PopUp
                        ? ReadPopUpTarget(call, script)
                        : ReadLiteralTarget(call, script);
                yield return new(target, reason);
            }
            previous = token;
        }
    }

    internal static IEnumerable<(string? Target, string Reason)> ScriptTargets(string script) =>
        ScriptReferences(script).Select(reference => (reference.Target, reference.Reason));

    private static string? ScriptCallReason(Token head, string script, ref ScriptReader reader)
    {
        if (head.Is(script, "HMIRuntime"))
        {
            if (!reader.Take(".") || !reader.Take("UI"))
            {
                return null;
            }
        }
        else if (!head.Is(script, "UI"))
        {
            return null;
        }

        if (
            !reader.Take(".")
            || !reader.Take("SysFct")
            || !reader.Take(".")
            || !reader.Read(out var name)
            || !reader.Take("(")
        )
        {
            return null;
        }

        if (name.Is(script, "OpenScreenInPopup") || name.Is(script, "OpenScreenInPopupAsync"))
        {
            return PopUp;
        }
        return name.Is(script, "ChangeScreen") || name.Is(script, "ChangeScreenAsync")
            ? ScreenChange
            : null;
    }

    private static string? ReadLiteralTarget(ScriptReader reader, string script) =>
        reader.Read(out var value)
        && value.Kind == TokenKind.String
        && reader.Read(out var end)
        && (end.Is(script, ",") || end.Is(script, ")"))
            ? DecodeString(script.AsSpan(value.Start + 1, value.Length - 2))
            : null;

    private static string? ReadPopUpTarget(ScriptReader reader, string script)
    {
        // The first argument may itself be a call or a compound expression.
        Span<char> closers = stackalloc char[64];
        var depth = 0;
        for (var count = 0; count < 2048 && reader.Read(out var token); count++)
        {
            if (token.Kind != TokenKind.Punctuation)
            {
                continue;
            }
            var character = script[token.Start];
            if (character == ',' && depth == 0)
            {
                return ReadLiteralTarget(reader, script);
            }
            if (character is '(' or '[' or '{')
            {
                if (depth == closers.Length)
                {
                    return null;
                }
                closers[depth++] =
                    character == '(' ? ')'
                    : character == '[' ? ']'
                    : '}';
            }
            else if (character is ')' or ']' or '}')
            {
                if (depth == 0 || closers[--depth] != character)
                {
                    return null;
                }
            }
        }
        return null;
    }

    private static string? DecodeString(ReadOnlySpan<char> value)
    {
        if (value.IsEmpty)
        {
            return null;
        }
        if (!value.Contains('\\'))
        {
            return value.ToString();
        }

        var result = new StringBuilder(value.Length);
        for (var index = 0; index < value.Length; index++)
        {
            var current = value[index];
            if (current != '\\')
            {
                result.Append(current);
                continue;
            }
            if (++index == value.Length)
            {
                return null;
            }
            var escape = value[index];
            if (escape is '\\' or '\'' or '"')
            {
                result.Append(escape);
                continue;
            }
            var width =
                escape == 'u' ? 4
                : escape == 'x' ? 2
                : 0;
            if (
                width == 0
                || index + width >= value.Length
                || !ushort.TryParse(
                    value.Slice(index + 1, width),
                    NumberStyles.AllowHexSpecifier,
                    CultureInfo.InvariantCulture,
                    out var code
                )
            )
            {
                return null;
            }
            result.Append((char)code);
            index += width;
        }
        return result.ToString();
    }

    private enum TokenKind
    {
        Punctuation,
        Word,
        String,
        Other,
    }

    private readonly record struct Token(int Start, int Length, TokenKind Kind)
    {
        public bool Is(string script, string text) =>
            script.AsSpan(Start, Length).SequenceEqual(text);
    }

    // Reads only enough JavaScript syntax to recognize direct system calls. Strings,
    // templates, comments and regular expressions cannot contribute call tokens.
    private struct ScriptReader(string script)
    {
        private int _position;
        private bool _afterValue;

        public bool Take(string value) => Read(out var token) && token.Is(script, value);

        public bool Read(out Token token)
        {
            while (_position < script.Length)
            {
                if (char.IsWhiteSpace(script[_position]) || script[_position] == '\uFEFF')
                {
                    _position++;
                }
                else if (At("//"))
                {
                    while (_position < script.Length && script[_position] is not '\r' and not '\n')
                    {
                        _position++;
                    }
                }
                else if (At("/*"))
                {
                    var close = script.IndexOf("*/", _position + 2, StringComparison.Ordinal);
                    _position = close < 0 ? script.Length : close + 2;
                }
                else
                {
                    break;
                }
            }

            if (_position == script.Length)
            {
                token = default;
                return false;
            }

            var start = _position++;
            var first = script[start];
            var kind = TokenKind.Punctuation;
            if (first is '\'' or '"')
            {
                kind = SkipQuoted(first) ? TokenKind.String : TokenKind.Other;
            }
            else if (first == (char)96)
            {
                SkipTemplate(0);
                kind = TokenKind.Other;
            }
            else if (first == '/' && !_afterValue && SkipRegularExpression())
            {
                kind = TokenKind.Other;
            }
            else if (WordCharacter(first))
            {
                while (_position < script.Length && WordCharacter(script[_position]))
                {
                    _position++;
                }
                kind = TokenKind.Word;
            }

            token = new(start, _position - start, kind);
            _afterValue = kind switch
            {
                TokenKind.Word => !token.Is(script, "return")
                    && !token.Is(script, "throw")
                    && !token.Is(script, "case"),
                TokenKind.Punctuation => first is ')' or ']' or '}',
                _ => true,
            };
            return true;
        }

        private bool At(string text) =>
            script.AsSpan(_position).StartsWith(text, StringComparison.Ordinal);

        private static bool WordCharacter(char value) =>
            char.IsLetterOrDigit(value) || value is '_' or '$';

        private bool SkipQuoted(char quote)
        {
            while (_position < script.Length)
            {
                var current = script[_position++];
                if (current == quote)
                {
                    return true;
                }
                if (current == '\\' && _position < script.Length)
                {
                    _position++;
                }
            }
            return false;
        }

        private bool SkipRegularExpression()
        {
            var inSet = false;
            for (
                var index = _position;
                index < script.Length && script[index] is not '\r' and not '\n';
                index++
            )
            {
                var current = script[index];
                if (current == '\\')
                {
                    index++;
                }
                else if (current == '[')
                {
                    inSet = true;
                }
                else if (current == ']')
                {
                    inSet = false;
                }
                else if (current == '/' && !inSet)
                {
                    _position = index + 1;
                    while (_position < script.Length && char.IsLetter(script[_position]))
                    {
                        _position++;
                    }
                    return true;
                }
            }
            return false;
        }

        private void SkipTemplate(int depth)
        {
            if (depth == 32)
            {
                _position = script.Length;
                return;
            }
            while (_position < script.Length)
            {
                var current = script[_position++];
                if (current == (char)96)
                {
                    return;
                }
                if (current == '\\' && _position < script.Length)
                {
                    _position++;
                }
                else if (current == '$' && _position < script.Length && script[_position] == '{')
                {
                    _position++;
                    var braces = 1;
                    while (_position < script.Length && braces > 0)
                    {
                        current = script[_position++];
                        switch (current)
                        {
                            case '{':
                                braces++;
                                break;
                            case '}':
                                braces--;
                                break;
                            case '\'':
                            case '"':
                                SkipQuoted(current);
                                break;
                            case (char)96:
                                SkipTemplate(depth + 1);
                                break;
                        }
                    }
                }
            }
        }
    }

    private sealed record Screen(
        VciScreenPackage Package,
        string Name,
        string Scope,
        YamlMappingNode Properties
    );

    private sealed record Reference(string? Target, string Reason);
}
