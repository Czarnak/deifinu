import type ts from "typescript";
import type { Surface } from "./contracts";

/** Synthetic PC Runtime fixture. Device builds and broader API coverage remain unverified. */
export interface AnalysisProfile {
  id: string;
  scriptTarget: keyof typeof ts.ScriptTarget;
  declarations: string;
  handlers: Record<"property" | "event", string>;
  modules: ReadonlyMap<string, Surface>;
}

export const unifiedPCV211: AnalysisProfile = {
  id: "Unified PC Runtime V21.1",
  scriptTarget: "ES2020",
  handlers: {
    property: "/** @returns {boolean} */\nexport function Visible(item, triggerDataSet) {\n",
    event: "export async function Tapped(item, x, y, modifiers, trigger) {\n",
  },
  modules: new Map([["MotorControl", "motor"], ["ProcessControl", "caller"]]),
  declarations: `
interface UnifiedTag<T> {
  /** Read the current tag value. */
  Read(mode?: number): T;
  /** Write a value, or use the tag's current Value when omitted. */
  Write(value?: T, mode?: number): void;
}
declare function Tags(name: BooleanPump): UnifiedTag<boolean>;
declare function Tags(name: "MotorSpeed"): UnifiedTag<number>;
declare function Tags(name: string): UnifiedTag<unknown>;
declare namespace HMIRuntime {
  function Trace(message: string): void;
}
`,
};
