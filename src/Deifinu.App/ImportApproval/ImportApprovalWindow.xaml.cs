using System.ComponentModel;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Automation;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Microsoft.Win32;

namespace Deifinu.App.ImportApproval;

internal enum ImportApprovalOperation
{
    Create,
    Replace,
    Merge,
}

internal sealed record ImportApprovalScreen(
    string Id,
    string Name,
    string SourcePath,
    ImportApprovalOperation Operation,
    string Details,
    IReadOnlyList<string>? Blockers = null,
    string Kind = "screen"
);

internal sealed record ImportApprovalPreview(
    string PlanFingerprint,
    string Project,
    string Target,
    IReadOnlyList<ImportApprovalScreen> Screens,
    IReadOnlyList<string> Blockers,
    bool Direct = false
);

internal sealed record ImportApprovalRequest(
    string PlanFingerprint,
    string Destination,
    IReadOnlySet<string> Replacements
);

internal sealed record ImportApprovalResult(bool Published, string Message);

internal partial class ImportApprovalWindow : Window
{
    private readonly string _fingerprint;
    private readonly Func<ImportApprovalRequest, Task<ImportApprovalResult>> _approve;
    private readonly ScreenRow[] _screens;
    private readonly bool _hasBlockers;
    private readonly bool _direct;
    private bool _ready;
    private bool _used;
    private bool _publishing;

    public ImportApprovalWindow(
        ImportApprovalPreview preview,
        Func<ImportApprovalRequest, Task<ImportApprovalResult>> approve,
        string? suggestedDestination = null
    )
    {
        var blockers = preview.Blockers.ToList();
        _fingerprint = preview.PlanFingerprint;
        _direct = preview.Direct;
        _approve = approve;
        _screens = preview
            .Screens.Select(screen => new ScreenRow(screen, UpdateApproval))
            .ToArray();
        if (_screens.Length == 0)
            blockers.Add("This plan contains no changes to export.");
        if (
            string.IsNullOrWhiteSpace(_fingerprint)
            || _screens.Any(row => !row.HasIdentity)
            || _screens.Select(row => row.Id).Distinct(StringComparer.Ordinal).Count()
                != _screens.Length
        )
            blockers.Add("The plan does not identify each item uniquely.");
        _hasBlockers = blockers.Count != 0 || _screens.Any(row => row.Blocked);

        InitializeComponent();
        if (_direct)
        {
            Title = ReviewHeading.Text = "Review direct import to TIA Portal";
            ReviewInstructions.Text = "Confirm each replacement or merge. Deifinu compares the attached device again, backs up originals, and reads each item back. Save the TIA project before starting.";
            CompleteExportText.Text = "I saved this TIA project and want to import directly into the selected device.";
            DestinationLabel.Content = "New backup folder";
            AutomationProperties.SetName(Destination, "New backup folder");
            Approve.Content = "Approve direct import";
        }
        ProjectPath.Text = preview.Project;
        TargetIdentity.Text = preview.Target;
        Blockers.Text = string.Join(Environment.NewLine, blockers);
        Blockers.Visibility = blockers.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        ScreenList.ItemsSource = _screens;
        Destination.Text = suggestedDestination ?? "";
        _ready = true;
        UpdateApproval();
    }

    public ImportApprovalResult? Result { get; private set; }

    private void DestinationChanged(object sender, TextChangedEventArgs args) => UpdateApproval();

    private void BrowseParent(object sender, RoutedEventArgs args)
    {
        var dialog = new OpenFolderDialog
        {
            Title = _direct ? "Choose the parent of the new backup folder" : "Choose the parent of the new export folder",
        };
        if (
            TryDestinationPath(out var current)
            && Path.GetDirectoryName(current) is { } parent
            && Directory.Exists(parent)
        )
            dialog.InitialDirectory = parent;
        if (dialog.ShowDialog(this) == true)
            Destination.Text = Path.Combine(dialog.FolderName, _direct ? "Deifinu-Import-Backup" : "Deifinu-Import");
    }

    private bool NewDestination(out string path, out string hint)
    {
        hint = "Enter the full path of a new folder. Deifinu creates it after approval.";
        if (!TryDestinationPath(out path))
            return false;
        if (Path.Exists(path))
        {
            hint = "This path already exists. Choose a new folder name.";
            return false;
        }
        if (!Directory.Exists(Path.GetDirectoryName(path)))
        {
            hint = "The parent folder must already exist.";
            return false;
        }
        hint = path.Equals(Destination.Text, StringComparison.Ordinal) ? "" : path;
        return true;
    }

    private bool TryDestinationPath(out string path)
    {
        path = "";
        var value = Destination.Text.Trim();
        if (!Path.IsPathFullyQualified(value))
            return false;
        try
        {
            path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(value));
            return true;
        }
        catch (Exception exception)
            when (exception is ArgumentException or IOException or NotSupportedException)
        {
            return false;
        }
    }

    private void CompleteExportChanged(object sender, RoutedEventArgs args) => UpdateApproval();

    private void UpdateApproval()
    {
        if (!_ready || _used)
            return;
        var validDestination = NewDestination(out _, out var hint);
        DestinationStatus.Text = hint;
        var missingChoices = _screens.Any(row => row.NeedsReplacement && !row.Replace);
        var exportConfirmed = CompleteExport.IsChecked == true;
        ApprovalStatus.Text =
            _hasBlockers ? "Resolve the issues shown above before exporting."
            : !exportConfirmed ? _direct ? "Confirm the saved project and direct import." : "Confirm the complete, fresh target export."
            : missingChoices ? "Confirm every replacement or merge in this plan."
            : "";
        Approve.IsEnabled = !_hasBlockers && exportConfirmed && !missingChoices && validDestination;
    }

    private async void ApproveClick(object sender, RoutedEventArgs args)
    {
        UpdateApproval();
        if (_used || !Approve.IsEnabled || !NewDestination(out var destination, out _))
            return;

        var replacements = _screens
            .Where(row => row.Replace)
            .Select(row => row.Id)
            .ToHashSet(StringComparer.Ordinal);
        var request = new ImportApprovalRequest(_fingerprint, destination, replacements);
        _used = true;
        _publishing = true;
        Approve.IsEnabled = false;
        CloseReview.IsEnabled = false;
        ReviewPanel.IsEnabled = false;
        ApprovalStatus.Text = _direct
            ? "Comparing with TIA, backing up, and importing approved items…"
            : "Checking the plan and creating the export folder…";
        try
        {
            Result = await _approve(request);
            ApprovalStatus.Text = Result.Message;
        }
        catch (Exception exception)
            when (EditorProjectPaths.IsFileError(exception)
                || exception
                    is InvalidOperationException
                        or FormatException
                        or OperationCanceledException
                        or TimeoutException
                        or ProtocolException
            )
        {
            Result = new(false, exception.Message);
            ApprovalStatus.Text = Result.Message;
        }
        finally
        {
            _publishing = false;
            CloseReview.IsEnabled = true;
            CloseReview.Content = "Close";
            CloseReview.Focus();
        }
    }

    private void StopClosingDuringPublication(object? sender, CancelEventArgs args)
    {
        if (_publishing)
            args.Cancel = true;
    }

    private sealed class ScreenRow(ImportApprovalScreen screen, Action onChoiceChanged)
    {
        private bool _replace;

        public string Id => screen.Id;
        public string Name => screen.Name;
        public string SourcePath => screen.SourcePath;
        public bool HasIdentity =>
            !string.IsNullOrWhiteSpace(Id) && Enum.IsDefined(screen.Operation);
        public bool Blocked => screen.Blockers is { Count: > 0 };
        public bool NeedsReplacement => screen.Operation is ImportApprovalOperation.Replace or ImportApprovalOperation.Merge;
        public bool CanReplace => NeedsReplacement && !Blocked;
        public string Status =>
            Blocked ? "Blocked"
            : NeedsReplacement ? $"Existing {screen.Kind}"
            : $"New {screen.Kind}";
        public string Details =>
            string.Join(
                Environment.NewLine,
                new[] { screen.Details }.Concat(screen.Blockers ?? [])
            );
        public string ReplaceCaption => screen.Operation == ImportApprovalOperation.Merge
            ? "Merge these tag rows"
            : $"Replace this {screen.Kind}";
        public string ReplaceLabel => screen.Operation == ImportApprovalOperation.Merge
            ? $"Merge tags into {Name} ({SourcePath})"
            : $"Replace {screen.Kind} {Name} ({SourcePath})";
        public Visibility ReplaceVisibility =>
            NeedsReplacement ? Visibility.Visible : Visibility.Collapsed;

        public bool Replace
        {
            get => _replace;
            set
            {
                _replace = CanReplace && value;
                onChoiceChanged();
            }
        }
    }
}
