// Compile-only V21.1 declarations. No Siemens implementation code.
// Surface checked against the installed V21.1 API documentation (Siemens.Engineering.WinCCUnified.xml),
// tia-portal-mcp's reflection-checked V21 stubs, and a worker build against the installed V21.1
// Siemens.Engineering.WinCCUnified.dll: HmiSoftware derives from Siemens.Engineering.HW.Software; Screens is
// HmiScreenComposition and ScreenGroups is HmiScreenGroupComposition; HmiScreen takes Name from HmiScreenBase.
// TagTables, TagTableGroups, Scripts and HmiScreen.Export were type-checked by a scratch compile against the
// installed assembly; HmiScreen.Export returns IEnumerable<FileInfo>. For the defaults probe (reflection-checked):
// HmiScreenComposition.Create(string), HmiScreen.ScreenItems (HmiScreenItemBaseComposition, whose generic
// Create<T>(string) the worker calls by reflection) and Delete, declared on HmiScreenBase.
#nullable disable // V21.1 net48 signatures have no nullable annotations.
namespace Siemens.Engineering.HmiUnified
{
    public abstract class HmiSoftware : global::Siemens.Engineering.HW.Software
    {
        // V21.1 declares this on HmiSoftware. The declaring type is part of the worker's member reference.
        public T GetService<T>()
            where T : class, global::Siemens.Engineering.IEngineeringService =>
            throw new global::System.NotSupportedException();

        public global::Siemens.Engineering.HmiUnified.UI.Screens.HmiScreenComposition Screens
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.UI.ScreenGroup.HmiScreenGroupComposition ScreenGroups
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTableComposition TagTables
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTableGroupComposition TagTableGroups
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.Scripts.HmiScriptModuleComposition Scripts
        {
            get => throw new global::System.NotSupportedException();
        }
    }
}

namespace Siemens.Engineering.HmiUnified.UI.Base
{
    public abstract class HmiScreenBase
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }

        public void Delete() => throw new global::System.NotSupportedException();
    }

    // Create<T>(string) is called by reflection, so the item types need no declarations.
    public abstract class HmiScreenItemBaseComposition { }
}

namespace Siemens.Engineering.HmiUnified.UI.Screens
{
    public abstract class HmiScreen : global::Siemens.Engineering.HmiUnified.UI.Base.HmiScreenBase
    {
        public global::Siemens.Engineering.HmiUnified.UI.Base.HmiScreenItemBaseComposition ScreenItems
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::System.Collections.Generic.IEnumerable<global::System.IO.FileInfo> Export(
            global::System.IO.DirectoryInfo destinationLocation,
            string fileName
        ) => throw new global::System.NotSupportedException();
    }

    public abstract class HmiScreenComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HmiUnified.UI.Screens.HmiScreen>
    {
        public int Count
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::Siemens.Engineering.HmiUnified.UI.Screens.HmiScreen Create(string name) =>
            throw new global::System.NotSupportedException();

        public bool Import(global::System.IO.DirectoryInfo sourceLocation, string fileName) =>
            throw new global::System.NotSupportedException();

        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HmiUnified.UI.Screens.HmiScreen> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }
}

namespace Siemens.Engineering.HmiUnified.UI.ScreenGroup
{
    public abstract class HmiScreenGroup
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.UI.ScreenGroup.HmiScreenGroupComposition Groups
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.UI.Screens.HmiScreenComposition Screens
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public abstract class HmiScreenGroupComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HmiUnified.UI.ScreenGroup.HmiScreenGroup>
    {
        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HmiUnified.UI.ScreenGroup.HmiScreenGroup> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }
}
