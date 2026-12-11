import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { SimulatedUser } from "../render/bindings/tagStore";
import { strings } from "../strings";

const text = strings.inspector.simulatedUser;

export function SimulatedUserPicker({ user, roleChoices, disabled, onApply, onDismiss }: {
  user: SimulatedUser | undefined;
  roleChoices: readonly string[];
  disabled: boolean;
  onApply: (user: SimulatedUser | undefined) => void;
  onDismiss: () => void;
}) {
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(user?.name ?? "");
  const [roles, setRoles] = useState<readonly string[]>(user?.roles ?? []);
  const [newRole, setNewRole] = useState("");
  const customRole = newRole.trim();
  const choices = [...new Set([...roleChoices, ...roles])];
  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
  }, []);

  function dismiss() {
    dialog.current?.close();
    onDismiss();
  }

  function selectUser(selected: SimulatedUser | undefined) {
    onApply(selected);
    dismiss();
  }

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const userName = name.trim();
    if (disabled || !userName) return;
    const selectedRoles = customRole && !roles.includes(customRole) ? [...roles, customRole] : roles;
    selectUser({ name: userName, roles: selectedRoles });
  }

  return (
    <dialog ref={dialog} className="simulator-user__dialog" aria-labelledby={heading}
      onCancel={(event) => { event.preventDefault(); dismiss(); }}>
      <h2 id={heading}>{text.heading}</h2>
      <form onSubmit={apply}>
        <label>
          {text.userName}
          <input value={name} disabled={disabled} onChange={(event) => setName(event.currentTarget.value)} />
        </label>
        <fieldset disabled={disabled}>
          <legend>{text.roles}</legend>
          {choices.length > 0 && <div className="simulator-user__roles">
            {choices.map((role) => (
              <label key={role}>
                <input type="checkbox" checked={roles.includes(role)} onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setRoles((current) => checked ? [...current, role] : current.filter((value) => value !== role));
                }} />
                {role}
              </label>
            ))}
          </div>}
          <div className="simulator-user__custom-role">
            <label>
              {text.customRole}
              <input value={newRole} onChange={(event) => setNewRole(event.currentTarget.value)} />
            </label>
            <button type="button" disabled={!customRole || roles.includes(customRole)} onClick={() => {
              setRoles((current) => [...current, customRole]);
              setNewRole("");
            }}>{text.addRole}</button>
          </div>
        </fieldset>
        <div className="simulator-user__actions">
          <button type="submit" disabled={disabled || !name.trim()}>{text.apply}</button>
          <button type="button" disabled={disabled} onClick={() => selectUser(undefined)}>{text.useDefault}</button>
          <button type="button" disabled={disabled} onClick={() => selectUser({ name: "", roles: [] })}>{text.logOut}</button>
          <button type="button" onClick={dismiss}>{text.cancel}</button>
        </div>
      </form>
    </dialog>
  );
}
