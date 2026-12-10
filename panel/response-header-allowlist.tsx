import { useEffect, useRef, useState } from "react";
import { maxResponseHeaderNameLength, maxResponseHeaderNames } from "../src/response-header-policy.js";
import { headerListIssue, headerSuggestions } from "./response-header-options";
import { FieldHelp } from "./settings-layout";

export function ResponseHeaderAllowlist({ id, defaultList, names, disabled, error, onChange }: {
  id: string; defaultList: string; names: string[]; disabled: boolean; error?: string; onChange: (names: string[]) => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const invalidIndex = error ? headerListIssue(names)?.index : undefined;
  const inputId = (index: number) => `${id}-${index}`;
  const errorId = `${id}-error`;
  const hint = `${id}-hint`;

  useEffect(() => {
    if (error) (invalidIndex === undefined ? group.current : document.getElementById(`${id}-${invalidIndex}`))?.focus();
  }, [error, id, invalidIndex]);

  function remove(index: number) {
    const next = names.filter((_, i) => i !== index);
    onChange(next);
    requestAnimationFrame(() => {
      if (!next.length) addButton.current?.focus();
      else document.getElementById(inputId(Math.min(index, next.length - 1)))?.focus();
    });
  }

  return <div ref={group} id={id} className="pm-policy-field" role="group" aria-labelledby={`${id}-label`}
    aria-describedby={`${hint}${error && invalidIndex === undefined ? ` ${errorId}` : ""}`} tabIndex={-1}>
    <FieldHelp title="Response header allowlist" id={hint}
      help={<><span>Choose which response headers the AI agent may see values for. Select <strong>Add header</strong>, then pick a suggestion or type a name. Remove every row to share no values.</span>
        <span><strong>Default list:</strong> {defaultList}. Individual requests cannot change this list.</span></>}>
      <h3 id={`${id}-label`}>Response header allowlist</h3>
    </FieldHelp>
    {!names.length && <p className="pm-muted" role="status">No response header values allowed.</p>}
    {names.map((name, index) => <div className="pm-header-row pm-actions" key={index}>
      <HeaderPicker id={inputId(index)} hint={hint} error={invalidIndex === index ? errorId : undefined} value={name}
        index={index} used={names.filter((_, i) => i !== index)} disabled={disabled}
        change={value => onChange(names.map((current, i) => i === index ? value : current))} />
      <button type="button" className="pm-secondary" aria-label={`Remove header ${index + 1}${name ? `: ${name}` : ""}`}
        disabled={disabled} onClick={() => remove(index)}>Remove</button>
    </div>)}
    {error && <p id={errorId} className="pm-field-error" role="alert">{error}</p>}
    <div className="pm-actions">
      <button type="button" ref={addButton} className="pm-secondary" disabled={disabled || names.length >= maxResponseHeaderNames}
        onClick={() => {
          onChange([...names, ""]);
          requestAnimationFrame(() => document.getElementById(inputId(names.length))?.focus());
        }}>Add header</button>
    </div>
  </div>;
}

function HeaderPicker({ id, hint, error, value, index, used, disabled, change }: {
  id: string; hint: string; error?: string; value: string; index: number; used: string[]; disabled: boolean; change: (value: string) => void;
}) {
  const [mode, setMode] = useState<"all" | "search" | null>(null);
  const [active, setActive] = useState(-1);
  const input = useRef<HTMLInputElement>(null);
  const list = `${id}-options`;
  const expanded = mode !== null && !disabled;
  const choices = expanded ? headerSuggestions(mode === "all" ? "" : value, used) : [];
  const activeId = choices[active] ? `${list}-${active}` : undefined;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  function close() { setMode(null); setActive(-1); }
  function select(name: string) { change(name); close(); }

  return <div className="pm-header-picker">
    <div className="pm-header-control">
      <input ref={input} id={id} value={value} role="combobox" aria-label={`Header ${index + 1}`} aria-autocomplete="list"
        aria-expanded={expanded} aria-controls={expanded ? list : undefined} aria-activedescendant={activeId} aria-invalid={!!error}
        aria-describedby={error ? `${hint} ${error}` : hint} autoComplete="off" spellCheck={false} disabled={disabled}
        maxLength={maxResponseHeaderNameLength} placeholder="Search or enter a header"
        onBlur={close} onChange={event => { change(event.target.value); setMode("search"); setActive(-1); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const down = event.key === "ArrowDown";
            if (!expanded) {
              setMode("all");
              setActive(down ? 0 : headerSuggestions("", used).length - 1);
            } else if (choices.length) {
              setActive(active < 0 ? down ? 0 : choices.length - 1 : Math.max(0, Math.min(choices.length - 1, active + (down ? 1 : -1))));
            }
          } else if (event.key === "Escape" && expanded) {
            event.preventDefault(); close();
          } else if (event.key === "Enter") {
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            const choice = choices[active];
            if (choice) select(choice.name); else close();
          }
        }} />
      <button type="button" tabIndex={-1} aria-label={`Browse options for header ${index + 1}`} disabled={disabled}
        className="pm-secondary pm-header-toggle" onMouseDown={event => event.preventDefault()}
        onClick={() => { input.current?.focus(); if (expanded) close(); else setMode("all"); }}>▾</button>
    </div>
    {expanded && <div className="pm-header-popup">
      <ul id={list} role="listbox" aria-label={`Options for header ${index + 1}`}>
        {choices.map(({ name, label }, i) => <li key={name} id={`${list}-${i}`} role="option" aria-selected={i === active}
          onMouseDown={event => event.preventDefault()} onClick={() => select(name)}>{label}</li>)}
      </ul>
      {!choices.length && <p className="pm-muted" role="status">No matching headers. Enter a valid, unused header name.</p>}
    </div>}
  </div>;
}