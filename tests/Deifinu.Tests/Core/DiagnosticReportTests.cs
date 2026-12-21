using System.Runtime.InteropServices;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Diagnostics;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class DiagnosticReportTests
{
    [Fact]
    public void ReportContainsOnlyTheApprovedFieldsAndCodes()
    {
        var doctor = new DoctorResult
        {
            Checks =
            {
                new DoctorCheck
                {
                    Id = "webview2",
                    Status = DoctorStatus.Warn,
                    Title = "Synthetic device name",
                    Detail = @"Unexpected exception in \\fixture-host\project\screen.xml",
                    Fix = "user Synthetic Operator with token fixture-secret-never-send",
                },
                new DoctorCheck { Id = "os", Status = DoctorStatus.Pass },
                new DoctorCheck { Id = "netfx48", Status = DoctorStatus.Fail },
                new DoctorCheck { Id = "Synthetic Device ID", Status = DoctorStatus.Fail },
                new DoctorCheck { Id = "tia-v21", Status = (DoctorStatus)12345 },
                new DoctorCheck { Id = "webview2", Status = DoctorStatus.Pass },
            },
        };
        var report = DiagnosticReport.Create(
            ApplicationMode.Portable,
            new DiagnosticVersions("0.1.0-rc.2", "0.1.0", "152.0.3960.1", "21.1"),
            new Version("10.0.26100.3476"),
            Architecture.Arm64,
            doctor,
            ErrorCodes.OpennessUnavailable
        );

        using var json = JsonDocument.Parse(report.Text);
        var root = json.RootElement;
        Assert.Equal(9, root.EnumerateObject().Count());
        Assert.Equal("0.1.0-rc.2", root.GetProperty("productVersion").GetString());
        Assert.Equal("0.1.0", root.GetProperty("workerVersion").GetString());
        Assert.Equal("10.0.26100.3476", root.GetProperty("windowsVersion").GetString());
        Assert.Equal("arm64", root.GetProperty("architecture").GetString());
        Assert.Equal("152.0.3960.1", root.GetProperty("webView2Version").GetString());
        Assert.Equal("21.1", root.GetProperty("tiaVersion").GetString());
        Assert.Equal("portable", root.GetProperty("executionMode").GetString());
        Assert.Equal(ErrorCodes.OpennessUnavailable, root.GetProperty("errorCode").GetString());
        var checks = root.GetProperty("doctorChecks");
        Assert.Equal(3, checks.EnumerateObject().Count());
        Assert.Equal("pass", checks.GetProperty("os").GetString());
        Assert.Equal("fail", checks.GetProperty("netfx48").GetString());
        Assert.Equal("warn", checks.GetProperty("webview2").GetString());
        Assert.DoesNotContain("Synthetic", report.Text);
        Assert.DoesNotContain("fixture-host", report.Text);
        Assert.DoesNotContain("fixture-secret", report.Text);
        Assert.DoesNotContain("Unexpected exception", report.Text);
    }

    [Fact]
    public void UnverifiedVersionsAndUnrecognizedCodesAreOmitted()
    {
        var report = DiagnosticReport.Create(
            ApplicationMode.Development,
            new DiagnosticVersions(
                "0.1.0-operator-name",
                "0.1.0+0123456789abcdef",
                @"\\fixture-host\project\component.dll",
                "21.1 workstation-name"
            ),
            null,
            (Architecture)12345,
            errorCode: "internal_error: fixture-secret-never-send"
        );

        using var json = JsonDocument.Parse(report.Text);
        var field = Assert.Single(json.RootElement.EnumerateObject());
        Assert.Equal("executionMode", field.Name);
        Assert.Equal("development", field.Value.GetString());
    }

    [Fact]
    public void DraftUsesTheFixedFormAndRoundTripsTheExactReport()
    {
        var report = DiagnosticReport.Create(
            ApplicationMode.Installed,
            new DiagnosticVersions("0.1.0-rc.2", "0.1.0"),
            new Version("10.0.26100"),
            Architecture.X64
        );

        var draft = Assert.IsType<Uri>(report.CreateIssueDraftUri());
        Assert.Equal("https", draft.Scheme);
        Assert.Equal("github.com", draft.Host);
        Assert.Equal("/Czarnak/deifinu/issues/new", draft.AbsolutePath);
        var query = draft.Query[1..].Split('&');
        Assert.Equal(2, query.Length);
        Assert.Equal("template=bug-report.yml", query[0]);
        var field = query[1].Split('=', 2);
        Assert.Equal("diagnostics", field[0]);
        Assert.Equal(report.Text, Uri.UnescapeDataString(field[1]));
        Assert.Contains("%0A", field[1]);
        Assert.InRange(draft.AbsoluteUri.Length, 1, DiagnosticReport.MaximumIssueDraftUrlLength);
    }

    [Fact]
    public void DraftLimitAppliesAfterEncoding()
    {
        var report = DiagnosticReport.Create(
            ApplicationMode.Development,
            new DiagnosticVersions("0.1.0", "0.1.0"),
            null,
            Architecture.X64
        );
        var draft = Assert.IsType<Uri>(report.CreateIssueDraftUri());
        Assert.NotNull(report.CreateIssueDraftUri(draft.AbsoluteUri.Length));
        Assert.Null(report.CreateIssueDraftUri(draft.AbsoluteUri.Length - 1));
    }
}
