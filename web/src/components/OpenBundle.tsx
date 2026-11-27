import { useRef, useState, type DragEvent } from "react";
import {
  entriesFromDataTransfer,
  entriesFromFileList,
  type BundleEntry,
} from "../bundle";
import { strings } from "../strings";

const text = strings.open;

/** Not in React's attribute types, but supported by every current browser: the input selects a folder. */
const FOLDER_INPUT = { webkitdirectory: "" };

interface OpenBundleProps {
  onOpen: (entries: BundleEntry[] | Promise<BundleEntry[]>) => void;
}

/** The "Open bundle" button and the drop zone around it. The button does everything dropping does. */
export function OpenBundle({ onOpen }: OpenBundleProps) {
  const input = useRef<HTMLInputElement>(null);
  const [isDragging, setDragging] = useState(false);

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
    onOpen(entriesFromDataTransfer(event.dataTransfer.items));
  };

  return (
    <section aria-labelledby="open-heading">
      <h2 id="open-heading">{text.heading}</h2>
      <div
        className={isDragging ? "drop-zone is-dragging" : "drop-zone"}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={drop}
      >
        <button type="button" onClick={() => input.current?.click()}>
          {text.button}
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
      </div>
    </section>
  );
}
