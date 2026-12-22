import type { Answer, BindingContext, ModuleFact, Problem, ProjectFacts, Query } from "./contracts";
import type { SyntaxInput } from "./syntax";

export interface Revision {
  project: number;
  revision: number;
  device: string;
  document: string;
  draft: number;
  dependencies: number;
}
export interface Stamp extends Revision { generation: number; request: number }
export interface Payload {
  input: SyntaxInput;
  kind: "syntax" | "analysis" | Query;
  binding?: BindingContext;
  facts?: ProjectFacts;
  overlays?: readonly ModuleFact[];
  explicit?: boolean;
  offset?: number;
}
export type Task = Revision & Payload;
export type Request = Payload & { stamp: Stamp };
export interface Result extends Answer {
  profile?: string;
  imports?: readonly string[];
  signature?: string;
  problems?: readonly Problem[];
  partial?: readonly string[];
}
export interface Reply { stamp: Stamp; result?: Result; error?: string }

export function sameRevision(a: Revision, b: Revision) {
  return a.project === b.project && a.revision === b.revision && a.device === b.device &&
    a.document === b.document && a.draft === b.draft && a.dependencies === b.dependencies;
}
