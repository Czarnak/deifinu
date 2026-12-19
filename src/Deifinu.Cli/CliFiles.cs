using System.Text.Json;
using Deifinu.Core.Hosting;

namespace Deifinu.Cli;

/// <summary>File rules shared by the commands that read or write folders.</summary>
internal static class CliFiles
{
    public static void RequireExternalOutputPath(
        this TemporaryWorkspaceStore workspaces,
        string path
    )
    {
        if (workspaces.IsInternalDestination(path))
        {
            throw new IOException(
                "Choose an output path outside Deifinu's temporary workspace folder."
            );
        }
    }

    public static bool IsFileError(Exception exception) =>
        exception
            is IOException
                or UnauthorizedAccessException
                or ArgumentException
                or NotSupportedException
                or InvalidDataException
                or JsonException;
}
