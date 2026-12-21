using System.ComponentModel;
using System.IO;
using System.Security;
using System.Windows;
using Microsoft.Win32;

namespace Deifinu.App;

internal sealed class DesktopTheme : IDisposable
{
    private readonly Application _app;
    private ResourceDictionary? _palette;
    private string? _paletteName;
    private bool? _viewerDark;
    private bool _disposed;

    internal DesktopTheme(Application app)
    {
        _app = app;
        ApplyPalette();
        SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;
        SystemParameters.StaticPropertyChanged += OnSystemParametersChanged;
    }

    internal void SetViewerTheme(bool dark)
    {
        _viewerDark = dark;
        ApplyPalette();
    }

    private void ApplyPalette()
    {
        if (_disposed)
        {
            return;
        }

        var name = SystemParameters.HighContrast
            ? "HighContrast"
            : (_viewerDark ?? AppsPreferDark()) ? "Dark" : "Light";
        if (name == _paletteName)
        {
            return;
        }

        var next = new ResourceDictionary { Source = new Uri($"/Deifinu;component/Themes/{name}.xaml", UriKind.Relative) };
        var dictionaries = _app.Resources.MergedDictionaries;
        if (_palette is null)
        {
            dictionaries.Insert(0, next);
        }
        else
        {
            dictionaries[dictionaries.IndexOf(_palette)] = next;
        }
        _palette = next;
        _paletteName = name;
    }

    private static bool AppsPreferDark()
    {
        try
        {
            using var personalization = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"
            );
            return personalization?.GetValue("AppsUseLightTheme") is 0;
        }
        catch (Exception exception) when (exception is SecurityException or UnauthorizedAccessException or IOException)
        {
            return false;
        }
    }

    private void OnUserPreferenceChanged(object sender, UserPreferenceChangedEventArgs args) =>
        _app.Dispatcher.InvokeAsync(ApplyPalette);

    private void OnSystemParametersChanged(object? sender, PropertyChangedEventArgs args)
    {
        if (args.PropertyName == nameof(SystemParameters.HighContrast))
        {
            _app.Dispatcher.InvokeAsync(ApplyPalette);
        }
    }

    public void Dispose()
    {
        _disposed = true;
        SystemEvents.UserPreferenceChanged -= OnUserPreferenceChanged;
        SystemParameters.StaticPropertyChanged -= OnSystemParametersChanged;
    }
}
