import { describe, expect, it } from "vitest";
import { AnalysisSession } from "../src/editorLab/session.ts";
import { samples } from "../src/editorLab/samples.ts";
import type { Request, Response } from "../src/editorLab/contracts.ts";

function fixture() {
  const sent: Request[] = [];
  let receive: (result: Response) => void = () => { throw new Error("No worker"); };
  const stopped: boolean[] = [];
  const session = new AnalysisSession(callback => {
    receive = callback;
    return { send: message => sent.push(structuredClone(message)), stop: () => { stopped.push(true); } };
  });
  const reply = (id: number) => receive({ id, answer: { problems: [], elapsed: 1 } });
  return { session, sent, stopped, reply };
}

describe("Editor comparison worker", () => {
  it("uses the current drafts and ignores a result after a dependency changes", async () => {
    const { session, sent, reply } = fixture();
    const documents = { ...samples };
    const pending = session.ask("diagnostics", "caller", documents, 10000, 0);
    documents.motor = "export function replaced() {}";
    session.invalidate();
    const next = session.ask("diagnostics", "caller", documents, 10000, 0);
    expect(sent[1]?.documents.motor).toBe(documents.motor);
    reply(sent[0]!.id);
    reply(sent[1]!.id);
    expect(await pending).toBeUndefined();
    expect((await next)?.problems).toEqual([]);
    session.close();
  });

  it("releases pending requests on restart without reusing replies", async () => {
    const { session, sent, stopped, reply } = fixture();
    const pending = session.ask("hover", "event", samples, 50000, 3);
    session.close();
    expect(stopped).toEqual([true]);
    expect(await pending).toBeUndefined();
    const next = session.ask("completion", "property", samples, 50000, 1);
    reply(sent[0]!.id);
    reply(sent[1]!.id);
    expect((await next)?.elapsed).toBe(1);
    session.close();
  });
});
