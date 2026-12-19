using System.Runtime.InteropServices;
using System.Text.Json;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Diagnostics;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Tests.Core;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class DiagnosticsBridgeTests
{
    private const string Source = "https://app.deifinu.local/index.html";
    private const string CopyMethod = "diagnostics.copy";
    private const string ReportMethod = "diagnostics.report";
    private const string OptionsMethod = "diagnostics.options";

    [Fact]
    public void ReportsRetainOnlyTheLatestAllowlistedRegularBridgeFailure()
    {
        const string unapprovedCode = "synthetic-project-specific-error";
        const string privateDetail = "synthetic worker exception containing private project data";
        using var workers = new ScriptedWorkerFactory();
        var currentCode = unapprovedCode;
        workers.Handlers[WorkerMethods.ListPortals] = (_, _) =>
            throw new ProtocolException(currentCode, privateDetail);
        string? copied = null;
        var diagnostics = new DiagnosticsBridge(
            errorCode => SyntheticReport(errorCode: errorCode),
            text =>
            {
                copied = text;
                return true;
            },
            _ => false,
            _ => false
        );
        using var host = new HostBridge(
            "1.2.3",
            () => new DoctorResult(),
            pickVciWorkspace: () => null,
            workers: workers,
            diagnostics: diagnostics
        );

        Assert.Equal(unapprovedCode, Send(host, HostMethods.TiaListPortals).Error?.Code);
        Assert.Equal("copied", Status(Send(host, CopyMethod)));
        using (var firstReport = JsonDocument.Parse(Assert.IsType<string>(copied)))
        {
            Assert.False(firstReport.RootElement.TryGetProperty("errorCode", out _));
        }

        currentCode = ErrorCodes.OpennessUnavailable;
        Assert.Equal(currentCode, Send(host, HostMethods.TiaListPortals).Error?.Code);
        currentCode = ErrorCodes.OpennessAccessDenied;
        Assert.Equal(currentCode, Send(host, HostMethods.TiaListPortals).Error?.Code);
        currentCode = unapprovedCode;
        Assert.Equal(unapprovedCode, Send(host, HostMethods.TiaListPortals).Error?.Code);
        var diagnosticFailure = Send(host, ReportMethod, new { report = privateDetail });
        Assert.Equal(ErrorCodes.InvalidRequest, diagnosticFailure.Error?.Code);

        Assert.Equal("copied", Status(Send(host, CopyMethod)));
        var finalText = Assert.IsType<string>(copied);
        using var finalReport = JsonDocument.Parse(finalText);
        Assert.Equal(
            ErrorCodes.OpennessAccessDenied,
            finalReport.RootElement.GetProperty("errorCode").GetString()
        );
        Assert.DoesNotContain(unapprovedCode, finalText);
        Assert.DoesNotContain(privateDetail, finalText);
    }

    [Fact]
    public void PublicDraftContainsExactlyTheLocallyConfirmedAndCopiedReport()
    {
        const string privateIdentifier = "synthetic-project-238954";
        const string networkPath = @"\\example.test\engineering\private";
        const string privateText = "synthetic credential: diagnostic-fixture-only";
        var doctor = new DoctorResult
        {
            Checks =
            {
                new DoctorCheck
                {
                    Id = "os",
                    Status = DoctorStatus.Pass,
                    Title = privateIdentifier,
                    Detail = networkPath,
                    Fix = privateText,
                },
            },
        };
        var report = SyntheticReport(doctor: doctor);
        string? copied = null;
        string? preview = null;
        Uri? launched = null;
        using var host = CreateHost(
            () => report,
            text =>
            {
                copied = text;
                return true;
            },
            text =>
            {
                Assert.Null(launched);
                preview = text;
                return true;
            },
            uri =>
            {
                launched = uri;
                return true;
            },
            reportingEnabled: true
        );

        Assert.True(
            Send(host, OptionsMethod).Result!.Value.GetProperty("reportingEnabled").GetBoolean()
        );
        Assert.Equal("copied", Status(Send(host, CopyMethod)));
        Assert.Equal("opened", Status(Send(host, ReportMethod)));
        Assert.Equal(report.Text, copied);
        Assert.Equal(report.Text, preview);

        var uri = Assert.IsType<Uri>(launched);
        Assert.Equal("https", uri.Scheme);
        Assert.Equal("github.com", uri.Host);
        Assert.Equal("/Czarnak/deifinu/issues/new", uri.AbsolutePath);
        var fields = uri.Query[1..]
            .Split('&')
            .Select(pair => pair.Split('=', 2))
            .ToDictionary(pair => pair[0], pair => Uri.UnescapeDataString(pair[1]));
        var syntheticForm = new { FileName = "bug-report.yml", TextareaId = "diagnostics" };
        Assert.Equal(2, fields.Count);
        Assert.Equal(syntheticForm.FileName, fields["template"]);
        var diagnostics = fields[syntheticForm.TextareaId];
        Assert.Equal(preview, diagnostics);
        Assert.DoesNotContain(privateIdentifier, diagnostics);
        Assert.DoesNotContain(networkPath, diagnostics);
        Assert.DoesNotContain(privateText, diagnostics);
        using var decoded = JsonDocument.Parse(diagnostics);
        Assert.Equal(
            "pass",
            decoded.RootElement.GetProperty("doctorChecks").GetProperty("os").GetString()
        );
    }

    [Fact]
    public void PrivateModeOffersClipboardOnlyAndNeverBuildsAnIssueDraft()
    {
        var built = 0;
        var confirmed = 0;
        var launched = 0;
        string? copied = null;
        using var host = CreateHost(
            () =>
            {
                built++;
                return SyntheticReport();
            },
            text =>
            {
                copied = text;
                return true;
            },
            _ =>
            {
                confirmed++;
                return true;
            },
            _ =>
            {
                launched++;
                return true;
            }
        );

        Assert.False(
            Send(host, OptionsMethod).Result!.Value.GetProperty("reportingEnabled").GetBoolean()
        );
        Assert.Equal("unavailable", Status(Send(host, ReportMethod)));
        Assert.Equal(0, built);
        Assert.Equal(0, confirmed);
        Assert.Equal(0, launched);

        Assert.Equal("copied", Status(Send(host, CopyMethod)));
        Assert.Equal(SyntheticReport().Text, copied);
    }

    [Theory]
    [InlineData(CopyMethod)]
    [InlineData(ReportMethod)]
    [InlineData(OptionsMethod)]
    public void DiagnosticsRejectForeignOriginsAndUnexpectedParameters(string method)
    {
        var built = 0;
        var copied = 0;
        var confirmed = 0;
        var launched = 0;
        using var host = CreateHost(
            () =>
            {
                built++;
                return SyntheticReport();
            },
            _ =>
            {
                copied++;
                return true;
            },
            _ =>
            {
                confirmed++;
                return true;
            },
            _ =>
            {
                launched++;
                return true;
            },
            reportingEnabled: true
        );

        var foreignRequest = ProtocolJson.SerializeLine(RpcRequest.Create("test", method));
        Assert.Null(host.Handle("https://app.deifinu.local.example.test/", foreignRequest));

        var badRequest = Send(
            host,
            method,
            new { uri = "https://example.test/", text = "synthetic" }
        );
        Assert.False(badRequest.Ok);
        Assert.Equal(ErrorCodes.InvalidRequest, badRequest.Error!.Code);
        Assert.Equal(0, built);
        Assert.Equal(0, copied);
        Assert.Equal(0, confirmed);
        Assert.Equal(0, launched);
    }

    [Fact]
    public void CancellingTheLocalReviewNeverLaunchesOrCopies()
    {
        var built = SyntheticReport();
        var copied = 0;
        var launched = 0;
        using var host = CreateHost(
            () => built,
            _ =>
            {
                copied++;
                return true;
            },
            text =>
            {
                Assert.Equal(built.Text, text);
                return false;
            },
            _ =>
            {
                launched++;
                return true;
            },
            reportingEnabled: true
        );

        Assert.Equal("cancelled", Status(Send(host, ReportMethod)));
        Assert.Equal(0, copied);
        Assert.Equal(0, launched);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(false, true)]
    public void FailedDraftOffersTheExactPreviewForAnExplicitCopy(
        bool oversized,
        bool launcherThrows
    )
    {
        var reviewed = SyntheticReport("1.2.3");
        var next = SyntheticReport("1.2.4");
        var built = 0;
        var launched = 0;
        string? copied = null;
        using var host = CreateHost(
            () => ++built == 1 ? reviewed : next,
            text =>
            {
                copied = text;
                return true;
            },
            text =>
            {
                Assert.Equal(reviewed.Text, text);
                return true;
            },
            _ =>
            {
                launched++;
                if (launcherThrows)
                {
                    throw new InvalidOperationException("Synthetic unavailable browser");
                }

                return false;
            },
            reportingEnabled: true,
            maximumDraftUrlLength: oversized ? 1 : DiagnosticReport.MaximumIssueDraftUrlLength
        );

        Assert.Equal("copySuggested", Status(Send(host, ReportMethod)));
        Assert.Null(copied);
        Assert.Equal(oversized ? 0 : 1, launched);
        Assert.Equal("copied", Status(Send(host, CopyMethod)));
        Assert.Equal(reviewed.Text, copied);
        Assert.Equal(1, built);
        Assert.Equal("copied", Status(Send(host, CopyMethod)));
        Assert.Equal(next.Text, copied);
    }

    private static DiagnosticReport SyntheticReport(
        string productVersion = "1.2.3",
        DoctorResult? doctor = null,
        string? errorCode = null
    ) =>
        DiagnosticReport.Create(
            ApplicationMode.Portable,
            new DiagnosticVersions(productVersion, "2.0.0"),
            new Version(10, 0, 26100),
            Architecture.X64,
            doctor,
            errorCode
        );

    private static HostBridge CreateHost(
        Func<DiagnosticReport> build,
        Func<string, bool> clipboard,
        Func<string, bool> confirm,
        Func<Uri, bool> launch,
        bool reportingEnabled = false,
        int maximumDraftUrlLength = DiagnosticReport.MaximumIssueDraftUrlLength
    ) =>
        new(
            "1.2.3",
            () => new DoctorResult(),
            diagnostics: new DiagnosticsBridge(
                _ => build(),
                clipboard,
                confirm,
                launch,
                reportingEnabled,
                maximumDraftUrlLength
            )
        );

    private static RpcResponse Send(HostBridge host, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(
            host.Handle(
                Source,
                ProtocolJson.SerializeLine(RpcRequest.Create("test", method, parameters))
            )!
        );

    private static string? Status(RpcResponse response)
    {
        Assert.True(response.Ok);
        return response.Result!.Value.GetProperty("status").GetString();
    }
}
