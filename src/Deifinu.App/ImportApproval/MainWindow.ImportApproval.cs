using System.Windows;
using Deifinu.App.Bridge;
using Deifinu.App.ImportApproval;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Microsoft.Win32;

namespace Deifinu.App;

public partial class MainWindow
{
    private bool _openingImportPlan;

    private async void OpenImportApproval(object sender, RoutedEventArgs args)
    {
        if (_openingImportPlan)
            return;
        var picker = new OpenFileDialog
        {
            Title = "Open a Deifinu VCI import plan",
            Filter = "Deifinu import plan (*.json)|*.json",
            CheckFileExists = true,
        };
        if (picker.ShowDialog(this) != true)
            return;

        _openingImportPlan = true;
        try
        {
            var reviewed = await Task.Run(() =>
                EditorImportPlanSession
                    .Refresh(EditorImportPlanSession.ReadDocument(picker.FileName))
                    .Document
            );
            ShowImportApproval(
                new(reviewed.Review, (replacements, destination) =>
                    EditorImportPlanSession.Approve(reviewed, replacements, destination)
                )
            );
        }
        catch (Exception exception)
            when (EditorProjectPaths.IsFileError(exception)
                || exception is InvalidOperationException
            )
        {
            MessageBox.Show(
                this,
                exception.Message,
                "Could not open the import plan",
                MessageBoxButton.OK,
                MessageBoxImage.Warning
            );
        }
        finally
        {
            _openingImportPlan = false;
        }
    }

    private void OpenEditorImportApproval(EditorImportReview review)
    {
        if (_closed)
            return;
        if (_openingImportPlan)
            throw new InvalidOperationException(
                "Close the current import review before opening another."
            );
        _openingImportPlan = true;
        try
        {
            ShowImportApproval(review);
        }
        finally
        {
            _openingImportPlan = false;
        }
    }

    private void ShowImportApproval(EditorImportReview review)
    {
        var plan = review.Plan;
        var preview = new ImportApprovalPreview(
            plan.PlanId,
            plan.ProjectIdentity,
            $"{plan.DevicePath}\nFresh target export: {plan.TargetIdentity}",
            plan.Screens.Select(Row).Concat((plan.Assets ?? []).Select(Row)).ToArray(),
            plan.Diagnostics.Select(issue => issue.Message).ToArray()
        );
        var dialog = new ImportApprovalWindow(preview, request =>
            Task.Run(() =>
            {
                if (request.PlanFingerprint != plan.PlanId)
                    return new ImportApprovalResult(
                        false,
                        "The reviewed plan changed. Open the plan again."
                    );

                review.Approve(request.Replacements, request.Destination);
                return new ImportApprovalResult(
                    true,
                    $"VCI handoff prepared in {request.Destination}. Follow instructions.txt to import it in TIA Portal."
                );
            })
        )
        {
            Owner = this,
        };
        dialog.ShowDialog();
    }

    private static ImportApprovalScreen Row(VciImportScreenPlan screen)
    {
        var existing = screen.Target is not null;
        var details = existing
            ? $"Target: {screen.Target!.SourcePath}. Check the screen in TIA for responsive layout or SiVArc data omitted from a VCI export."
            : "Creates a screen on the selected device.";
        if (screen.ChangedTargetFiles.Count != 0)
            details += $" Changed files: {string.Join(", ", screen.ChangedTargetFiles)}";
        return new(
            screen.Edited.SourcePath,
            screen.Edited.Name,
            screen.Edited.SourcePath,
            existing ? ImportApprovalOperation.Replace : ImportApprovalOperation.Create,
            details,
            screen
                .Diagnostics.Where(issue => issue.Code != "screen_replace_required")
                .Select(issue => issue.Message)
                .ToArray()
        );
    }

    private static ImportApprovalScreen Row(VciImportAssetPlan asset)
    {
        var existing = asset.Target is not null;
        var kind = asset.Edited.Kind == EditorImportAssets.Script ? "script" : "tag table";
        var merges = asset.Edited.Kind == EditorTagImport.Kind;
        var details = existing ? $"Target: {asset.Target!.SourcePath}." : $"Creates a {kind} on the selected device.";
        if (existing && merges)
            details += " The import merges only the rows shown below. VCI cannot undo tag merges.";
        if (asset.Changes.Count != 0)
            details += Environment.NewLine + string.Join(Environment.NewLine, asset.Changes);
        return new(
            asset.Edited.SourcePath,
            asset.Edited.Name,
            asset.Edited.SourcePath,
            !existing ? ImportApprovalOperation.Create
                : merges ? ImportApprovalOperation.Merge
                : ImportApprovalOperation.Replace,
            details,
            asset.Diagnostics.Where(issue => !EditorImportAssets.NeedsApproval(issue))
                .Select(issue => issue.Message).ToArray(),
            kind
        );
    }
}
