using System.IO;
using System.Net.Http;

namespace Deifinu.App.Updates;

internal enum UpdateSettingsOperation
{
    Idle,
    Checking,
    Downloading,
    Restarting,
}

internal enum UpdateSettingsFailure
{
    None,
    Preferences,
    Check,
    Download,
    Restart,
}

internal sealed record UpdateSettingsSnapshot(
    UpdatePreferences Preferences,
    DesktopUpdateStatus? CheckStatus,
    bool IsIncomplete,
    string? OfferVersion,
    bool IsPrerelease,
    UpdateSettingsOperation Operation,
    UpdateSettingsFailure Failure,
    UpdateRestartBlocker? RestartBlocker,
    bool CanDownload,
    bool CanRestart
);

/// <summary>Owns update preferences and the current offer for the lifetime of the desktop window.</summary>
/// <remarks>The owner calls this on its UI context so state changes and notifications stay serialized.</remarks>
internal sealed class UpdateSettingsController : IDisposable
{
    private readonly Func<UpdatePreferences> _readPreferences;
    private readonly Action<UpdatePreferences> _writePreferences;
    private readonly Func<CancellationToken, Task<DesktopUpdateCheckResult>> _check;
    private readonly Func<DesktopUpdateOffer, CancellationToken, Task<DownloadedDesktopUpdate>> _download;
    private readonly Func<DownloadedDesktopUpdate, CancellationToken, Task<UpdateRestartBlocker?>> _restart;
    private UpdatePreferences _preferences;
    private DesktopUpdateCheckResult? _result;
    private DownloadedDesktopUpdate? _downloaded;
    private CancellationTokenSource? _activeRequest;
    private UpdateSettingsOperation _operation;
    private UpdateSettingsFailure _failure;
    private UpdateRestartBlocker? _restartBlocker;
    private bool _startupHandled;
    private bool _disposed;

    internal UpdateSettingsController(
        UpdatePreferenceStore store,
        DesktopUpdateService updates,
        Func<DownloadedDesktopUpdate, CancellationToken, Task<UpdateRestartBlocker?>> restart
    ) : this(store.Read, store.Write, updates.CheckAsync, updates.DownloadAsync, restart) { }

    internal UpdateSettingsController(
        Func<UpdatePreferences> readPreferences,
        Action<UpdatePreferences> writePreferences,
        Func<CancellationToken, Task<DesktopUpdateCheckResult>> check,
        Func<DesktopUpdateOffer, CancellationToken, Task<DownloadedDesktopUpdate>> download,
        Func<DownloadedDesktopUpdate, CancellationToken, Task<UpdateRestartBlocker?>> restart
    )
    {
        _readPreferences = readPreferences;
        _writePreferences = writePreferences;
        _check = check;
        _download = download;
        _restart = restart;
        _preferences = _readPreferences();
    }

    internal event Action? Changed;

    internal UpdateSettingsSnapshot State
    {
        get
        {
            var offer = _result?.Offer;
            var canAct = !_disposed && _operation == UpdateSettingsOperation.Idle;
            return new(
                _preferences,
                _preferences.Source == UpdateSourceKind.None ? DesktopUpdateStatus.Disabled : _result?.Status,
                _result?.IsIncomplete ?? false,
                offer?.Asset.Version?.ToString(),
                offer?.Channel == UpdateFeedContract.BetaChannel,
                _operation,
                _failure,
                _restartBlocker,
                canAct && offer is not null && _downloaded is null,
                canAct && _downloaded is not null
            );
        }
    }

    internal Task StartAsync()
    {
        if (_disposed || _startupHandled)
        {
            return Task.CompletedTask;
        }

        _startupHandled = true;
        return _preferences.CheckAtStartup ? CheckNowAsync() : Task.CompletedTask;
    }

    internal Task SetPreferencesAsync(UpdatePreferences preferences)
    {
        if (_disposed || _operation == UpdateSettingsOperation.Restarting || _preferences == preferences)
        {
            return Task.CompletedTask;
        }

        var old = _preferences;
        try
        {
            _writePreferences(preferences);
            _preferences = _readPreferences();
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or ArgumentException)
        {
            _failure = UpdateSettingsFailure.Preferences;
            _restartBlocker = null;
            Changed?.Invoke();
            return Task.CompletedTask;
        }

        if (SameFeed(old, _preferences))
        {
            if (_failure == UpdateSettingsFailure.Preferences)
            {
                _failure = UpdateSettingsFailure.None;
            }
            Changed?.Invoke();
            return Task.CompletedTask;
        }

        _result = null;
        _downloaded = null;
        _failure = UpdateSettingsFailure.None;
        _restartBlocker = null;
        CancelRequest();
        if (_preferences.Source == UpdateSourceKind.None)
        {
            Changed?.Invoke();
            return Task.CompletedTask;
        }

        return CheckNowAsync();
    }

    internal Task CheckNowAsync() =>
        _disposed || _operation != UpdateSettingsOperation.Idle || _preferences.Source == UpdateSourceKind.None
            ? Task.CompletedTask
            : RunAsync(UpdateSettingsOperation.Checking, UpdateSettingsFailure.Check, _check, AcceptCheck);

    internal Task DownloadAsync()
    {
        if (!State.CanDownload || _result?.Offer is not { } offer)
        {
            return Task.CompletedTask;
        }

        return RunAsync(
            UpdateSettingsOperation.Downloading,
            UpdateSettingsFailure.Download,
            cancellationToken => _download(offer, cancellationToken),
            downloaded => _downloaded = downloaded
        );
    }

    internal Task RestartAsync()
    {
        if (!State.CanRestart || _downloaded is not { } downloaded)
        {
            return Task.CompletedTask;
        }

        return RunAsync(
            UpdateSettingsOperation.Restarting,
            UpdateSettingsFailure.Restart,
            cancellationToken => _restart(downloaded, cancellationToken),
            blocker =>
            {
                _restartBlocker = blocker;
                if (blocker is null)
                {
                    _result = null;
                    _downloaded = null;
                }
                else
                {
                    if (blocker == UpdateRestartBlocker.PackageInvalid)
                    {
                        _downloaded = null;
                    }
                    _failure = UpdateSettingsFailure.Restart;
                }
            }
        );
    }

    public void Dispose()
    {
        _disposed = true;
        CancelRequest();
    }

    private void AcceptCheck(DesktopUpdateCheckResult result)
    {
        if (result.Offer is { } offered && !SameFeed(_preferences, offered.Preferences))
        {
            _result = null;
            _downloaded = null;
            _failure = UpdateSettingsFailure.Check;
            return;
        }

        if (_downloaded is { } downloaded && !SamePackage(downloaded.Offer, result.Offer))
        {
            _downloaded = null;
        }
        _result = result;
    }

    private async Task RunAsync<TResult>(
        UpdateSettingsOperation operation,
        UpdateSettingsFailure failure,
        Func<CancellationToken, Task<TResult>> invoke,
        Action<TResult> accept
    )
    {
        using var request = new CancellationTokenSource();
        _activeRequest = request;
        _operation = operation;
        _failure = UpdateSettingsFailure.None;
        _restartBlocker = null;
        try
        {
            Changed?.Invoke();
            request.Token.ThrowIfCancellationRequested();
            var result = await invoke(request.Token);
            if (ReferenceEquals(_activeRequest, request))
            {
                accept(result);
            }
        }
        catch (OperationCanceledException) when (request.IsCancellationRequested) { }
        catch (Exception exception) when (
            exception is IOException or InvalidDataException or HttpRequestException or UnauthorizedAccessException
                or InvalidOperationException or OperationCanceledException or TimeoutException
        )
        {
            if (ReferenceEquals(_activeRequest, request))
            {
                _failure = failure;
            }
        }
        finally
        {
            if (ReferenceEquals(_activeRequest, request))
            {
                _activeRequest = null;
                _operation = UpdateSettingsOperation.Idle;
                Changed?.Invoke();
            }
        }
    }

    private void CancelRequest()
    {
        var request = _activeRequest;
        _activeRequest = null;
        _operation = UpdateSettingsOperation.Idle;
        request?.Cancel();
    }

    private static bool SameFeed(UpdatePreferences left, UpdatePreferences right) =>
        left.Source == right.Source
        && left.IncludePrereleases == right.IncludePrereleases
        && (left.Source != UpdateSourceKind.LocalFolder
            || string.Equals(left.LocalFolder, right.LocalFolder, StringComparison.OrdinalIgnoreCase));

    private static bool SamePackage(DesktopUpdateOffer left, DesktopUpdateOffer? right) =>
        right is not null
        && left.Channel == right.Channel
        && left.Asset.FileName == right.Asset.FileName
        && left.Asset.Size == right.Asset.Size
        && string.Equals(left.Asset.SHA256, right.Asset.SHA256, StringComparison.OrdinalIgnoreCase);
}
