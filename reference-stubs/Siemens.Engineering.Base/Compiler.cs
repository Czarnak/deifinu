// Compile-only V21.1 declarations. No Siemens implementation code.
// Checked by reflection against the installed V21.1 Siemens.Engineering.Base.dll: ICompilable is an
// IEngineeringService with CompilerResult Compile(); CompilerResult and CompilerResultMessage carry State,
// ErrorCount, WarningCount and Messages; a message also has Path, Description and DateTime.
#nullable disable // V21.1 net48 signatures have no nullable annotations.
namespace Siemens.Engineering.Compiler
{
    public interface ICompilable : global::Siemens.Engineering.IEngineeringService
    {
        global::Siemens.Engineering.Compiler.CompilerResult Compile();
    }

    public enum CompilerResultState : int
    {
        Success = 0,
        Information = 1,
        Warning = 2,
        Error = 3,
    }

    public sealed class CompilerResult
    {
        private CompilerResult() { }

        public global::Siemens.Engineering.Compiler.CompilerResultState State
        {
            get => throw new global::System.NotSupportedException();
        }
        public int ErrorCount
        {
            get => throw new global::System.NotSupportedException();
        }
        public int WarningCount
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.Compiler.CompilerResultMessageComposition Messages
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public sealed class CompilerResultMessage
    {
        private CompilerResultMessage() { }

        public global::Siemens.Engineering.Compiler.CompilerResultState State
        {
            get => throw new global::System.NotSupportedException();
        }
        public string Path
        {
            get => throw new global::System.NotSupportedException();
        }
        public string Description
        {
            get => throw new global::System.NotSupportedException();
        }
        public global::Siemens.Engineering.Compiler.CompilerResultMessageComposition Messages
        {
            get => throw new global::System.NotSupportedException();
        }
    }

    public sealed class CompilerResultMessageComposition
        : global::System.Collections.Generic.IEnumerable<global::Siemens.Engineering.Compiler.CompilerResultMessage>
    {
        private CompilerResultMessageComposition() { }

        public global::System.Collections.Generic.IEnumerator<global::Siemens.Engineering.Compiler.CompilerResultMessage> GetEnumerator() =>
            throw new global::System.NotSupportedException();

        global::System.Collections.IEnumerator global::System.Collections.IEnumerable.GetEnumerator() =>
            throw new global::System.NotSupportedException();
    }
}
