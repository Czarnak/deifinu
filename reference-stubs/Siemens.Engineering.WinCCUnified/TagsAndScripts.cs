// Compile-only V21.1 declarations. No Siemens implementation code.
// Surface checked against the installed V21.1 API documentation (Siemens.Engineering.WinCCUnified.xml) and a
// scratch compile against the installed assembly whose errors name each member's type. The compositions are
// IEnumerable of their element; the Export methods return IEnumerable<FileInfo>.
#nullable disable // V21.1 net48 signatures have no nullable annotations.
namespace Siemens.Engineering.HmiUnified.HmiTags
{
    public abstract class HmiTagTable
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagComposition Tags
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public abstract class HmiTagComposition
    {
        public int Count
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::System.Collections.Generic.IEnumerable<global::System.IO.FileInfo> Export(
            global::System.IO.DirectoryInfo destinationLocation
        ) => throw new global::System.NotSupportedException();

        public global::System.Collections.Generic.IEnumerable<global::System.IO.FileInfo> Export(
            global::System.IO.DirectoryInfo destinationLocation,
            string name
        ) => throw new global::System.NotSupportedException();

        public bool Import(global::System.IO.DirectoryInfo sourceLocation) =>
            throw new global::System.NotSupportedException();
    }

    public abstract class HmiTagTableComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTable>
    {
        public int Count
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTable Create(string name) =>
            throw new global::System.NotSupportedException();

        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTable> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }

    public abstract class HmiTagTableGroup
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTableComposition TagTables
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTableGroupComposition Groups
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public abstract class HmiTagTableGroupComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTableGroup>
    {
        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HmiUnified.HmiTags.HmiTagTableGroup> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }
}

namespace Siemens.Engineering.HmiUnified.Scripts
{
    public abstract class HmiScriptModuleComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.HmiUnified.Scripts.HmiScriptModule>
    {
        public global::System.Collections.Generic.IEnumerable<global::System.IO.FileInfo> Export(
            global::System.IO.DirectoryInfo destinationLocation
        ) => throw new global::System.NotSupportedException();

        public bool Import(global::System.IO.DirectoryInfo sourceLocation) =>
            throw new global::System.NotSupportedException();

        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.HmiUnified.Scripts.HmiScriptModule> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }

    public abstract class HmiScriptModule
    {
        public string Name
        {
            get => throw new global::System.NotSupportedException();
        }

        public global::System.Collections.Generic.IEnumerable<global::System.IO.FileInfo> Export(
            global::System.IO.DirectoryInfo destinationLocation,
            string name
        ) => throw new global::System.NotSupportedException();
    }
}
