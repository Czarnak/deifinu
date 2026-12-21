using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Rdf;

namespace Deifinu.App.Bridge;

/// <summary>Tracks the active local registry and an explicitly remembered default.</summary>
internal sealed class VciRegistrySelection(
    string? settingsFile,
    Func<string, bool>? isInternalWorkspace = null
)
{
    private bool _defaultLoaded;
    private string? _defaultDirectory;
    private string? _activeDirectory;
    private Guid _activeId;
    private FaceplateRegistry? _active;
    private string? _notice;

    public FaceplateRegistry? Active
    {
        get
        {
            LoadDefault();
            return _active;
        }
    }

    public FaceplateRegistry Require(Guid registryId) =>
        Active is { } active && registryId == _activeId
            ? active
            : throw new ProtocolException(
                ErrorCodes.InvalidRequest,
                DesktopText.Get("SelectedRegistryUnavailable")
            );

    public string RequireDirectory(Guid registryId)
    {
        Require(registryId);
        return _activeDirectory!;
    }

    public void Open(string directory)
    {
        LoadDefault();
        SetActive(directory);
        _notice = null;
    }

    public void Clear(Guid registryId)
    {
        Require(registryId);
        _active = null;
        _activeDirectory = null;
        _activeId = Guid.Empty;
        _notice = null;
    }

    public void Remember(Guid registryId)
    {
        Require(registryId);
        if (settingsFile is null || _activeDirectory is not { } directory)
        {
            throw new ProtocolException(
                ErrorCodes.InvalidRequest,
                DesktopText.Get("DefaultRegistrySettingsUnavailable")
            );
        }

        var settingsDirectory = Path.GetDirectoryName(settingsFile)!;
        Directory.CreateDirectory(settingsDirectory);
        var temporary = Path.Combine(
            settingsDirectory,
            $".default-registry-{Guid.NewGuid():N}.tmp"
        );
        try
        {
            File.WriteAllText(temporary, JsonSerializer.Serialize(directory));
            File.Move(temporary, settingsFile, overwrite: true);
            _defaultDirectory = directory;
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    public object Snapshot() =>
        new
        {
            Notice = LoadNotice(),
            NativeCapture = CompiledRdfAdapter.NativeBuild,
            Registry = Active is { } active
                ? new
                {
                    RegistryId = _activeId,
                    active.Name,
                    IsDefault = string.Equals(
                        _activeDirectory,
                        _defaultDirectory,
                        StringComparison.OrdinalIgnoreCase
                    ),
                    CanRemember = settingsFile is not null,
                    Entries = Describe(active),
                }
                : null,
        };

    private static object[] Describe(FaceplateRegistry registry)
    {
        var selected = registry
            .Entries.Select(entry => entry.ContainedType)
            .Distinct(StringComparer.Ordinal)
            .ToDictionary(
                type => type,
                type => registry.Resolve(type).Entry?.ContentHash,
                StringComparer.Ordinal
            );
        return registry
            .Entries.Select(entry => new
            {
                entry.Type,
                entry.Version,
                entry.ContainedType,
                entry.ContentHash,
                MissingGraphics = entry.MissingGraphics.Count,
                Preferred = selected[entry.ContainedType] == entry.ContentHash,
            })
            .ToArray();
    }

    private string? LoadNotice()
    {
        LoadDefault();
        return _notice;
    }

    private void LoadDefault()
    {
        if (_defaultLoaded)
        {
            return;
        }
        _defaultLoaded = true;

        if (settingsFile is null || !File.Exists(settingsFile))
        {
            return;
        }
        try
        {
            var directory = JsonSerializer.Deserialize<string>(File.ReadAllText(settingsFile));
            if (
                directory is null
                || !Path.IsPathFullyQualified(directory)
                || !Directory.Exists(directory)
            )
            {
                _notice = DesktopText.Get("DefaultRegistryUnavailable");
                return;
            }
            SetActive(directory);
            _defaultDirectory = _activeDirectory;
        }
        catch (Exception exception)
            when (exception
                    is IOException
                        or UnauthorizedAccessException
                        or JsonException
                        or ArgumentException
                        or InvalidDataException
            )
        {
            _notice = DesktopText.Get("DefaultRegistryOpenFailed");
        }
    }

    private void SetActive(string directory)
    {
        var resolved = Path.GetFullPath(directory);
        if (isInternalWorkspace?.Invoke(resolved) == true)
        {
            throw new InvalidDataException(DesktopText.Get("RegistryOutsideWorkspace"));
        }
        _active = FaceplateRegistry.Open(resolved);
        _activeDirectory = resolved;
        _activeId = Guid.NewGuid();
    }
}
