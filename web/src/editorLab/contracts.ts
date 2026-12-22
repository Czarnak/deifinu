export type Surface = "property" | "event" | "motor" | "caller";
export type Documents = Record<Surface, string>;
export type Query = "diagnostics" | "completion" | "hover";
export interface Problem { from: number; to: number; message: string; code: number }
export interface Suggestion { label: string; kind: "tag" | "method" | "symbol"; from: number; to: number; insert: string; detail: string }
export interface Hover { from: number; to: number; text: string }
export interface Answer {
  problems?: Problem[];
  suggestions?: Suggestion[];
  hover?: Hover;
  elapsed: number;
  fanOut?: { checked: number; broken: number };
}
export interface Request { id: number; kind: Query; surface: Surface; documents: Documents; offset: number; tagCount: number }
export type Response = { id: number; answer: Answer } | { id: number; error: string };

export interface EditorHooks {
  change(text: string): void;
  complete(offset: number): Promise<Suggestion[]>;
  hover(offset: number): Promise<Hover | undefined>;
}
export interface Editor {
  focus(): void;
  /** Replace the current text and move the caret to the supplied UTF-16 offset. */
  setText(text: string, offset: number): void;
  setProblems(problems: Problem[]): void;
  layout(): void;
  suggest(): void;
  destroy(): void;
}
export type Mount = (container: HTMLElement, initial: string, hooks: EditorHooks) => Editor;
