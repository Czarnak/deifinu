import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { enabledRules, rules, type Profile, type RuleId } from "../language/rules";
import { syntaxReference } from "../language/syntaxReference";
import {
  defaultPreferences, origins, profiles, savePreferences, severities, usePreferenceSnapshot,
} from "./useLanguagePreferences";
import "./languagePreferences.css";

const descriptions: Record<Profile, string> = {
  essential: "High-confidence JavaScript checks.",
  recommended: "Adds Unified, project and code quality checks.",
  strict: "Adds hints about possible risks, including discarded Promises.",
};
const reference = [...syntaxReference, ...rules];

function capitalize(label: string) {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function DialogButton({ title, label, name, className, children }: {
  title: string; label: string; name: string; className: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const heading = useId();
  const trigger = useRef<HTMLButtonElement | null>(null);
  const modal = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    if (!open) {
      // Focus after React has restored the pre-commit selection and removed the portal.
      trigger.current?.focus({ preventScroll: true });
      trigger.current = null;
      return;
    }
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);
  return <>
    <button type="button" className={`btn-secondary language-control ${className}`}
      aria-haspopup="dialog" aria-label={name} onClick={event => {
        event.stopPropagation();
        trigger.current = event.currentTarget;
        setOpen(true);
      }}>{label}</button>
    {open && createPortal(
      <dialog ref={modal} aria-labelledby={heading} className="language-preferences"
        onCancel={event => { event.stopPropagation(); event.preventDefault(); setOpen(false); }}
        onKeyDown={event => {
          event.stopPropagation();
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") event.preventDefault();
        }}
        onClick={event => event.stopPropagation()}>
        <header>
          <h2 id={heading}>{title}</h2>
          <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>Close</button>
        </header>
        <div className="language-preferences__body">{children}</div>
      </dialog>, document.body)}
  </>;
}

export function ProblemHelp({ id }: { id: string }) {
  const rule = reference.find(entry => entry.id === id);
  if (!rule) return null;
  return (
    <DialogButton className="language-rule-help" title={rule.id} label="Help" name={`Explain ${id}`}>
      <p className="muted">{capitalize(rule.severity)} · {rule.origin} · {capitalize(rule.profile)}</p>
      <p>{rule.description}</p>
      <section>
        <h3>When it applies</h3>
        <p>{rule.applies}</p>
      </section>
      <section>
        <h3>Example to review</h3>
        <pre><code>{rule.incorrect}</code></pre>
      </section>
      <section>
        <h3>Corrected example</h3>
        <pre><code>{rule.corrected}</code></pre>
      </section>
    </DialogButton>
  );
}

function Filters<T extends string>({ label, options, hidden, update, children }: {
  label: string; options: readonly T[]; hidden: readonly T[]; update: (hidden: T[]) => void; children?: ReactNode;
}) {
  return <fieldset className="language-preferences__filters">
    <legend>{label}</legend>
    {children}
    {options.map(value => (
      <label key={value}>
        <input type="checkbox" value={value} checked={!hidden.includes(value)}
          onChange={event => update(event.target.checked ? hidden.filter(s => s !== value) : [...hidden, value])} />
        {capitalize(value)}
      </label>
    ))}
  </fieldset>;
}

function Settings() {
  const { settings, persisted } = usePreferenceSnapshot();
  const section = useId();
  const { profile, overrides, hiddenOrigins, hiddenSeverities } = settings;
  const defaults = enabledRules(profile);
  const enabled = enabledRules(profile, overrides[profile]);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const available = rules.filter(rule => [rule.id, rule.origin, rule.description, rule.applies]
    .some(field => field.toLowerCase().includes(query)));

  function changeRule(id: RuleId, value: boolean) {
    const custom = { ...overrides[profile] };
    if (value === defaults.has(id)) delete custom[id];
    else custom[id] = value;
    savePreferences({ ...settings, overrides: { ...overrides, [profile]: custom } });
  }

  return <>
    <p>Errors always stay visible and block Apply or Create. Other findings are advisory.</p>
    <fieldset className="language-preferences__profiles">
      <legend>Check profile</legend>
      {profiles.map(value => (
        <label key={value}>
          <input type="radio" name="check-profile" value={value} checked={profile === value}
            aria-label={capitalize(value)} aria-describedby={`${section}-${value}`}
            onChange={() => savePreferences({ ...settings, profile: value })} />
          <span>
            <strong>{capitalize(value)}</strong>
            <span id={`${section}-${value}`}>{descriptions[value]}</span>
          </span>
        </label>
      ))}
    </fieldset>
    <Filters label="Show by severity" options={severities} hidden={hiddenSeverities}
      update={values => savePreferences({ ...settings, hiddenSeverities: values })}>
      <label><input type="checkbox" value="error" checked disabled />Error</label>
    </Filters>
    <Filters label="Show by category" options={origins} hidden={hiddenOrigins}
      update={values => savePreferences({ ...settings, hiddenOrigins: values })} />
    <div className="language-preferences__actions">
      <p role="status">{persisted ? "Changes are saved on this device." : "Storage is unavailable. Changes last for this session."}</p>
      <button className="btn-secondary language-preferences__reset" type="button" onClick={() => {
        setSearch("");
        savePreferences(defaultPreferences);
      }}>Reset all settings</button>
    </div>
    <section>
      <h3>Advisory rules · {enabled.size} of {rules.length} enabled</h3>
      <p>Rule choices apply to the selected profile. Filters control which findings appear.</p>
      <input type="search" aria-label="Find a rule" placeholder="Find a rule" autoComplete="off" spellCheck={false}
        value={search} onChange={event => setSearch(event.currentTarget.value)} />
      {available.map(rule => (
        <div className="language-preferences__rule" key={rule.id}>
          <label>
            <input type="checkbox" aria-label={rule.id} aria-describedby={`${section}-${rule.id}`} checked={enabled.has(rule.id)}
              onChange={event => changeRule(rule.id, event.currentTarget.checked)} />
            <span>
              <span><code>{rule.id}</code> · {rule.origin} · {capitalize(rule.severity)}
                {enabled.has(rule.id) !== defaults.has(rule.id) && " · Customized"}</span>
              <span id={`${section}-${rule.id}`}>{rule.description}</span>
            </span>
          </label>
          <ProblemHelp id={rule.id} />
        </div>
      ))}
      {!available.length && <p>No matching rules.</p>}
    </section>
  </>;
}

export function LanguagePreferences() {
  return (
    <DialogButton title="Script checks" className="language-check-settings" label="Check settings" name="Check settings">
      <Settings />
    </DialogButton>
  );
}
