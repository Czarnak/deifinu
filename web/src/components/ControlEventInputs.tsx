import { useState } from "react";
import { getItemDescription } from "../editor/catalogue";
import "./controlEventInputs.css";

// These stimuli come from the simulated control, never from executing an actual
// media command, alarm acknowledgement, diagnostic tool or TIA operation.
const externalEvents = new Set([
  "Initialized", "CommandFired", "Paused", "Playing", "Stopped",
  "AlarmViewButtonTapped", "PlcCodeViewerButtonTapped", "TIAPortalButtonTapped",
]);

interface ControlEventInputsProps {
  objectType: string;
  itemName: string;
  canSimulate: (event: string) => boolean;
  simulate: (event: string, args: readonly (number | boolean)[]) => boolean;
}

export function ControlEventInputs({ objectType, itemName, canSimulate, simulate }: ControlEventInputsProps) {
  const [choice, setChoice] = useState("");
  const [command, setCommand] = useState("");
  const [custom, setCustom] = useState(false);
  const [status, setStatus] = useState("");
  const events = getItemDescription(objectType)?.events?.map(({ name }) => name)
    .filter((name) => externalEvents.has(name) && canSimulate(name)) ?? [];
  const selected = events.includes(choice) ? choice : events[0];
  if (!selected) return null;
  const commandId = Number(command);
  const commandValid = /^[+-]?\d+$/u.test(command) && commandId >= -2147483648 && commandId <= 2147483647;
  const isCommand = selected === "CommandFired";
  return (
    <div className="screen-inspector__property-choices control-event-inputs"
      role="group" aria-label={`Simulate control event for ${itemName}`}>
      <strong>Simulator input · {itemName}</strong>
      <label>Control event
        <select value={selected} onChange={(event) => {
          setChoice(event.currentTarget.value);
          setStatus("");
        }}>
          {events.map((event) => <option key={event}>{event}</option>)}
        </select>
      </label>
      {isCommand && <>
        <label>Command ID (DInt)
          <input type="number" step={1} min={-2147483648} max={2147483647} value={command}
            aria-invalid={command !== "" && !commandValid}
            onChange={(event) => { setCommand(event.currentTarget.value); setStatus(""); }} />
        </label>
        <label><input type="checkbox" checked={custom}
          onChange={(event) => { setCustom(event.currentTarget.checked); setStatus(""); }} /> Custom command</label>
      </>}
      <button type="button" disabled={isCommand && !commandValid} onClick={() => {
        const sent = simulate(selected, isCommand ? [commandId, custom] : []);
        setStatus(sent ? `${selected} queued.` : "Event not sent. Check the active object and try again when Run is ready.");
      }}>Simulate event</button>
      <span role="status">{status}</span>
    </div>
  );
}
