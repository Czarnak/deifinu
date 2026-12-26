using System.Windows;
using System.Windows.Automation.Peers;
using System.Windows.Controls;
using System.Windows.Input;
using Deifinu.App.Updates;
using Microsoft.Win32;

namespace Deifinu.App;

public partial class UpdateSettingsWindow : Window
{
    private readonly UpdateSettingsController _controller;
    private readonly Func<string> _editorRestartWarning;
    private bool _rendering = true;
    private bool _closed;

    internal UpdateSettingsWindow(
        UpdateSettingsController controller, string installedVersion, Func<string> editorRestartWarning
    )
    {
        _controller = controller;
        _editorRestartWarning = editorRestartWarning;
        InitializeComponent();
        Title = DesktopText.Get("UpdateSettingsTitle");
        VersionText.Text = DesktopText.Format("UpdateSettingsInstalledVersion", installedVersion);
        SourceLabel.Content = DesktopText.Get("UpdateSettingsSource");
        NoneOption.Content = DesktopText.Get("UpdateSettingsNone");
        FolderOption.Content = DesktopText.Get("UpdateSettingsLocal");
        GitHubOption.Content = DesktopText.Get("UpdateSettingsGitHub");
        ChooseFolderButton.Content = DesktopText.Get("UpdateSettingsChooseFolder");
        CheckAtStartupBox.Content = DesktopText.Get("UpdateSettingsAtStartup");
        IncludePrereleasesBox.Content = DesktopText.Get("UpdateSettingsPrereleases");
        PrereleaseWarning.Text = DesktopText.Get("UpdateSettingsPrereleaseWarning");
        CheckButton.Content = DesktopText.Get("UpdateSettingsCheck");
        DownloadButton.Content = DesktopText.Get("UpdateSettingsDownload");
        RestartButton.Content = DesktopText.Get("UpdateSettingsRestart");
        CloseButton.Content = DesktopText.Get("UpdateSettingsClose");
        IncompleteText.Text = DesktopText.Get("UpdateSettingsIncomplete");

        _controller.Changed += SettingsChanged;
        Loaded += (_, _) => SourcePicker.Focus();
        Render();
    }

    protected override void OnClosed(EventArgs e)
    {
        _closed = true;
        _controller.Changed -= SettingsChanged;
        base.OnClosed(e);
    }

    private void SettingsChanged()
    {
        if (Dispatcher.CheckAccess())
        {
            Render();
        }
        else
        {
            Dispatcher.InvokeAsync(Render);
        }
    }

    private void Render()
    {
        if (_closed)
        {
            return;
        }

        _rendering = true;
        try
        {
            var state = _controller.State;
            var preferences = state.Preferences;
            SourcePicker.SelectedItem = preferences.Source switch
            {
                UpdateSourceKind.GitHub => GitHubOption,
                UpdateSourceKind.LocalFolder => FolderOption,
                _ => NoneOption,
            };
            FolderControls.Visibility = preferences.Source == UpdateSourceKind.LocalFolder
                ? Visibility.Visible
                : Visibility.Collapsed;
            FolderText.Text = preferences.LocalFolder ?? string.Empty;
            CheckAtStartupBox.IsChecked = preferences.CheckAtStartup;
            IncludePrereleasesBox.IsChecked = preferences.IncludePrereleases;

            var canEdit = state.Operation != UpdateSettingsOperation.Restarting;
            SourcePicker.IsEnabled = canEdit;
            ChooseFolderButton.IsEnabled = canEdit;
            CheckAtStartupBox.IsEnabled = canEdit;
            IncludePrereleasesBox.IsEnabled = canEdit;

            var idle = state.Operation == UpdateSettingsOperation.Idle;
            CheckButton.IsEnabled = idle && preferences.Source != UpdateSourceKind.None;
            DownloadButton.IsEnabled = idle && state.CanDownload;
            RestartButton.IsEnabled = idle && state.CanRestart;

            SetLiveText(
                OfferText,
                state.OfferVersion is { } version
                    ? DesktopText.Format(
                        state.IsPrerelease ? "UpdateSettingsBetaOffer" : "UpdateSettingsStableOffer",
                        version
                    )
                    : string.Empty
            );
            SetLiveText(StatusText, Status(state));
            IncompleteText.Visibility = state.IsIncomplete ? Visibility.Visible : Visibility.Collapsed;
        }
        finally
        {
            _rendering = false;
        }
    }

    internal static void SetLiveText(TextBlock control, string text)
    {
        var changed = control.Text != text;
        control.Text = text;
        control.Visibility = text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        if (changed && text.Length != 0 && control.IsVisible
            && AutomationPeer.ListenerExists(AutomationEvents.LiveRegionChanged))
        {
            UIElementAutomationPeer.CreatePeerForElement(control)?.RaiseAutomationEvent(
                AutomationEvents.LiveRegionChanged
            );
        }
    }

    private string Status(UpdateSettingsSnapshot state)
    {
        if (state.Operation != UpdateSettingsOperation.Idle)
        {
            return DesktopText.Get(state.Operation switch
            {
                UpdateSettingsOperation.Checking => "UpdateSettingsChecking",
                UpdateSettingsOperation.Downloading => "UpdateSettingsDownloading",
                _ => "UpdateSettingsRestarting",
            });
        }

        if (state.Failure != UpdateSettingsFailure.None)
        {
            return state.Failure switch
            {
                UpdateSettingsFailure.Preferences => DesktopText.Get("UpdateSettingsSaveFailed"),
                UpdateSettingsFailure.Check => DesktopText.Get("UpdateSettingsCheckFailed"),
                UpdateSettingsFailure.Download => DesktopText.Get("UpdateSettingsDownloadFailed"),
                _ => RestartWarning(state.RestartBlocker),
            };
        }

        if (state.CanRestart)
        {
            return DesktopText.Get("UpdateSettingsDownloaded");
        }

        if (state.Preferences.Source == UpdateSourceKind.None)
        {
            return DesktopText.Get("UpdateSettingsChooseSource");
        }

        return state.CheckStatus switch
        {
            DesktopUpdateStatus.Disabled => DesktopText.Get("UpdateSettingsDisabled"),
            DesktopUpdateStatus.SourceUnavailable => DesktopText.Get("UpdateSettingsUnavailable"),
            DesktopUpdateStatus.InvalidFeed => DesktopText.Get("UpdateSettingsInvalid"),
            DesktopUpdateStatus.EmptyFeed => DesktopText.Get("UpdateSettingsEmpty"),
            DesktopUpdateStatus.UpToDate => DesktopText.Get(
                state.IsIncomplete ? "UpdateSettingsUpToDateIncomplete" : "UpdateSettingsUpToDate"
            ),
            _ => string.Empty,
        };
    }

    private string RestartWarning(UpdateRestartBlocker? blocker) =>
        blocker == UpdateRestartBlocker.EditorUnsaved
            ? _editorRestartWarning()
            : DesktopText.Get(blocker switch
            {
                UpdateRestartBlocker.Unavailable => "UpdateRestartUnavailable",
                UpdateRestartBlocker.InProgress => "UpdateInProgress",
                UpdateRestartBlocker.DisconnectTia => "UpdateRestartDisconnectTia",
                UpdateRestartBlocker.OperationActive => "UpdateRestartOperationActive",
                UpdateRestartBlocker.OtherProcess => "UpdateRestartOtherProcess",
                UpdateRestartBlocker.CliActive => "UpdateRestartCliActive",
                UpdateRestartBlocker.DesktopActive => "UpdateRestartDesktopActive",
                UpdateRestartBlocker.CoordinationUnavailable => "UpdateCoordinationUnavailable",
                UpdateRestartBlocker.LaunchStatusUnknown => "UpdateLaunchStatusUnknown",
                UpdateRestartBlocker.PackageInvalid => "UpdateRestartPackageInvalid",
                UpdateRestartBlocker.PackageUnavailable => "UpdateRestartPackageUnavailable",
                _ => "UpdateRestartStartFailed",
            });

    private async void SourceChanged(object sender, SelectionChangedEventArgs args)
    {
        if (_rendering)
        {
            return;
        }

        var preferences = _controller.State.Preferences;
        var source = SourcePicker.SelectedItem == FolderOption
            ? UpdateSourceKind.LocalFolder
            : SourcePicker.SelectedItem == GitHubOption ? UpdateSourceKind.GitHub : UpdateSourceKind.None;
        var folder = preferences.LocalFolder;
        if (source == UpdateSourceKind.LocalFolder && folder is null)
        {
            folder = PickFolder();
            if (folder is null)
            {
                Render();
                return;
            }
        }

        await _controller.SetPreferencesAsync(preferences with { Source = source, LocalFolder = folder });
    }

    private async void ChooseFolder(object sender, RoutedEventArgs args)
    {
        if (PickFolder() is { } folder)
        {
            await _controller.SetPreferencesAsync(
                _controller.State.Preferences with { Source = UpdateSourceKind.LocalFolder, LocalFolder = folder }
            );
        }
    }

    private string? PickFolder()
    {
        var dialog = new OpenFolderDialog { Title = DesktopText.Get("ChooseUpdateFeedFolder") };
        return dialog.ShowDialog(this) == true ? dialog.FolderName : null;
    }

    private async void PreferencesChanged(object sender, RoutedEventArgs args)
    {
        if (!_rendering)
        {
            await _controller.SetPreferencesAsync(
                _controller.State.Preferences with
                {
                    CheckAtStartup = CheckAtStartupBox.IsChecked == true,
                    IncludePrereleases = IncludePrereleasesBox.IsChecked == true,
                }
            );
        }
    }

    private async void CheckNow(object sender, RoutedEventArgs args) => await _controller.CheckNowAsync();

    private async void Download(object sender, RoutedEventArgs args) => await _controller.DownloadAsync();

    private async void Restart(object sender, RoutedEventArgs args) => await _controller.RestartAsync();

    private void CloseSettings(object sender, RoutedEventArgs args) => Close();

    private void WindowPreviewKeyDown(object sender, KeyEventArgs args)
    {
        if (args.Key == Key.Escape && !SourcePicker.IsDropDownOpen && Keyboard.Modifiers == ModifierKeys.None)
        {
            args.Handled = true;
            Close();
        }
    }
}
