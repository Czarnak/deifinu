using Deifinu.Contracts.Protocol;
using Deifinu.Core.Diagnostics;

namespace Deifinu.App.Bridge;

/// <summary>Runs desktop-only actions on one shareable diagnostics snapshot at a time.</summary>
public sealed class DiagnosticsBridge(
    Func<string?, DiagnosticReport> buildReport,
    Func<string, bool> copyText,
    Func<string, bool> confirmDraft,
    Func<Uri, bool> openDraft,
    bool reportingEnabled = false,
    int maximumDraftUrlLength = DiagnosticReport.MaximumIssueDraftUrlLength
)
{
    internal const string OptionsMethod = "diagnostics.options";
    internal const string CopyMethod = "diagnostics.copy";
    internal const string ReportMethod = "diagnostics.report";

    private DiagnosticReport? _copyFallback;
    private int _actionInProgress;
    private string? _lastErrorCode;

    internal static bool IsDiagnosticsMethod(string method) =>
        method is OptionsMethod or CopyMethod or ReportMethod;

    internal void RememberFailure(string? code)
    {
        if (DiagnosticReport.AllowlistedErrorCode(code) is { } allowed)
        {
            Volatile.Write(ref _lastErrorCode, allowed);
        }
    }

    internal RpcResponse Handle(RpcRequest request)
    {
        if (request.Params is not null)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InvalidRequest,
                DesktopText.Get("DiagnosticsUnexpectedParameters")
            );
        }

        return request.Method switch
        {
            OptionsMethod => RpcResponse.Success(request.Id, new OptionsResult(reportingEnabled)),
            CopyMethod => RpcResponse.Success(request.Id, new ActionResult(Run(Copy))),
            ReportMethod => RpcResponse.Success(request.Id, new ActionResult(Run(Report))),
            _ => RpcResponse.Failure(
                request.Id,
                ErrorCodes.UnknownMethod,
                DesktopText.Get("DiagnosticsUnknownAction")
            ),
        };
    }

    private ActionStatus Run(Func<ActionStatus> action)
    {
        if (Interlocked.Exchange(ref _actionInProgress, 1) != 0)
        {
            return ActionStatus.Unavailable;
        }

        try
        {
            return action();
        }
        catch (Exception)
        {
            // Return a fixed status across the bridge even when a native action fails.
            return ActionStatus.Unavailable;
        }
        finally
        {
            Volatile.Write(ref _actionInProgress, 0);
        }
    }

    private ActionStatus Copy()
    {
        var report = _copyFallback ?? buildReport(Volatile.Read(ref _lastErrorCode));
        if (!copyText(report.Text))
        {
            return ActionStatus.Unavailable;
        }

        _copyFallback = null;
        return ActionStatus.Copied;
    }

    private ActionStatus Report()
    {
        if (!reportingEnabled)
        {
            return ActionStatus.Unavailable;
        }

        _copyFallback = null;
        var report = buildReport(Volatile.Read(ref _lastErrorCode));
        if (!confirmDraft(report.Text))
        {
            return ActionStatus.Cancelled;
        }

        if (TryOpenDraft(report))
        {
            return ActionStatus.Opened;
        }

        _copyFallback = report;
        return ActionStatus.CopySuggested;
    }

    private bool TryOpenDraft(DiagnosticReport report)
    {
        try
        {
            return report.CreateIssueDraftUri(maximumDraftUrlLength) is { } uri && openDraft(uri);
        }
        catch (Exception)
        {
            return false;
        }
    }

    private sealed record OptionsResult(bool ReportingEnabled);

    private sealed record ActionResult(ActionStatus Status);

    private enum ActionStatus
    {
        Copied,
        Opened,
        Cancelled,
        CopySuggested,
        Unavailable,
    }
}
