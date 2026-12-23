using System.Windows;
using System.Windows.Automation;
using Deifinu.App.Bridge;

namespace Deifinu.App;

public partial class EditorDraftCloseWindow : Window
{
    internal EditorDraftCloseWindow(EditorChangeState changes)
    {
        InitializeComponent();
        Title = DesktopText.Get("EditorDrafts");
        Warning.Text = changes.CloseWarning;
        Scripts.Text = string.Join(Environment.NewLine, changes.Drafts);
        AutomationProperties.SetName(Scripts, Title);
        Discard.Content = DesktopText.Get("EditorDiscardAndClose");
        ReturnToEditor.Content = DesktopText.Get("EditorReturn");
    }

    private void DiscardAndClose(object sender, RoutedEventArgs args) => DialogResult = true;
}
