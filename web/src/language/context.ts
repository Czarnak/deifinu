import type ts from "typescript";
import type { BindingContext, ModuleFact, ProjectFacts } from "./contracts";
import type { ProspectiveDocument, SyntaxInput } from "./syntax";

export interface Dependency {
  name: string;
  state: "resolved" | "missing" | "ambiguous" | "broken" | "unavailable";
  module?: ModuleFact;
  fileName?: string;
}

export interface AnalysisContext {
  service: ts.LanguageService;
  program: ts.Program;
  checker: ts.TypeChecker;
  file: ts.SourceFile;
  fileName: string;
  input: SyntaxInput;
  document: ProspectiveDocument;
  facts: ProjectFacts;
  binding: BindingContext;
  // Direct and transitive dependencies by import specifier on the current device.
  dependencies: ReadonlyMap<string, Dependency>;
  // Includes all indexed global modules available on this device.
  modules: ReadonlyMap<string, ModuleFact>;
}
