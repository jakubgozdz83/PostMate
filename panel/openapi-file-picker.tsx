import { useId, useRef, useState } from "react";

const maxBytes = 2 * 1024 * 1024;

export function OpenApiFilePicker({ files, disabled, maxFiles, onSelect }: {
  files: readonly File[]; disabled: boolean; maxFiles: number; onSelect: (files: File[], error?: string) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  function select(selection: FileList | null) {
    if (!selection?.length || disabled) return;
    if (selection.length > maxFiles) return onSelect([], `Choose up to ${maxFiles} OpenAPI files.`);
    const chosen = Array.from(selection);
    for (const file of chosen) {
      if (!/\.(json|ya?ml)$/iu.test(file.name)) return onSelect([], `“${file.name}”: Choose a .json, .yaml, or .yml file.`);
      if (file.size > maxBytes) return onSelect([], `“${file.name}”: OpenAPI files must be no larger than 2 MiB.`);
    }
    onSelect(chosen);
  }

  return <div className="pm-openapi-picker" data-dragging={dragging && !disabled}
    onDragOver={event => {
      if (!event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = disabled ? "none" : "copy";
      if (!disabled) setDragging(true);
    }} onDragLeave={() => setDragging(false)} onDrop={event => {
      event.preventDefault(); setDragging(false); select(event.dataTransfer.files);
    }}>
    <p className="pm-muted" id={`${id}-hint`}>Choose or drop up to {maxFiles} JSON or YAML files (2 MiB per file).</p>
    <input ref={input} type="file" hidden disabled={disabled} multiple accept=".json,.yaml,.yml"
      onChange={event => { select(event.currentTarget.files); event.currentTarget.value = ""; }} />
    <div className="pm-actions"><button type="button" className="pm-secondary" disabled={disabled}
      aria-describedby={`${id}-hint`} onClick={() => input.current?.click()}>Choose files</button></div>
    {files.length > 0 && <div className="pm-wrap"><p role="status">Selected: {files.length} {files.length === 1 ? "file" : "files"}</p>
      <ul>{files.map((file, index) => <li key={index}>{file.name}</li>)}</ul></div>}
  </div>;
}