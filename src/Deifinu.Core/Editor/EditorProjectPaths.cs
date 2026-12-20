namespace Deifinu.Core.Editor;

internal static class EditorProjectPaths
{
    public static bool IsFileError(Exception exception) =>
        exception
            is IOException
                or UnauthorizedAccessException
                or ArgumentException
                or NotSupportedException
                or InvalidDataException
                or System.Text.Json.JsonException;

    public static string FullPath(string path)
    {
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        for (string? part = full; part is not null; part = Path.GetDirectoryName(part))
        {
            try
            {
                if (File.GetAttributes(part).HasFlag(FileAttributes.ReparsePoint))
                {
                    throw new IOException(
                        "Project paths must not use symbolic links or junctions."
                    );
                }
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }

        return full;
    }

    public static string Resolve(string root, string relative)
    {
        if (relative.Split('/').Any(InvalidSegment))
        {
            throw new InvalidDataException("A project file path is invalid.");
        }

        var result = FullPath(Path.Combine(root, relative));
        if (!IsInside(root, result))
        {
            throw new InvalidDataException("A project file path points outside its folder.");
        }

        return result;
    }

    public static bool IsInside(string root, string path)
    {
        var relative = Path.GetRelativePath(root, path);
        return relative != "."
            && relative != ".."
            && !relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal)
            && !Path.IsPathRooted(relative);
    }

    private static bool InvalidSegment(string segment) =>
        string.IsNullOrEmpty(segment)
        || segment.EndsWith('.')
        || char.IsWhiteSpace(segment[^1])
        || segment.Contains('\\')
        || segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
        || segment.Contains(':');
}
