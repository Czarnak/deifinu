import { useRef, useState, type DragEvent } from "react";
import {
  entriesFromDataTransfer,
  entriesFromFileList,
  type BundleEntry,
} from "../bundle";
import { entriesFromArchive } from "../bundle/fromArchive";
import { loadExampleEntries } from "../examples/loadExample";
import { strings } from "../strings";

const text = strings.open;

/** Not in React's attribute types, but supported by every current browser: the input selects a folder. */
const FOLDER_INPUT = { webkitdirectory: "" };

interface OpenBundleProps {
  onOpen: (entries: BundleEntry[] | Promise<BundleEntry[]>) => void;
  onArchive?: ((file: File) => void) | undefined;
  welcome?: boolean;
}

/** Opens a bundle folder or a portable ZIP archive from the picker or drop zone. */
export function OpenBundle({ onOpen, onArchive, welcome = false }: OpenBundleProps) {
  const input = useRef<HTMLInputElement>(null);
  const archiveInput = useRef<HTMLInputElement>(null);
  const [isDragging, setDragging] = useState(false);

  function openArchive(file: File) {
    if (onArchive) onArchive(file);
    else onOpen(entriesFromArchive(file));
  }

  const dragOver = (event: DragEvent): void => {
    event.preventDefault();
    setDragging(true);
  };
  const dragLeave = (event: DragEvent): void => {
    // Moving onto a child element also fires dragleave.
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };
  const drop = (event: DragEvent): void => {
    event.preventDefault();
    setDragging(false);
    const { files, items } = event.dataTransfer;
    const file = files.length === 1 ? files[0] : undefined;
    if (
      file
      && /\.(deifinu|zip)$/i.test(file.name)
      && items[0]?.webkitGetAsEntry()?.isDirectory !== true
    ) {
      openArchive(file);
    } else {
      onOpen(entriesFromDataTransfer(items));
    }
  };

  return (
    <section aria-labelledby="open-heading">
      <h2 id="open-heading">{welcome ? text.welcomeHeading : text.heading}</h2>
      {welcome && <p>{text.welcome}</p>}
      <div
        className={isDragging ? "drop-zone is-dragging" : "drop-zone"}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={drop}
      >
        <button type="button" onClick={() => input.current?.click()}>
          {text.button}
        </button>
        <button type="button" onClick={() => archiveInput.current?.click()}>
          {text.archiveButton}
        </button>
        <button type="button" onClick={() => onOpen(loadExampleEntries())}>
          {text.exampleButton}
        </button>
        <p>{text.dropHint}</p>
        <input
          ref={input}
          type="file"
          hidden
          aria-label={text.inputLabel}
          {...FOLDER_INPUT}
          onChange={(event) => {
            const files = event.target.files;
            if (files) onOpen(entriesFromFileList(files));
            // Lets the same folder be chosen again, for example after fixing a file in it.
            event.target.value = "";
          }}
        />
        <input
          ref={archiveInput}
          type="file"
          hidden
          aria-label={text.archiveInputLabel}
          accept=".deifinu,.zip,application/zip"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            if (file) openArchive(file);
            event.currentTarget.value = "";
          }}
        />
      </div>
    </section>
  );
}
