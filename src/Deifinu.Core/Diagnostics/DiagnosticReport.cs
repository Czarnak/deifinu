using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;

namespace Deifinu.Core.Diagnostics;

public sealed record DiagnosticVersions(
    string? Product,
    string? Worker,
    string? WebView2 = null,
    string? Tia = null
);

/// <summary>One immutable allowlisted report for local review, copy, and draft creation.</summary>
public sealed class DiagnosticReport
{
    public const string IssueTemplate = "bug-report.yml";
    public const string DiagnosticsFieldId = "diagnostics";
    public const int MaximumIssueDraftUrlLength = 2000;

    private const int MaximumReportBytes = 1024;
    private const string IssueDestination = "https://github.com/Czarnak/deifinu/issues/new";
    private const string NumericVersion = @"[0-9]{1,9}(?:\.[0-9]{1,9}){1,3}";

    private static readonly Regex NumericVersionPattern = new(
        @"\A" + NumericVersion + @"\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );
    private static readonly Regex ReleaseVersionPattern = new(
        @"\A" + NumericVersion + @"(?:-(?:rc|alpha|beta|preview)(?:\.[0-9]{1,9}){0,3})?\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );
    private static readonly JsonSerializerOptions ReportJson = new() { WriteIndented = true };
    private static readonly HashSet<string> KnownDoctorChecks = new(StringComparer.Ordinal)
    {
        "os",
        "netfx48",
        "tia-v21",
        "openness-assemblies",
        "openness-group",
        "rdf2xml",
        "webview2",
    };

    private DiagnosticReport(string text) => Text = text;

    public string Text { get; }

    public static DiagnosticReport Create(
        ApplicationMode mode,
        DiagnosticVersions versions,
        Version? windowsVersion,
        Architecture architecture,
        DoctorResult? doctorResult = null,
        string? errorCode = null
    )
    {
        var fields = new Dictionary<string, object>();
        AddVerifiedVersion(fields, "productVersion", versions.Product, ReleaseVersionPattern);
        AddVerifiedVersion(fields, "workerVersion", versions.Worker, ReleaseVersionPattern);
        AddVerifiedVersion(
            fields,
            "windowsVersion",
            windowsVersion?.ToString(),
            NumericVersionPattern
        );
        AddVerifiedVersion(fields, "webView2Version", versions.WebView2, NumericVersionPattern);
        AddVerifiedVersion(fields, "tiaVersion", versions.Tia, NumericVersionPattern);
        AddIfKnown(
            fields,
            "architecture",
            architecture switch
            {
                Architecture.X86 => "x86",
                Architecture.X64 => "x64",
                Architecture.Arm => "arm",
                Architecture.Arm64 => "arm64",
                _ => null,
            }
        );
        AddIfKnown(
            fields,
            "executionMode",
            mode switch
            {
                ApplicationMode.Development => "development",
                ApplicationMode.Installed => "installed",
                ApplicationMode.Portable => "portable",
                _ => null,
            }
        );
        AddDoctorStatuses(fields, doctorResult);
        AddIfKnown(fields, "errorCode", AllowlistedErrorCode(errorCode));

        var text = JsonSerializer.Serialize(fields, ReportJson);
        if (Encoding.UTF8.GetByteCount(text) > MaximumReportBytes)
        {
            throw new InvalidOperationException(
                "The diagnostics report exceeded its allowed size."
            );
        }

        return new DiagnosticReport(text);
    }

    public Uri? CreateIssueDraftUri(int maximumUrlLength = MaximumIssueDraftUrlLength)
    {
        var draft =
            $"{IssueDestination}?template={IssueTemplate}&{DiagnosticsFieldId}={Uri.EscapeDataString(Text)}";
        return draft.Length <= Math.Min(maximumUrlLength, MaximumIssueDraftUrlLength)
            ? new Uri(draft, UriKind.Absolute)
            : null;
    }

    private static void AddVerifiedVersion(
        Dictionary<string, object> fields,
        string key,
        string? version,
        Regex pattern
    )
    {
        if (version is { Length: > 0 and <= 80 } && pattern.IsMatch(version))
        {
            fields.Add(key, version);
        }
    }

    private static void AddIfKnown(Dictionary<string, object> fields, string key, string? value)
    {
        if (value is not null)
        {
            fields.Add(key, value);
        }
    }

    private static void AddDoctorStatuses(
        Dictionary<string, object> fields,
        DoctorResult? doctorResult
    )
    {
        if (doctorResult?.Checks is not { } checks)
        {
            return;
        }

        var statuses = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var check in checks)
        {
            if (check is null || !KnownDoctorChecks.Contains(check.Id))
            {
                continue;
            }

            var status = check.Status switch
            {
                DoctorStatus.Pass => "pass",
                DoctorStatus.Warn => "warn",
                DoctorStatus.Fail => "fail",
                _ => null,
            };
            if (status is not null)
            {
                statuses.TryAdd(check.Id, status);
            }
        }

        if (statuses.Count != 0)
        {
            fields.Add("doctorChecks", statuses);
        }
    }

    public static string? AllowlistedErrorCode(string? errorCode) =>
        errorCode
            is ErrorCodes.UnknownMethod
                or ErrorCodes.InvalidRequest
                or ErrorCodes.OpennessUnavailable
                or ErrorCodes.InternalError
                or HostErrorCodes.WorkspaceBusy
                or ErrorCodes.Cancelled
                or ErrorCodes.TargetNotFound
                or ErrorCodes.SessionLost
                or ErrorCodes.NotAttached
                or ErrorCodes.OpennessAccessDenied
                or ErrorCodes.ProjectNotVisible
                or ErrorCodes.ProjectModified
                or ViewerStartupErrorCodes.RuntimeMissing
                or ViewerStartupErrorCodes.RuntimeIncompatible
                or ViewerStartupErrorCodes.ProfileInaccessible
                or ViewerStartupErrorCodes.AssetsMissing
                or ViewerStartupErrorCodes.InitializationTimedOut
                or ViewerStartupErrorCodes.InitializationFailed
            ? errorCode
            : null;
}
