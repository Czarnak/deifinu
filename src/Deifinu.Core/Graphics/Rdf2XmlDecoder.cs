using System.ComponentModel;
using System.Diagnostics;
using System.Security.Cryptography;
using Deifinu.Core.Doctor;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;

namespace Deifinu.Core.Graphics;

/// <summary>Runs the standalone WinCC Unified RDF converter on a private copy of one input.</summary>
public sealed class Rdf2XmlDecoder
{
    public const string ToolPathVariable = "DEIFINU_RDF2XML_PATH";
    public const string DefaultToolPath =
        @"C:\Program Files\Siemens\Automation\WinCCUnified\bin\RdfXmlTool\Tools\RDF2XML.exe";

    private readonly string _pluginsDirectory;
    private readonly TimeSpan _timeout;
    private readonly TemporaryWorkspaceStore _workspaces;

    public Rdf2XmlDecoder(
        string? toolPath = null,
        string? pluginsDirectory = null,
        TimeSpan? timeout = null,
        TemporaryWorkspaceStore? workspaces = null
    )
    {
        CompiledRdfAdapter.RequireLegacyReader();
        var paths = toolPath is null
            ? Rdf2XmlToolResolver.CreateDefault().Resolve(pluginsDirectory).Paths
                ?? throw new InvalidDataException(
                    DoctorText.Format("RdfToolInvalidOverride", ToolPathVariable)
                )
            : Rdf2XmlToolResolver.GetPaths(ResolveToolPath(toolPath), pluginsDirectory);
        ToolPath = paths.Executable;
        _pluginsDirectory = paths.Plugins;
        _timeout = timeout ?? TimeSpan.FromMinutes(2);
        _workspaces = workspaces ?? TemporaryWorkspaceStore.Default;
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(_timeout, TimeSpan.Zero);
    }

    public string ToolPath { get; }
    public string Version => ReadVersion(ToolPath) ?? "unknown";
    internal string PluginsDirectory => _pluginsDirectory;

    public static string ResolveToolPath(string? configuredPath) =>
        string.IsNullOrWhiteSpace(configuredPath) ? DefaultToolPath : configuredPath;

    public static string? ReadVersion(string path)
    {
        if (!File.Exists(path))
        {
            return null;
        }

        var version = FileVersionInfo.GetVersionInfo(path).FileVersion;
        return string.IsNullOrWhiteSpace(version) ? null : version;
    }

    public async Task<RdfDecodedDocument> DecodeAsync(
        string rdfPath,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        ArgumentException.ThrowIfNullOrWhiteSpace(rdfPath);
        var inputName = Path.GetFileName(rdfPath);
        if (
            inputName.StartsWith('-')
            || !string.Equals(
                Path.GetExtension(rdfPath),
                ".rdf",
                StringComparison.OrdinalIgnoreCase
            )
        )
        {
            throw new ArgumentException(
                "The compiled input must be an .rdf file.",
                nameof(rdfPath)
            );
        }
        if (!File.Exists(ToolPath))
        {
            throw new FileNotFoundException(
                $"RDF2XML was not found. Set {ToolPathVariable} to the WinCC Unified converter path.",
                ToolPath
            );
        }
        if (!Directory.Exists(_pluginsDirectory))
        {
            throw new DirectoryNotFoundException(
                $"RDF2XML's Plugins directory was not found at {_pluginsDirectory}."
            );
        }

        var workspace = _workspaces.Open();
        try
        {
            var scratch = workspace.Payload.FullName;
            var sourceCopy = Path.Combine(scratch, inputName);
            var xmlPath = Path.ChangeExtension(sourceCopy, ".xml");
            await CopyAsync(rdfPath, sourceCopy, cancellationToken).ConfigureAwait(false);
            await ConvertAsync(scratch, inputName, xmlPath, cancellationToken)
                .ConfigureAwait(false);
            return new RdfDecodedDocument(workspace, sourceCopy, xmlPath);
        }
        catch
        {
            workspace.Dispose();
            throw;
        }
    }

    private static async Task CopyAsync(
        string sourcePath,
        string destinationPath,
        CancellationToken cancellationToken
    )
    {
        await using var source = File.OpenRead(sourcePath);
        await using var destination = File.Create(destinationPath);
        await source.CopyToAsync(destination, cancellationToken).ConfigureAwait(false);
    }

    private async Task ConvertAsync(
        string scratch,
        string inputName,
        string xmlPath,
        CancellationToken cancellationToken
    )
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(_timeout);
        var startInfo = new ProcessStartInfo
        {
            FileName = ToolPath,
            WorkingDirectory = scratch,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        startInfo.ArgumentList.Add($"-plugins:{_pluginsDirectory}");
        startInfo.ArgumentList.Add("-nowait");
        startInfo.ArgumentList.Add(inputName);

        using var process = new Process { StartInfo = startInfo };
        try
        {
            if (!process.Start())
            {
                throw new IOException("RDF2XML could not be started.");
            }
        }
        catch (Win32Exception exception)
        {
            throw new IOException("RDF2XML could not be started.", exception);
        }

        var output = process.StandardOutput.ReadToEndAsync(limit.Token);
        var error = process.StandardError.ReadToEndAsync(limit.Token);
        try
        {
            await Task.WhenAll(output, error, process.WaitForExitAsync(limit.Token))
                .WaitAsync(limit.Token)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            Stop(process);
            cancellationToken.ThrowIfCancellationRequested();
            throw new IOException(
                $"RDF2XML timed out after {_timeout.TotalSeconds:g} seconds converting {inputName}."
            );
        }

        var success = $"Info: Export to {Path.GetFileName(xmlPath)} successfully finished.";
        if (
            process.ExitCode != 0
            || !ContainsLine(await output.ConfigureAwait(false), success)
            || !File.Exists(xmlPath)
            || new FileInfo(xmlPath).Length == 0
        )
        {
            throw new InvalidDataException(
                $"RDF2XML did not complete conversion of {inputName} (exit code {process.ExitCode})."
            );
        }
    }

    private static bool ContainsLine(string output, string expected)
    {
        using var reader = new StringReader(output);
        while (reader.ReadLine() is { } line)
        {
            if (string.Equals(line.Trim(), expected, StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    private static void Stop(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                process.WaitForExit(2000);
            }
        }
        catch (InvalidOperationException) when (process.HasExited)
        {
            // The converter exited between the state check and the kill.
        }
    }
}

public sealed class RdfDecodedDocument : IDisposable
{
    private readonly TemporaryWorkspaceLease _workspace;
    private readonly string _sourceCopy;

    internal RdfDecodedDocument(
        TemporaryWorkspaceLease workspace,
        string sourceCopy,
        string filePath
    )
    {
        _workspace = workspace;
        _sourceCopy = sourceCopy;
        FilePath = filePath;
    }

    public string FilePath { get; }

    public Stream OpenRead() => File.OpenRead(FilePath);

    public async Task<string> GetSourceSha256Async(CancellationToken cancellationToken = default)
    {
        await using var source = File.OpenRead(_sourceCopy);
        return Convert.ToHexString(
            await SHA256.HashDataAsync(source, cancellationToken).ConfigureAwait(false)
        );
    }

    public void Dispose() => _workspace.Dispose();
}
