// Adapted from tia-portal-mcp (MIT, same author): reference-stubs/Siemens.Engineering.Base/Core.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
// Compile-only V21.1 declarations. No Siemens implementation code.
// Surface checked against the installed V21.1 API documentation (Siemens.Engineering.Base.xml), tia-portal-mcp's
// reflection-checked V21 stubs, and a worker build against the installed V21.1 Siemens.Engineering.Base.dll:
// TiaPortal and TiaPortalProcess are IDisposable; TiaPortal.GetProcesses() returns IList<TiaPortalProcess>;
// TiaPortalProcess.Id is int, Mode is TiaPortalMode, ProjectPath is FileInfo, Attach() returns TiaPortal,
// InstalledSoftware is IList<TiaPortalProduct> (Name and Version are string; checked by compiling against V21.1);
// TiaPortal.Projects is ProjectComposition; ProjectBase.Path is FileInfo, IsModified is bool.
#nullable disable // V21.1 net48 signatures have no nullable annotations.
namespace Siemens.Engineering
{
    public sealed class TiaPortal : global::System.IDisposable
    {
        private TiaPortal() { }

        public static global::System.Collections.Generic.IList<global::Siemens.Engineering.TiaPortalProcess> GetProcesses() =>
            throw new global::System.NotSupportedException();

        public global::Siemens.Engineering.ProjectComposition Projects
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::Siemens.Engineering.ExclusiveAccess ExclusiveAccess(string text) =>
            throw new global::System.NotSupportedException();

        public void Dispose() => throw new global::System.NotSupportedException();
    }

    public sealed class ExclusiveAccess : global::System.IDisposable
    {
        private ExclusiveAccess() { }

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

        public int Id
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.TiaPortalMode Mode
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::System.IO.FileInfo ProjectPath
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::System.Collections.Generic.IList<global::Siemens.Engineering.TiaPortalProduct> InstalledSoftware
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::Siemens.Engineering.TiaPortal Attach() =>
            throw new global::System.NotSupportedException();

        public void Dispose() => throw new global::System.NotSupportedException();
    }

    public sealed class TiaPortalProduct
    {
        private TiaPortalProduct() { }

        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public string Version
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    // Only the generic constraint of GetService<T> uses this interface; its members are not declared.
    public interface IEngineeringService { }

    public abstract class ProjectBase
    {
        public global::Siemens.Engineering.HW.DeviceComposition Devices
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HW.DeviceUserGroupComposition DeviceGroups
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HW.DeviceSystemGroup UngroupedDevicesGroup
        {
            get => throw new global::System.NotSupportedException();
        }
        public bool IsModified
        {
            get => throw new global::System.NotSupportedException();
        }
        public bool IsPrimary
        {
            get => throw new global::System.NotSupportedException();
        }
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::System.IO.FileInfo Path
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    // Project.Save() is declared on Project (V21.1 Siemens.Engineering.Base.xml; checked by compiling against V21.1).
    // It throws EngineeringProjectVersionException, an EngineeringException, when saving needs a new version.
    public abstract class Project : global::Siemens.Engineering.ProjectBase
    {
        public void Save() => throw new global::System.NotSupportedException();
    }

    public abstract class ProjectComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.Project>
    {
        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.Project> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }

    // Only the members the defaults probe reads; checked by reflection against the installed V21.1 assembly.
    public interface IEngineeringObject
    {
        object GetAttribute(string name);

        global::System.Collections.Generic.IList<global::Siemens.Engineering.EngineeringAttributeInfo> GetAttributeInfos();
    }

    public sealed class EngineeringAttributeInfo
    {
        private EngineeringAttributeInfo() { }

        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.EngineeringAttributeAccessMode AccessMode
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public enum EngineeringAttributeAccessMode : int
    {
        None = 0,
        Read = 1,
        Write = 2,
        ReadWrite = 3,
    }

    public abstract class EngineeringException : global::System.Exception { }

    public abstract class EngineeringSecurityException
        : global::Siemens.Engineering.EngineeringException { }

    public abstract class EngineeringObjectDisposedException
        : global::Siemens.Engineering.EngineeringException { }

    public abstract class NonRecoverableException : global::System.Exception { }
}
