using System.Buffers.Binary;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Windows.Interop;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace Deifinu.App.Rendering;

/// <summary>Runs a short-lived WebView2 renderer without starting the desktop viewer or its host bridge.</summary>
internal static class ScreenRenderHost
{
    private const string Mode = "--render-screen";
    private const int SurfacePixels = 320;
    private const int MaximumDimension = 8192;
    private const int MaximumPixels = 32 * 1024 * 1024;
    private const int MaximumLayoutCharacters = 16 * 1024 * 1024;
    private const int MaximumEncodedImageCharacters = 192 * 1024 * 1024;
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(90);
    private static readonly TimeSpan ReadyPoll = TimeSpan.FromMilliseconds(50);

    internal static bool IsRenderRequest(string[] args) => args is [Mode, ..];

    internal static int Run(string[] args)
    {
        if (args is not [Mode, var root])
            return 1;

        var dispatcher = Dispatcher.CurrentDispatcher;
        var result = 1;
        dispatcher.InvokeAsync(async () =>
        {
            ScreenRenderStage? stage = null;
            using var timeout = new CancellationTokenSource(Timeout);
            try
            {
                stage = ScreenRenderStage.Open(root);
                stage.RequireFreshOutputs();
                await RenderAsync(stage, timeout.Token);
                result = 0;
            }
            catch (Exception exception)
            {
                var (code, message) = exception switch
                {
                    RenderFailure error => (error.Code, error.Message),
                    OperationCanceledException => (
                        "render_timeout",
                        "The screen did not finish rendering in 90 seconds."
                    ),
                    WebView2RuntimeNotFoundException => (
                        "render_runtime_missing",
                        "Microsoft Edge WebView2 Runtime is required."
                    ),
                    JsonException => (
                        "render_invalid_json",
                        "The renderer could not read its request or result."
                    ),
                    InvalidDataException => ("render_invalid_bundle", exception.Message),
                    IOException or UnauthorizedAccessException => (
                        "render_workspace_error",
                        exception.Message
                    ),
                    _ => (
                        "render_failed",
                        "The local WebView2 renderer could not complete the request."
                    ),
                };
                try
                {
                    stage?.WriteError(code, message.Length <= 1024 ? message : message[..1024]);
                }
                catch (Exception writeError)
                    when (writeError is IOException or UnauthorizedAccessException)
                {
                    // This is a private workspace. The exit code remains meaningful if it could not be written.
                }
            }
            finally
            {
                dispatcher.BeginInvokeShutdown(DispatcherPriority.Background);
            }
        });
        Dispatcher.Run();
        return result;
    }

    private static async Task RenderAsync(ScreenRenderStage stage, CancellationToken token)
    {
        var request = stage.ReadRequest();
        var files = stage.ListBundleFiles();
        var webRoot = Path.Combine(AppContext.BaseDirectory, "wwwroot");
        if (!File.Exists(Path.Combine(webRoot, "render.html")))
        {
            throw new RenderFailure(
                "render_assets_missing",
                "The packaged Deifinu renderer assets are missing."
            );
        }

        // Force a new private data folder even if desktop WebView2 has an environment-level override.
        Environment.SetEnvironmentVariable("WEBVIEW2_USER_DATA_FOLDER", stage.Profile);
        Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", null);
        Environment.SetEnvironmentVariable("WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER", null);
        Environment.SetEnvironmentVariable("WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", null);
        var options = new CoreWebView2EnvironmentOptions
        {
            ExclusiveUserDataFolderAccess = true,
            AdditionalBrowserArguments =
                "--disable-background-networking --disable-renderer-backgrounding --disable-backgrounding-occluded-windows",
        };
        var environment = await CoreWebView2Environment
            .CreateAsync(userDataFolder: stage.Profile, options: options)
            .WaitAsync(token);
        if (
            !string.Equals(
                Path.TrimEndingDirectorySeparator(Path.GetFullPath(environment.UserDataFolder)),
                stage.Profile,
                StringComparison.OrdinalIgnoreCase
            )
        )
        {
            throw new RenderFailure(
                "render_browser_profile",
                "WebView2 did not use the isolated render profile."
            );
        }

        using var surface = CreateOffscreenSurface();
        var controller = await environment
            .CreateCoreWebView2ControllerAsync(surface.Handle)
            .WaitAsync(token);
        var browserExited = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        environment.BrowserProcessExited += (_, _) => browserExited.TrySetResult();
        try
        {
            controller.Bounds = new Rectangle(0, 0, SurfacePixels, SurfacePixels);
            controller.IsVisible = true;
            var browser = controller.CoreWebView2;
            Configure(
                browser,
                new ScreenRenderResources(environment, webRoot, stage.Bundle, files)
            );

            var requestJson = JsonSerializer.Serialize(
                new
                {
                    request.Screen,
                    request.Language,
                    files,
                },
                ScreenRenderStage.Json
            );
            await browser
                .AddScriptToExecuteOnDocumentCreatedAsync(
                    $"globalThis.__DEIFINU_RENDER_REQUEST__ = {requestJson};"
                )
                .WaitAsync(token);
            await SetViewportAsync(browser, SurfacePixels, SurfacePixels, token);
            await NavigateAsync(browser, token);
            var (report, width, height) = await WaitForRenderAsync(browser, token);
            var png = await CaptureAsync(browser, width, height, token);
            stage.WriteResult(png, report);
        }
        finally
        {
            controller.Close();
            // Give WebView2 a short opportunity to release the workspace files before the CLI disposes it.
            try
            {
                await browserExited.Task.WaitAsync(TimeSpan.FromSeconds(4));
            }
            catch (TimeoutException) { }
        }
    }

    private static HwndSource CreateOffscreenSurface()
    {
        const int virtualScreenLeft = 76;
        const int virtualScreenTop = 77;
        const int popup = unchecked((int)0x80000000);
        const int visible = 0x10000000;
        const int noActivate = 0x08000000;
        const int toolWindow = 0x00000080;

        // WebView2 suppresses rendering when IsVisible is false. Use a non-activating
        // surface entirely outside the virtual desktop while keeping its compositor active.
        return new HwndSource(
            new HwndSourceParameters("Deifinu renderer", SurfacePixels, SurfacePixels)
            {
                WindowStyle = popup | visible,
                ExtendedWindowStyle = noActivate | toolWindow,
                PositionX = GetSystemMetrics(virtualScreenLeft) - SurfacePixels * 2,
                PositionY = GetSystemMetrics(virtualScreenTop) - SurfacePixels * 2,
            }
        );
    }

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern int GetSystemMetrics(int index);

    private static void Configure(CoreWebView2 browser, ScreenRenderResources resources)
    {
        var settings = browser.Settings;
        settings.AreHostObjectsAllowed = false;
        settings.IsWebMessageEnabled = false;
        settings.AreDevToolsEnabled = false;
        settings.AreDefaultContextMenusEnabled = false;
        settings.AreDefaultScriptDialogsEnabled = false;
        settings.AreBrowserAcceleratorKeysEnabled = false;
        browser.NavigationStarting += (_, navigation) =>
            navigation.Cancel = navigation.Uri != ScreenRenderResources.Page;
        browser.FrameNavigationStarting += (_, navigation) => navigation.Cancel = true;
        browser.NewWindowRequested += (_, window) => window.Handled = true;
        browser.LaunchingExternalUriScheme += (_, scheme) => scheme.Cancel = true;
        browser.PermissionRequested += (_, permission) =>
            permission.State = CoreWebView2PermissionState.Deny;
        browser.DownloadStarting += (_, download) =>
            (download.Cancel, download.Handled) = (true, true);
        browser.AddWebResourceRequestedFilter(
            "*",
            CoreWebView2WebResourceContext.All,
            CoreWebView2WebResourceRequestSourceKinds.All
        );
        browser.WebResourceRequested += resources.Serve;
    }

    private static async Task NavigateAsync(CoreWebView2 browser, CancellationToken token)
    {
        var navigated = new TaskCompletionSource<bool>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        ulong? navigationId = null;
        browser.NavigationStarting += (_, navigation) =>
        {
            if (navigation.Uri == ScreenRenderResources.Page)
                navigationId = navigation.NavigationId;
        };
        browser.NavigationCompleted += (_, completion) =>
        {
            if (completion.NavigationId == navigationId)
                navigated.TrySetResult(completion.IsSuccess);
        };
        browser.ProcessFailed += (_, _) => navigated.TrySetResult(false);
        browser.Navigate(ScreenRenderResources.Page);
        if (!await navigated.Task.WaitAsync(token) || browser.Source != ScreenRenderResources.Page)
        {
            throw new RenderFailure(
                "render_page_error",
                "The packaged renderer page could not be loaded."
            );
        }
    }

    private static async Task<(JsonElement Report, int Width, int Height)> WaitForRenderAsync(
        CoreWebView2 browser,
        CancellationToken token
    )
    {
        (int Width, int Height)? viewport = null;
        while (browser.Source == ScreenRenderResources.Page)
        {
            if (viewport is null)
            {
                var size = await browser
                    .ExecuteScriptAsync("globalThis.__DEIFINU_RENDER_SIZE__ ?? null")
                    .WaitAsync(token);
                if (size != "null")
                {
                    using var dimensions = JsonDocument.Parse(size);
                    viewport = PixelSize(dimensions.RootElement);
                    await SetViewportAsync(
                        browser,
                        viewport.Value.Width,
                        viewport.Value.Height,
                        token
                    );
                }
            }

            var output = await browser
                .ExecuteScriptAsync("globalThis.__DEIFINU_RENDER_RESULT__ ?? null")
                .WaitAsync(token);
            if (output.Length > MaximumLayoutCharacters)
            {
                throw new RenderFailure(
                    "render_layout_too_large",
                    "The layout report exceeds the renderer size limit."
                );
            }
            if (output != "null")
            {
                using var result = JsonDocument.Parse(output);
                var data = result.RootElement;
                if (data.GetProperty("ok").ValueKind != JsonValueKind.True)
                {
                    throw new RenderFailure(
                        data.GetProperty("code").GetString() ?? "render_page_error",
                        data.GetProperty("message").GetString() ?? "The screen could not be drawn."
                    );
                }

                var (width, height) = PixelSize(data);
                if (viewport != (width, height))
                {
                    await SetViewportAsync(browser, width, height, token);
                }
                var layout = data.GetProperty("layout");
                if (layout.ValueKind != JsonValueKind.Object)
                {
                    throw new RenderFailure(
                        "render_layout_invalid",
                        "The renderer returned an invalid layout report."
                    );
                }
                return (layout.Clone(), width, height);
            }
            await Task.Delay(ReadyPoll, token);
        }

        throw new RenderFailure("render_page_error", "The renderer left its approved page.");
    }

    private static (int Width, int Height) PixelSize(JsonElement dimensions)
    {
        var width = Math.Ceiling(dimensions.GetProperty("width").GetDouble());
        var height = Math.Ceiling(dimensions.GetProperty("height").GetDouble());
        if (
            width is <= 0 or > MaximumDimension
            || height is <= 0 or > MaximumDimension
            || width * height > MaximumPixels
        )
        {
            throw new RenderFailure(
                "render_dimensions",
                "The screen must fit in an 8,192 × 8,192 image of at most 32 megapixels."
            );
        }
        return ((int)width, (int)height);
    }

    private static Task SetViewportAsync(
        CoreWebView2 browser,
        int width,
        int height,
        CancellationToken token
    ) =>
        browser
            .CallDevToolsProtocolMethodAsync(
                "Emulation.setDeviceMetricsOverride",
                JsonSerializer.Serialize(
                    new
                    {
                        width,
                        height,
                        deviceScaleFactor = 1,
                        mobile = false,
                    }
                )
            )
            .WaitAsync(token);

    private static async Task<byte[]> CaptureAsync(
        CoreWebView2 browser,
        int width,
        int height,
        CancellationToken token
    )
    {
        var capture = await browser
            .CallDevToolsProtocolMethodAsync(
                "Page.captureScreenshot",
                JsonSerializer.Serialize(
                    new
                    {
                        format = "png",
                        fromSurface = true,
                        captureBeyondViewport = true,
                        clip = new
                        {
                            x = 0,
                            y = 0,
                            width,
                            height,
                            scale = 1,
                        },
                    }
                )
            )
            .WaitAsync(token);
        if (capture.Length > MaximumEncodedImageCharacters)
        {
            throw new RenderFailure(
                "render_image_too_large",
                "The screenshot exceeds the renderer size limit."
            );
        }

        using var json = JsonDocument.Parse(capture);
        var png = json.RootElement.GetProperty("data").GetBytesFromBase64();
        ReadOnlySpan<byte> signature = [137, 80, 78, 71, 13, 10, 26, 10];
        if (
            png.Length < 24
            || !png.AsSpan().StartsWith(signature)
            || BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(16, 4)) != width
            || BinaryPrimitives.ReadInt32BigEndian(png.AsSpan(20, 4)) != height
        )
        {
            throw new RenderFailure(
                "render_image_dimensions",
                "The browser screenshot dimensions differ from the screen."
            );
        }
        return png;
    }

    private sealed class RenderFailure(string code, string message) : Exception(message)
    {
        internal string Code { get; } = code;
    }
}
