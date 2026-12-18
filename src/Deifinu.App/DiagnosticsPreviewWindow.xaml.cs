using System.Windows;

namespace Deifinu.App;

public partial class DiagnosticsPreviewWindow : Window
{
    public DiagnosticsPreviewWindow(string text)
    {
        InitializeComponent();
        Report.Text = text;
    }

    private void Confirm(object sender, RoutedEventArgs args) => DialogResult = true;
}
