// Adapted from tia-portal-mcp (MIT, same author): reference-stubs/Siemens.Engineering.Base/Core.cs
// Compile-only V21 declarations. No Siemens implementation code.
// Surface verified by reflection against the installed V21 Siemens.Engineering.Base.dll:
// TiaPortal and TiaPortalProcess are sealed and IDisposable; TiaPortal.GetProcesses() returns
// IList<TiaPortalProcess>; TiaPortalProcess.Id is int, Mode is TiaPortalMode, ProjectPath is FileInfo.
#nullable disable // V21 net48 signatures have no nullable annotations.
namespace Siemens.Engineering
{
    public sealed class TiaPortal : global::System.IDisposable
    {
        private TiaPortal() { }
        public static global::System.Collections.Generic.IList<global::Siemens.Engineering.TiaPortalProcess> GetProcesses() => throw new global::System.NotSupportedException();
        public void Dispose() => throw new global::System.NotSupportedException();
    }
    public enum TiaPortalMode : int
    {
        WithoutUserInterface = 0,
        WithUserInterface = 1,
    }
    public sealed class TiaPortalProcess : global::System.IDisposable
    {
        private TiaPortalProcess() { }
        public int Id { get => throw new global::System.NotSupportedException(); }
        public global::Siemens.Engineering.TiaPortalMode Mode { get => throw new global::System.NotSupportedException(); }
        public global::System.IO.FileInfo ProjectPath { get => throw new global::System.NotSupportedException(); }
        public void Dispose() => throw new global::System.NotSupportedException();
    }
}
