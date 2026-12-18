import { useEffect, useRef, useState } from "react";
import { strings } from "../strings";
import type { HostTransport } from "../transport";
import { readViewerLegalDocument } from "../transport/hostApi";

type DocumentKind = "license" | "notices";
const text = strings.legal;

export function ViewerLegalDocuments({ transport }: { transport: HostTransport }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState<DocumentKind | null>(null);
  const [body, setBody] = useState<string | null>();

  function openDocument(document: DocumentKind): void {
    setBody(undefined);
    setKind(document);
  }

  useEffect(() => {
    if (!kind || !dialog.current) return;

    if (!dialog.current.open) dialog.current.showModal();
    let active = true;
    void readViewerLegalDocument(transport, kind).then(
      (content) => { if (active) setBody(content); },
      () => { if (active) setBody(null); },
    );
    return () => { active = false; };
  }, [kind, transport]);

  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => openDocument("license")}>{text.license}</button>
      <button type="button" aria-haspopup="dialog" onClick={() => openDocument("notices")}>{text.notices}</button>
      <dialog className="viewer-legal-dialog" aria-labelledby="viewer-legal-title" ref={dialog} onClose={() => setKind(null)}>
        {kind && (
          <>
            <h2 id="viewer-legal-title">{text[kind]}</h2>
            <button type="button" onClick={() => dialog.current?.close()}>{text.close}</button>
            {typeof body === "string"
              ? <pre>{body}</pre>
              : <p role="status">{body === null ? text.unavailable : text.loading}</p>}
          </>
        )}
      </dialog>
    </>
  );
}
