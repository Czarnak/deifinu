using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

namespace Deifinu.Acceptance.DirectImport;

internal sealed class ImportRequest(
    string copy,
    string original,
    string workspace,
    string device,
    string kind,
    string name,
    string[] group,
    string input,
    string evidence,
    bool replace
)
{
    public string Copy { get; } = copy;
    public string Original { get; } = original;
    public string Workspace { get; } = workspace;
    public string Device { get; } = device;
    public string Kind { get; } = kind;
    public string Name { get; } = name;
    public string[] Group { get; } = group;
    public string Input { get; } = input;
    public string Evidence { get; } = evidence;
    public bool Replace { get; } = replace;

    public static ImportRequest Parse(string[] args)
    {
        var copy = ExistingProject(args[0]);
        var original = ExistingProject(args[1]);
        var workspace = ExistingPath(args[2]);
        var evidence = AbsolutePath(args[8]);
        if (!Directory.Exists(workspace) || Directory.Exists(evidence) || File.Exists(evidence))
        {
            throw new InvalidOperationException(
                "The test VCI folder must already exist and the evidence folder must be new."
            );
        }

        var device = args[3];
        var kind = args[4];
        var name = args[5];
        var group = args[6] == "-" ? [] : args[6].Split('/');
        if (
            string.IsNullOrWhiteSpace(device)
            || kind is not ("screen" or "script" or "tags")
            || !Regex.IsMatch(name, @"\ADF_M6S1_[A-Za-z0-9_]+\z", RegexOptions.CultureInvariant)
            || group.Any(string.IsNullOrWhiteSpace)
            || kind == "script" && group.Length != 0
            || args[9] is not ("new" or "replace")
        )
        {
            throw new InvalidOperationException(
                "Specify a device, the fixture kind and DF_M6S1_ name, its group, and new or replace."
            );
        }

        var input = ExistingPath(args[7]);
        var expectedFileName = name + (kind == "screen" ? ".screen.hmi.yml" : ".hmi.yml");
        if (
            !File.Exists(input)
            || !string.Equals(Path.GetFileName(input), expectedFileName, StringComparison.Ordinal)
        )
        {
            throw new InvalidOperationException($"Expected an existing {expectedFileName}.");
        }

        var source = Path.GetDirectoryName(input)!;
        var paths = new[]
        {
            Path.GetDirectoryName(copy)!,
            Path.GetDirectoryName(original)!,
            workspace,
            source,
            evidence,
        };
        for (var index = 0; index < paths.Length; index++)
        {
            if (
                paths
                    .Skip(index + 1)
                    .Any(path => Contains(paths[index], path) || Contains(path, paths[index]))
            )
            {
                throw new InvalidOperationException(
                    "Project folders, workspace, fixture folder and evidence folder must be separate."
                );
            }
        }

        CheckFixture(input, kind, name);
        return new ImportRequest(
            copy,
            original,
            workspace,
            device,
            kind,
            name,
            group,
            input,
            evidence,
            args[9] == "replace"
        );
    }

    public DirectoryInfo StageInput(DirectoryInfo evidence)
    {
        var input = evidence.CreateSubdirectory("input");
        CopyFixtureFile(Input, input);
        if (Kind == "script")
        {
            CopyFixtureFile(Path.Combine(Path.GetDirectoryName(Input)!, Name + ".hmi.js"), input);
        }

        if (Kind == "screen")
        {
            foreach (
                var suffix in new[]
                {
                    "FontLibrary.hmi.yml",
                    "TextLibrary.hmi.yml",
                    "VirtualEventModule.hmi.js",
                    "VirtualTriggerModule.hmi.js",
                }
            )
            {
                var companion = Path.Combine(
                    Path.GetDirectoryName(Input)!,
                    Name + ".screen." + suffix
                );
                if (File.Exists(companion))
                {
                    CopyFixtureFile(companion, input);
                }
            }
        }

        CheckFixture(Path.Combine(input.FullName, Path.GetFileName(Input)), Kind, Name);
        return input;
    }

    public static bool SamePath(string? candidate, string expected) =>
        candidate is not null
        && string.Equals(AbsolutePath(candidate), expected, StringComparison.OrdinalIgnoreCase);

    private static bool Contains(string directory, string path) =>
        SamePath(path, directory)
        || path.StartsWith(directory.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);

    private static void CheckFixture(string file, string kind, string name)
    {
        var lines = File.ReadAllLines(file)
            .Where(line =>
                !string.IsNullOrWhiteSpace(line) && !line.StartsWith("#", StringComparison.Ordinal)
            )
            .ToArray();
        var roots = lines.Where(line => !char.IsWhiteSpace(line[0])).ToArray();
        var children = lines
            .Where(line =>
                line.Length > 2
                && line.StartsWith("  ", StringComparison.Ordinal)
                && !char.IsWhiteSpace(line[2])
            )
            .ToArray();
        var expectedRoot = kind == "screen" ? "Screens:" : "ScriptModules:";
        if (kind == "tags")
        {
            if (roots.Length != 1 || roots[0] != "SimpleTags:")
            {
                throw new InvalidOperationException(
                    "The tags probe expects raw Openness SimpleTags YAML."
                );
            }

            if (
                lines.Any(line =>
                    line.TrimStart().StartsWith("Connection:", StringComparison.Ordinal)
                )
            )
            {
                throw new InvalidOperationException("Use internal tags in the probe fixtures.");
            }
        }
        else if (
            roots.Length != 1
            || roots[0] != expectedRoot
            || children.Length != 1
            || children[0] != $"  {name}:"
        )
        {
            throw new InvalidOperationException(
                "The YAML must declare exactly the named test screen or script module."
            );
        }
    }

    private static void CopyFixtureFile(string source, DirectoryInfo destination) =>
        File.Copy(
            ExistingPath(source),
            Path.Combine(destination.FullName, Path.GetFileName(source))
        );

    private static string ExistingProject(string path)
    {
        var normalized = ExistingPath(path);
        if (
            !File.Exists(normalized)
            || !normalized.EndsWith(".ap21_1", StringComparison.OrdinalIgnoreCase)
        )
        {
            throw new InvalidOperationException("Specify an existing V21.1 .ap21_1 project file.");
        }

        return normalized;
    }

    private static string ExistingPath(string value)
    {
        var path = AbsolutePath(value);
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
        {
            throw new InvalidOperationException(
                "Symbolic links and junctions are not allowed in probe paths."
            );
        }

        return path;
    }

    private static string AbsolutePath(string value)
    {
        if (
            !Regex.IsMatch(value, @"\A[A-Za-z]:[\\/]", RegexOptions.CultureInvariant)
            || value.Contains("~")
        )
        {
            throw new InvalidOperationException("Use full local probe paths.");
        }

        var path = Path.GetFullPath(value).TrimEnd('\\');
        for (var parent = Directory.GetParent(path); parent is not null; parent = parent.Parent)
        {
            if (parent.Exists && (parent.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(
                    "Symbolic links and junctions are not allowed in probe paths."
                );
            }
        }

        return path;
    }
}
