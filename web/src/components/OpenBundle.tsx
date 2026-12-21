import { useRef, useState, type DragEvent } from "react";
import {
  entriesFromDataTransfer,
  entriesFromFileList,
  type BundleEntry,
} from "../bundle";
import { entriesFromArchive } from "../bundle/fromArchive";
import { strings } from "../strings";
import { EditIcon, EyeIcon, LayersIcon, SlidersIcon } from "./Icons";

const text = strings.open;

/** Not in React's attribute types, but supported by every current browser: the input selects a folder. */
const FOLDER_INPUT = { webkitdirectory: "" };

interface OpenBundleProps {
  onOpen: (entries: BundleEntry[] | Promise<BundleEntry[]>) => void;
  onExample: () => void;
  onArchive?: ((file: File) => void) | undefined;
  welcome?: boolean;
}

/** Opens a bundle folder or a portable ZIP archive from the picker or drop zone. */
export function OpenBundle({ onOpen, onExample, onArchive, welcome = false }: OpenBundleProps) {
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
    <section
      className={welcome ? "open-bundle open-bundle--welcome" : "open-bundle open-bundle--compact"}
      aria-labelledby="open-heading"
    >
      {welcome ? (
        <div className="open-bundle__hero-header">
          <h2 id="open-heading">{text.welcomeHeading}</h2>
          <p>{text.welcome}</p>
        </div>
      ) : (
        <h2 id="open-heading">{text.heading}</h2>
      )}
      <div
        className={isDragging ? "drop-zone is-dragging" : "drop-zone"}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={drop}
      >
        {welcome && (
          <div className="drop-zone__icon" aria-hidden="true">
            <LayersIcon size={22} />
          </div>
        )}
        <div className="drop-zone__actions">
          <button type="button" onClick={() => input.current?.click()}>{text.button}</button>
          <button type="button" className="btn-secondary" onClick={() => archiveInput.current?.click()}>
            {text.archiveButton}
          </button>
          <button type="button" className="btn-secondary" onClick={onExample}>
            {text.exampleButton}
          </button>
        </div>
        <p className="drop-zone__hint">{text.dropHint}</p>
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
      {welcome && (
        <div className="open-bundle__features" aria-label="Capabilities">
          <div className="open-bundle__feature">
            <span className="open-bundle__feature-icon" aria-hidden="true">
              <EyeIcon size={16} />
            </span>
            <h3>Inspect screens</h3>
            <p>Render exported screens, faceplates, layers, and object properties offline without TIA Portal.</p>
          </div>
          <div className="open-bundle__feature">
            <span className="open-bundle__feature-icon" aria-hidden="true">
              <SlidersIcon size={16} />
            </span>
            <h3>Simulate tags &amp; scenarios</h3>
            <p>Edit live tag values, replay scenarios, inspect bindings, and verify dynamic responses.</p>
          </div>
          <div className="open-bundle__feature">
            <span className="open-bundle__feature-icon" aria-hidden="true">
              <EditIcon size={16} />
            </span>
            <h3>Design in Screen editor</h3>
            <p>Drag and drop components from a visual toolbox, bind tags, and export editable projects.</p>
          </div>
        </div>
      )}
    </section>
  );
}
