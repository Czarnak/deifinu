import type { Origin, Problem, Severity } from "./contracts";

export type Profile = "essential" | "recommended" | "strict";

export interface Rule {
  id: string;
  severity: Exclude<Severity, "error">;
  origin: Origin;
  profile: Profile;
  description: string;
  applies: string;
  incorrect: string;
  corrected: string;
}

function rule<Id extends string>(id: Id, severity: Rule["severity"], origin: Origin, profile: Profile,
  description: string, applies: string, incorrect: string, corrected: string): Rule & { id: Id } {
  return { id, severity, origin, profile, description, applies, incorrect, corrected };
}

/** Shared by the worker, the settings panel and the generated offline reference. */
export const rules = [
  rule("js.name", "warning", "JavaScript", "essential",
    "Check the spelling and scope of an unresolved name.", "Identifiers with no matching declaration in the current scope.",
    "const count = 2; countt++;", "let count = 2; count++;"),
  rule("js.member", "warning", "JavaScript", "essential",
    "Check the member against the known type of the receiver.", "Properties of typed JavaScript values.",
    "const speed = 5; speed.toFixd();", "const speed = 5; speed.toFixed();"),
  rule("js.call", "warning", "JavaScript", "essential",
    "Check that the value is callable and matches its signature.", "Known calls and parameters required by declarations or JSDoc.",
    "const speed = 5; speed();", "const speed = 5; speed.toFixed();"),
  rule("js.type", "warning", "JavaScript", "essential",
    "The value disagrees with a type declaration.", "Assignments with an established type.",
    "/** @type {number} */ const n = false;", "/** @type {number} */ const n = 1;"),
  rule("js.duplicate", "warning", "JavaScript", "essential",
    "A later key replaces a previous value.", "Object literals with duplicate property names.",
    "const pair = {x: 1, x: 2};", "const pair = {x: 1, y: 2};"),
  rule("js.initialization", "warning", "JavaScript", "essential",
    "Move the declaration or initialization before the first use.", "Block-scoped variables accessed before initialization.",
    "let copy = count; let count = 1;", "let count = 1; let copy = count;"),
  rule("quality.assignment", "warning", "Code quality", "essential",
    "Assignment changes the value used by a condition.", "A direct assignment used as a condition without explicit grouping.",
    "let ok = false; if (ok = true) {}", "let ok = false; if (ok === true) {}"),
  rule("quality.empty", "warning", "Code quality", "recommended",
    "Check whether a stray semicolon detached a statement.", "Empty control statement bodies.",
    "if (item.Visible); item.Visible = false;", "if (item.Visible) item.Visible = false;"),
  rule("quality.method", "warning", "Code quality", "essential",
    "A method reference does not invoke the method.", "Known functions used as conditions, discarded, or returned as values from properties.",
    'if (Tags("Run").Read) {}', 'if (Tags("Run").Read()) {}'),
  rule("quality.unused", "hint", "Code quality", "recommended",
    "Check whether this declaration is still needed.", "User-declared locals, parameters and imports with no reads.",
    "const unused = 1;", "const value = 1; value.toFixed();"),
  rule("quality.unreachable", "hint", "Code quality", "recommended",
    "Execution cannot reach this statement.", "Statements after an unconditional exit.",
    "return; item.Visible = false;", "item.Visible = false; return;"),
  rule("quality.shadow", "hint", "Code quality", "strict",
    "A local declaration hides another binding with the same name.", "Nested lexical scopes containing user declarations.",
    "let n = 1; { let n = 2; }", "let n = 1; { let other = 2; }"),
  rule("quality.promise", "hint", "Code quality", "strict",
    "Check that the result or rejection can safely be ignored.", "A Promise discarded as a statement without explicit intent.",
    "Promise.resolve(1);", "void Promise.resolve(1);"),
  rule("api.member", "warning", "Unified API", "recommended",
    "Check the spelling against the documented Unified members.", "An unknown member very close to a known name.",
    'Tags("Run").Reed();', 'Tags("Run").Read();'),
  rule("api.unknown", "information", "Unified API", "recommended",
    "The local declarations cannot establish whether the member exists.", "Members outside the available API declaration set.",
    'Tags("Run").CustomOperation();', 'Tags("Run").Read();'),
  rule("api.call", "warning", "Unified API", "recommended",
    "Check the arguments against the documented signature or tag type.", "Calls with a known Unified signature and typed tag writes.",
    'Tags("Run").Write("yes");', 'Tags("Run").Write(true);'),
  rule("api.readonly", "warning", "Unified API", "recommended",
    "This member has no writable value in the declaration.", "Assignments to documented read-only properties.",
    'item.Name = "Pump";', "const name = item.Name;"),
  rule("api.context", "information", "Unified API", "recommended",
    "A global module can have callers without a screen context.", "Screen-specific operations in shared global modules.",
    "export function name() { return Screen.Name; }", "export function name(screen) { return screen.Name; }"),
  rule("compatibility.host", "information", "Compatibility", "recommended",
    "Check availability on the target Runtime before relying on host-specific APIs.", "Unresolved browser and Node host globals.",
    'fetch("input");', 'const fetch = key => key; fetch("input");'),
  rule("project.reference", "warning", "Project", "recommended",
    "Check the spelling and owning device of this reference.", "Literal resource names with no match in the indexed capture.",
    'Tags("Rnu").Read();', 'Tags("Run").Read();'),
  rule("project.uncertain", "information", "Project", "recommended",
    "An incomplete capture or ambiguous resource limits checking.", "Literal references without a unique reliable target.",
    'Tags("Duplicate").Read();', 'Tags("Run").Read();'),
  rule("project.dynamic", "hint", "Project", "strict",
    "The name cannot be resolved statically.", "Computed project resource names.",
    'const name = "Run"; Tags(name).Read();', 'Tags("Run").Read();'),
  rule("project.import", "warning", "Project", "recommended",
    "Resolve the imported module before relying on its exports.", "Missing, unavailable, ambiguous or invalid module sources.",
    'import * as motor from "Mtor";', 'import * as motor from "Motor";'),
  rule("project.draft", "information", "Project", "recommended",
    "A dependency contains unapplied edits. Check its applied version before running.", "Direct and indirect dependencies with a draft.",
    'import * as motor from "Motor"; // draft only', 'import * as motor from "Motor"; // applied'),
  rule("project.export", "warning", "Project", "recommended",
    "Check that the imported module exports this name.", "Resolved global module imports.",
    'import * as m from "Motor"; m.stop();', 'import * as m from "Motor"; m.start();'),
  rule("project.range", "warning", "Project", "recommended",
    "The literal is outside the captured limits.", "Known numeric limits and declared array bounds.",
    'Tags("Speed").Write(300);', 'Tags("Speed").Write(20);'),
  rule("project.precision", "information", "Project", "recommended",
    "JavaScript numbers cannot represent every integer of this size exactly.", "Unsafe integer literals written to wide integer tags.",
    'Tags("Counter").Write(9007199254740993);', 'Tags("Counter").Write(1000);'),
  rule("property.return", "warning", "Property", "recommended",
    "Return a value on every normal completion path.", "Synchronous property scripts with a missing or bare return.",
    "if (item.Visible) return true;", "return item.Visible;"),
  rule("property.type", "warning", "Property", "recommended",
    "Check the returned value against the bound property.", "Property values with known incompatible or inconsistent types.",
    'return "no";', "return false;"),
  rule("property.async", "warning", "Property", "recommended",
    "A synchronous property requires an immediate result.", "Promises returned from synchronous properties.",
    "return Promise.resolve(true);", "return true;"),
  rule("tags.feedback", "information", "Unified API", "recommended",
    "A write to a trigger tag read by this handler could cause another update.", "Confirmed reads and writes to one resolved trigger in this body.",
    'const h = Tags("Run"); h.Write(false); return h.Read();', 'return Tags("Run").Read();'),
  rule("tags.repeated", "hint", "Unified API", "strict",
    "Confirm that another sample is needed.", "Repeated reads of the same captured tag in a handler.",
    'Tags("Run").Read(); Tags("Run").Read();', 'const running = Tags("Run").Read();'),
  rule("tags.timing", "information", "Unified API", "recommended",
    "An immediate read may observe the previous value while a non-waiting write completes.",
    "Adjacent writes and direct reads of the same resolved tag under the Unified PC V21.1 profile.",
    'const t = Tags("Run"); t.Write(true); t.Read();', 'const t = Tags("Run"); t.Write(true, 1); t.Read();'),
  rule("simulation.gap", "information", "Simulation", "recommended",
    "The offline simulator cannot exercise this documented operation. Runtime support is a separate question.",
    "Recognized operations explicitly classified as unsupported by the simulator.",
    'HMIRuntime.FileSystem.ReadFile("file", "utf8");', 'HMIRuntime.Trace("Offline sample");'),
] as const;

export type RuleId = typeof rules[number]["id"];
const levels: Record<Profile, number> = { essential: 0, recommended: 1, strict: 2 };

export function enabledRules(profile: Profile, overrides: Readonly<Record<string, boolean>> = {}): ReadonlySet<string> {
  return new Set(rules.filter(r => overrides[r.id] ?? levels[r.profile] <= levels[profile]).map(r => r.id));
}

export function filterProblems(problems: readonly Problem[], profile: Profile, overrides?: Readonly<Record<string, boolean>>): Problem[] {
  const enabled = enabledRules(profile, overrides);
  return problems.filter(p => p.severity === "error" || enabled.has(p.id) || !rules.some(r => r.id === p.id));
}
