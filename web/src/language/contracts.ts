// Editor-neutral contracts. Locations use UTF-16 offsets in the visible LF draft.
export interface Resource {
  name: string;
  description?: string;
  owner?: string;
  connection?: string;
  type?: string;
  jsType?: string;
  min?: number;
  max?: number;
  lower?: number;
  upper?: number;
  length?: number;
  precision?: number;
  members?: readonly Resource[];
}

export interface ModuleFact {
  name: string;
  path: string;
  source?: string;
  draftId?: string;
  readOnly?: boolean;
}

export interface ProjectFacts {
  device: string;
  family?: string;
  engineeringVersion?: string;
  runtimeBuild?: string;
  tags: readonly Resource[];
  screens: readonly Resource[];
  modules: readonly ModuleFact[];
  /** Includes retained files that could not be decoded as modules. */
  modulePaths?: readonly string[];
  partial: readonly string[];
}

export interface BindingContext {
  automatic?: boolean;
  screen?: string;
  item?: string;
  itemType?: string;
  triggers?: readonly string[];
  returnType?: string;
}

export interface Change { from: number; to: number; insert: string }
export interface Edit {
  changes: readonly Change[];
  addImport?: { module: string; alias: string };
  snippet?: string;
}

export type Severity = "error" | "warning" | "information" | "hint";
export type Origin = "JavaScript" | "Unified API" | "Project" | "Property" | "Compatibility" | "Simulation" | "Code quality";
export interface Problem {
  id: string;
  severity: Severity;
  origin: Origin;
  from: number;
  to: number;
  message: string;
  target?: "body" | "imports" | "module" | "header";
  fixes?: readonly Fix[];
}
export interface Fix extends Edit { label: string }
export interface Suggestion extends Edit {
  label: string;
  detail?: string;
  info?: string;
  type?: string;
}
export interface Destination {
  name: string;
  path?: string;
  draftId?: string;
  from: number;
  to: number;
  detail?: string;
  preview?: string;
  readOnly?: boolean;
  resource?: "tag" | "screen" | "item";
}
export type Query = "complete" | "hover" | "signature" | "definition" | "symbols";
export interface Answer {
  suggestions?: readonly Suggestion[];
  text?: string;
  from?: number;
  to?: number;
  activeParameter?: number;
  destinations?: readonly Destination[];
}
export type Command = "definition" | "peek" | "back" | "forward" | "symbols" | "modules" | "fixes" | "line";

export interface ScriptAssistance {
  version: string;
  isCurrent: (version: string) => boolean;
  problems: readonly Problem[];
  imports: readonly { module: string; alias: string }[];
  query: (kind: Query, offset: number, explicit?: boolean) => Promise<Answer | undefined>;
  command: (command: Command, offset: number) => void;
  change: (text: string, imports: readonly { module: string; alias: string }[]) => void;
  connect: (editor: AssistanceEditor | null) => void;
}

export interface AssistanceEditor {
  cursor: () => number;
  select: (from: number, to: number) => void;
  edit?: (edit: Edit, version: string) => void;
  complete?: () => void;
}
