using System.Diagnostics;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

public sealed record RenderScreenOptions(string Project, string Screen, string Output)
{
    internal static RenderScreenOptions? Parse(string[] arguments)
    {
        if (
            arguments is not [var project, var first, var firstValue, var second, var secondValue]
            || !new[] { project, firstValue, secondValue }.All(IsValue)
        )
            return null;

        return (first, second) switch
        {
            ("--screen", "--out") => new(project, firstValue, secondValue),
            ("--out", "--screen") => new(project, secondValue, firstValue),
            _ => null,
        };
    }

    private static bool IsValue(string value) =>
        !string.IsNullOrWhiteSpace(value) && !value.StartsWith('-');
}

internal sealed class RenderScreenCommands(TextWriter output, TemporaryWorkspaceStore workspaces)
{
    private static readonly TimeSpan ProcessTimeout = TimeSpan.FromSeconds(110);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public async Task<int> RunAsync(RenderScreenOptions? options)
    {
        if (options is null || !options.Output.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
            return Report(
                UsageError,
                "invalid_arguments",
                "Use render <project.deifinu> --screen <name-or-source-path> --out <new-image.png>."
            );

        try
        {
            var image = EditorProjectPaths.FullPath(options.Output);
            var layout = Path.ChangeExtension(image, ".layout.json");
            workspaces.RequireExternalOutputPath(image);
            workspaces.RequireExternalOutputPath(layout);
            if (Path.Exists(image) || Path.Exists(layout))
                return Report(
                    Failure,
                    "render_output_exists",
                    "Choose a new PNG path with an unused .layout.json companion path."
                );
            if (!Directory.Exists(Path.GetDirectoryName(image)))
                return Report(
                    Failure,
                    "render_output_directory_missing",
                    "The output directory must already exist."
                );

            var app = Path.Combine(AppContext.BaseDirectory, "Deifinu.exe");
            if (!File.Exists(app))
                return Report(
                    Failure,
                    "renderer_unavailable",
                    "Run the CLI from a Deifinu installation with the desktop renderer."
                );

            var root = EditorProject.RequireProjectRoot(options.Project);
            using var stage = workspaces.Open();
            var stagePath = stage.Payload.FullName;
            using (EditorProjectTransaction.Open(root))
            {
                var project = EditorProject.Open(root);
                var screen = project.FindScreen(options.Screen);
                project.CopyRenderBundle(Path.Combine(stagePath, "bundle"));
                await File.WriteAllTextAsync(
                    Path.Combine(stagePath, "request.json"),
                    JsonSerializer.Serialize(new { screen = screen.SourcePath }, Json)
                );
            }

            var start = new ProcessStartInfo(app)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = AppContext.BaseDirectory,
                ArgumentList = { "--render-screen", stagePath },
            };
            using var process = Process.Start(start)
                ?? throw new IOException("Could not start the desktop renderer.");
            using var timeout = new CancellationTokenSource(ProcessTimeout);
            try
            {
                await process.WaitForExitAsync(timeout.Token);
            }
            catch (OperationCanceledException) when (timeout.IsCancellationRequested)
            {
                if (!process.HasExited)
                {
                    process.Kill(entireProcessTree: true);
                    await process.WaitForExitAsync();
                }
                return Report(
                    Failure,
                    "render_timeout",
                    "The desktop renderer did not finish in time."
                );
            }

            if (process.ExitCode != 0)
            {
                var error = ReadError(Path.Combine(stagePath, "error.json"));
                return Report(Failure, error.Code, error.Message);
            }

            Publish(
                Path.Combine(stagePath, "screen.png"),
                Path.Combine(stagePath, "layout.json"),
                image,
                layout
            );
            return Report(Success, changed: [image, layout], data: new { image, layout });
        }
        catch (EditorProjectException exception)
        {
            return Report(Failure, exception.Code, exception.Message);
        }
        catch (Exception exception)
            when (IsFileError(exception) || exception is System.ComponentModel.Win32Exception)
        {
            return Report(Failure, "render_failed", exception.Message);
        }
    }

    private static RenderError ReadError(string path)
    {
        var fallback = new RenderError(
            "render_failed",
            "The desktop renderer did not produce the image and layout report."
        );
        if (!File.Exists(path) || new FileInfo(path).Length > 16 * 1024)
            return fallback;

        try
        {
            using var stream = File.OpenRead(path);
            var error = JsonSerializer.Deserialize<RenderError>(stream, Json);
            return
                error is not null
                && !string.IsNullOrEmpty(error.Code)
                && !string.IsNullOrEmpty(error.Message)
                ? error
                : fallback;
        }
        catch (JsonException)
        {
            return fallback;
        }
    }

    private static void Publish(string stageImage, string stageLayout, string image, string layout)
    {
        using var picture = File.OpenRead(stageImage);
        using var report = File.OpenRead(stageLayout);
        if (picture.Length < 24 || report.Length == 0)
            throw new InvalidDataException("The desktop renderer produced incomplete output.");

        var created = new List<string>(2);
        try
        {
            using var imageOutput = Reserve(image);
            using var layoutOutput = Reserve(layout);
            picture.CopyTo(imageOutput);
            report.CopyTo(layoutOutput);
        }
        catch
        {
            foreach (var path in created)
                File.Delete(path);
            throw;
        }

        FileStream Reserve(string path)
        {
            var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            created.Add(path);
            return file;
        }
    }

    private int Report(
        int exitCode,
        string? code = null,
        string? message = null,
        string[]? changed = null,
        object? data = null
    )
    {
        ScreenFileCommands.EditorDiagnostic[] diagnostics = code is null
            ? []
            : [new("error", code, message!)];
        output.WriteLine(
            ProtocolJson.Serialize(
                new
                {
                    contract = "1.0",
                    command = "render",
                    ok = exitCode == Success,
                    changed = changed ?? [],
                    hash = (string?)null,
                    diagnostics,
                    data,
                }
            )
        );
        return exitCode;
    }

    private sealed record RenderError(string Code, string Message);
}
