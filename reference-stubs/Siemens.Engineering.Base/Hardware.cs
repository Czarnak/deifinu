// Compile-only V21.1 declarations. No Siemens implementation code.
// Surface checked against the installed V21.1 API documentation (Siemens.Engineering.Base.xml), tia-portal-mcp's
// reflection-checked V21 stubs, and a worker build against the installed V21.1 Siemens.Engineering.Base.dll:
// Device and DeviceItem derive from HardwareObject (Name, TypeIdentifier, DeviceItems, GetService<T>);
// DeviceUserGroup and DeviceSystemGroup derive from DeviceGroup (Name, Devices); SoftwareContainer.Software is Software.
#nullable disable // V21.1 net48 signatures have no nullable annotations.
namespace Siemens.Engineering.HW
{
    public abstract class HardwareObject
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public string TypeIdentifier
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HW.DeviceItemComposition DeviceItems
        {
            get => throw new global::System.NotSupportedException();
        }

        public T GetService<T>()
            where T : global::Siemens.Engineering.IEngineeringService =>
            throw new global::System.NotSupportedException();
    }

    public abstract class Device : global::Siemens.Engineering.HW.HardwareObject { }

    public abstract class DeviceItem : global::Siemens.Engineering.HW.HardwareObject { }

    public abstract class DeviceComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HW.Device>
    {
        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HW.Device> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }

    public abstract class DeviceItemComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HW.DeviceItem>
    {
        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HW.DeviceItem> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }

    public abstract class DeviceGroup
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HW.DeviceComposition Devices
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public abstract class DeviceUserGroup : global::Siemens.Engineering.HW.DeviceGroup
    {
        public global::Siemens.Engineering.HW.DeviceUserGroupComposition Groups
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public abstract class DeviceSystemGroup : global::Siemens.Engineering.HW.DeviceGroup { }

    public abstract class DeviceUserGroupComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HW.DeviceUserGroup>
    {
        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HW.DeviceUserGroup> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }

    public abstract class Software
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }

        // Software is an IEngineeringServiceProvider in V21.1; the compile spike asks it for ICompilable.
        public T GetService<T>()
            where T : global::Siemens.Engineering.IEngineeringService =>
            throw new global::System.NotSupportedException();
    }
}

namespace Siemens.Engineering.HW.Features
{
    public abstract class SoftwareContainer : global::Siemens.Engineering.IEngineeringService
    {
        public global::Siemens.Engineering.HW.Software Software
        {
            get => throw new global::System.NotSupportedException();
        }
    }
}
