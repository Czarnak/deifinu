namespace Deifinu.Core.HostMessages;

/// <summary>Methods of the host/UI bridge (WebView2 web messages).</summary>
public static class HostMethods
{
    public const string Info = "host.info";
    public const string Doctor = "host.doctor";
    public const string PickVciWorkspace = "host.vci.pickWorkspace";
    public const string PickCompiledGraphicsFolder = "host.vci.pickCompiledGraphicsFolder";
    public const string ClearCompiledGraphicsFolder = "host.vci.clearCompiledGraphicsFolder";
    public const string PlanVciSession = "host.vci.planSession";
    public const string BuildVciSession = "host.vci.buildSession";
    public const string ReadVciSessionFile = "host.vci.readSessionFile";
    public const string ExportVciSession = "host.vci.exportSession";
    public const string GetFaceplateRegistry = "host.faceplates.registry";
    public const string PickFaceplateRegistry = "host.faceplates.pickRegistry";
    public const string ImportFaceplateCapture = "host.faceplates.importCapture";
    public const string InspectCompiledFaceplateCapture = "host.faceplates.inspectCompiledCapture";
    public const string RegisterCompiledFaceplateCapture = "host.faceplates.registerCompiledCapture";
    public const string DiscardCompiledFaceplateCapture = "host.faceplates.discardCompiledCapture";
    public const string RememberFaceplateRegistry = "host.faceplates.rememberRegistry";
    public const string ClearFaceplateRegistry = "host.faceplates.clearRegistry";
    public const string ChooseFaceplateContent = "host.faceplates.chooseContent";
    public const string ReadFaceplatePackage = "host.faceplates.readPackage";
    public const string TiaListPortals = "host.tia.listPortals";
    public const string TiaAttach = "host.tia.attach";
    public const string TiaListScreens = "host.tia.listScreens";
    public const string TiaRead = "host.tia.read";
    public const string TiaCancelRead = "host.tia.cancelRead";
    public const string TiaCompile = "host.tia.compile";
    public const string TiaStatus = "host.tia.status";
    public const string TiaDisconnect = "host.tia.disconnect";
    public const string TiaAttachmentChanged = "host.tia.attachmentChanged";
}
