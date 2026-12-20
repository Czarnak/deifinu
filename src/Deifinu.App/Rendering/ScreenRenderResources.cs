using System.IO;
using Microsoft.Web.WebView2.Core;

namespace Deifinu.App.Rendering;

/// <summary>Serves the renderer without a listener or a filesystem mapping in the browser.</summary>
internal sealed class ScreenRenderResources(
    CoreWebView2Environment environment,
    string webRoot,
    string bundleRoot,
    IReadOnlyList<string> bundleFiles
)
{
    private const string Origin = "https://deifinu-render.invalid";
    internal const string Page = Origin + "/render.html";
    private const string Headers = "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff";
    private const string ContentPolicy =
        "Content-Security-Policy: default-src 'none'; "
        + "connect-src 'self'; img-src blob: data:; font-src 'self'; "
        + "style-src 'self' 'unsafe-inline'; script-src "
        + Origin
        + "/assets/; "
        + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
    private const string BundlePrefix = "/bundle/";
    private const string AssetPrefix = "/assets/";

    private readonly HashSet<string> _bundleFiles = new(bundleFiles, StringComparer.Ordinal);

    internal void Serve(object? sender, CoreWebView2WebResourceRequestedEventArgs arguments)
    {
        try
        {
            if (
                arguments.Request.Method != "GET"
                || !Uri.TryCreate(arguments.Request.Uri, UriKind.Absolute, out var uri)
                || uri.GetLeftPart(UriPartial.Authority) != Origin
                || uri.Query.Length != 0
            )
            {
                arguments.Response = environment.CreateWebResourceResponse(
                    null,
                    403,
                    "Forbidden",
                    Headers
                );
                return;
            }

            var path = Uri.UnescapeDataString(uri.AbsolutePath);
            var context = arguments.ResourceContext;
            if (path == "/render.html" && context == CoreWebView2WebResourceContext.Document)
            {
                arguments.Response = Read(
                    webRoot,
                    "render.html",
                    "text/html; charset=utf-8",
                    html: true
                );
                return;
            }

            if (
                path.StartsWith(AssetPrefix, StringComparison.Ordinal)
                && AssetType(path, context) is { } type
            )
            {
                arguments.Response = Read(webRoot, path[1..], type);
                return;
            }

            if (
                context == CoreWebView2WebResourceContext.XmlHttpRequest
                && path.StartsWith(BundlePrefix, StringComparison.Ordinal)
                && _bundleFiles.Contains(path[BundlePrefix.Length..])
            )
            {
                arguments.Response = Read(
                    bundleRoot,
                    path[BundlePrefix.Length..],
                    "application/octet-stream"
                );
                return;
            }
        }
        catch (Exception exception)
            when (exception is IOException or UnauthorizedAccessException or UriFormatException)
        {
            // Leave no path or staged file contents in the browser error response.
        }

        arguments.Response = environment.CreateWebResourceResponse(null, 404, "Not Found", Headers);
    }

    private CoreWebView2WebResourceResponse Read(
        string folder,
        string name,
        string contentType,
        bool html = false
    )
    {
        using var file = ScreenRenderStage.OpenFile(folder, name);
        var buffer = new byte[file.Length];
        file.ReadExactly(buffer);
        var responseHeaders = Headers + "\r\nContent-Type: " + contentType;
        if (html)
            responseHeaders += "\r\n" + ContentPolicy;
        return environment.CreateWebResourceResponse(
            new MemoryStream(buffer, writable: false),
            200,
            "OK",
            responseHeaders
        );
    }

    private static string? AssetType(string path, CoreWebView2WebResourceContext context) =>
        (Path.GetExtension(path).ToLowerInvariant(), context) switch
        {
            (".js" or ".mjs", CoreWebView2WebResourceContext.Script) =>
                "text/javascript; charset=utf-8",
            (".css", CoreWebView2WebResourceContext.Stylesheet) => "text/css; charset=utf-8",
            (".woff2", CoreWebView2WebResourceContext.Font) => "font/woff2",
            (".woff", CoreWebView2WebResourceContext.Font) => "font/woff",
            (".ttf", CoreWebView2WebResourceContext.Font) => "font/ttf",
            (".otf", CoreWebView2WebResourceContext.Font) => "font/otf",
            _ => null,
        };
}
