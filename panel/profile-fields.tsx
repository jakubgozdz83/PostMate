import { FieldHelp } from "./settings-layout";
import type { Issue } from "./settings-section";

export const grantNames = { oauthAuthorizationCode: "Authorization Code", oauthClientCredentials: "Client Credentials",
  oauthPasswordCredentials: "Password Credentials" } as const;
const grantValues = { oauthAuthorizationCode: "authorization_code", oauthClientCredentials: "client_credentials",
  oauthPasswordCredentials: "password" } as const;
const modeNames = { none: "No Auth", bearer: "Bearer Token", basic: "Basic Auth", apiKey: "Header API key", digest: "Digest Auth" } as const;
type GrantMode = keyof typeof grantNames;
export type Mode = keyof typeof modeNames | GrantMode;
export const isOAuth = (mode: Mode): mode is GrantMode => Object.hasOwn(grantNames, mode);
export const modeName = (mode: Mode) => isOAuth(mode) ? `OAuth 2.0 — ${grantNames[mode]}` : modeNames[mode];
const labels = { baseUrl: "API base URL", headerName: "Header name (API key only)", allowLegacyMd5: "Allow legacy MD5 algorithms",
  tokenUrl: "Access Token URL", clientId: "Client ID", scope: "Scope", clientAuth: "Token endpoint client authentication",
  authorizationUrl: "Authorization URL", callbackUrl: "Callback URL", stateContext: "State", legacyOptIn: "Enable this legacy grant for this profile" };
type Field = keyof typeof labels;
export type Metadata = { mode: Mode } & Partial<Record<Field, string | boolean>>;
export type Draft = { alias: string; mode: Mode } & Partial<Record<Field, string>>;

function fields(mode: Mode): Field[] {
  if (mode === "apiKey") return ["baseUrl", "headerName"];
  if (mode === "digest") return ["baseUrl", "allowLegacyMd5"];
  if (!isOAuth(mode)) return ["baseUrl"];
  return ["baseUrl", ...(mode === "oauthAuthorizationCode" ? ["callbackUrl", "authorizationUrl"] as const : []),
    "tokenUrl", "clientId", "scope", "clientAuth", ...(mode === "oauthAuthorizationCode" ? ["stateContext"] as const : []),
    ...(mode === "oauthPasswordCredentials" ? ["legacyOptIn"] as const : [])];
}

export function profileDraft(alias: string, mode: Mode, previous?: Partial<Record<Field, string | boolean>>): Draft {
  const next: Draft = { alias, mode };
  for (const key of fields(mode)) {
    const raw = previous?.[key];
    if (raw !== undefined) next[key] = String(raw);
  }
  if (mode === "oauthClientCredentials" && (!next.clientAuth || next.clientAuth === "none")) next.clientAuth = "client_secret_basic";
  return next;
}

export function metadataFields(draft: Draft): Record<string, string> {
  const values: Record<string, string> = { alias: draft.alias, mode: draft.mode };
  if (isOAuth(draft.mode)) values.grant = grantValues[draft.mode];
  for (const key of fields(draft.mode)) {
    if (key === "allowLegacyMd5" || key === "legacyOptIn") {
      if (draft[key] === "true") values[key] = "true";
    } else values[key] = draft[key] ?? "";
  }
  return values;
}

export const profileFieldId = (key: string) => `profile-${key}`;
export function ProfileFields({ draft, editing, disabled, issue, change }: {
  draft: Draft; editing: boolean; disabled: boolean; issue: Issue | null; change: (draft: Draft) => void;
}) {
  const hints: Partial<Record<string, string>> = {
    alias: editing ? "This name identifies the saved profile and cannot be changed here."
      : "Use 1–255 characters: letters A–Z or a–z, digits, spaces, hyphens, or underscores. Case and spaces are preserved.",
    baseUrl: "Enter the scheme, host, and optional port only, without a path, query, fragment, or login. HTTPS is required except for No Auth.",
    headerName: "Enter the header name your API expects for its key, such as X-API-Key. Enter the key itself in the separate API key field.",
    authorizationUrl: "Enter the HTTPS address your provider gives you for the browser sign-in step. Do not include passwords, tokens, or secrets in the address.",
    tokenUrl: "Enter the HTTPS address your provider gives you for obtaining access tokens. Do not include passwords, tokens, or secrets in the address.",
    callbackUrl: "After sign-in, the provider sends your browser back to this address on your computer. Use the exact address registered with your provider.",
    scope: "Enter the permissions your provider asks for, separated by spaces. Leave blank if no permissions need to be specified.",
    stateContext: "Optional note kept in this profile. It is not sent to the sign-in provider. Do not enter secrets here.",
  };
  function fieldLabel(key: string, title: string) {
    const label = <label htmlFor={profileFieldId(key)}>{title}</label>;
    return hints[key] ? <FieldHelp title={title} id={`${profileFieldId(key)}-hint`} help={hints[key]}>{label}</FieldHelp> : label;
  }
  function attrs(key: string) {
    const id = profileFieldId(key);
    const invalid = issue?.field === key;
    const describedBy = [hints[key] && `${id}-hint`, invalid && `${id}-error`].filter(Boolean).join(" ");
    return { id, "aria-invalid": invalid, "aria-describedby": describedBy || undefined };
  }
  const error = (key: string) => issue?.field === key && <p id={`${profileFieldId(key)}-error`} role="alert" className="pm-field-error">{issue.message}</p>;
  const mode = draft.mode;
  const placeholders: Partial<Record<Field, string>> = { baseUrl: "https://api.example.com:8443", callbackUrl: "http://127.0.0.1:8765/callback",
    authorizationUrl: "https://identity.example.com/authorize", tokenUrl: "https://identity.example.com/token", headerName: "X-API-Key" };
  const switchMode = (mode: Mode) => change(profileDraft(draft.alias, mode, draft));

  return <>
    {fieldLabel("alias", "Alias")}
    <input {...attrs("alias")} autoComplete="off" spellCheck={false} maxLength={255} readOnly={editing || disabled}
      value={draft.alias} onChange={event => change({ ...draft, alias: event.target.value })} />
    {error("alias")}
    <div className="pm-policy-field">
      <label htmlFor={profileFieldId("mode")}>Mode</label>
      <select {...attrs("mode")} disabled={disabled} value={isOAuth(mode) ? "oauth" : mode}
        onChange={event => switchMode(event.target.value === "oauth" ? "oauthAuthorizationCode" : event.target.value as Mode)}>
        {Object.entries(modeNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        <option value="oauth">OAuth 2.0</option>
      </select>{error("mode")}
    </div>
    {isOAuth(mode) && <div className="pm-policy-field"><label htmlFor={profileFieldId("grant")}>Grant Type</label>
      <select {...attrs("grant")} disabled={disabled} value={mode} onChange={event => switchMode(event.target.value as Mode)}>
        {Object.entries(grantNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>{error("grant")}</div>}
    {fields(mode).map(key => <div className="pm-policy-field" key={key}>
      {key === "allowLegacyMd5" || key === "legacyOptIn" ? <>
        {key === "legacyOptIn" ? <LegacyGrantWarning /> : <p className="pm-warning">MD5 is weak. Enable it only if an existing API requires it.</p>}
        <label className="pm-checkbox" htmlFor={profileFieldId(key)}><input {...attrs(key)} type="checkbox" disabled={disabled}
          checked={draft[key] === "true"} onChange={event => change({ ...draft, [key]: String(event.target.checked) })} />{labels[key]}</label>
      </> : <>
        {fieldLabel(key, labels[key])}
        {key === "clientAuth" ? <select {...attrs(key)} disabled={disabled} value={draft[key] ?? ""}
          onChange={event => change({ ...draft, [key]: event.target.value })}>
          {mode !== "oauthClientCredentials" && <><option value="">Automatic (public without a Client Secret)</option><option value="none">Public client (none)</option></>}
          <option>client_secret_basic</option><option>client_secret_post</option>
        </select> : <input {...attrs(key)} autoComplete="off" spellCheck={false} readOnly={disabled} value={draft[key] ?? ""}
          placeholder={placeholders[key]} onChange={event => change({ ...draft, [key]: event.target.value })} />}
      </>}{error(key)}
    </div>)}
    {mode === "oauthAuthorizationCode" && <label className="pm-checkbox"><input type="checkbox" checked disabled /> Use PKCE (S256)</label>}
  </>;
}

export function LegacyGrantWarning() {
  return <p className="pm-warning">Legacy compatibility only. This grant sends your username and password directly to the token endpoint. Use Authorization Code with PKCE for new integrations.</p>;
}

export function ProfileDiff({ previous, proposed }: { previous: Metadata | null; proposed: Metadata }) {
  const keys = new Set<"mode" | Field>(["mode", ...(previous ? fields(previous.mode) : []), ...fields(proposed.mode)]);
  const shown = (meta: Metadata | null, key: "mode" | Field) => {
    if (!meta || (key !== "mode" && !fields(meta.mode).includes(key))) return "Not applicable";
    if (key === "mode") return modeName(meta.mode);
    const value = meta[key];
    if (key === "clientAuth" && !value) return "Automatic";
    return typeof value === "boolean" ? value ? "Enabled" : "Disabled" : value || "Not specified";
  };
  const changed = [...keys].filter(key => shown(previous, key) !== shown(proposed, key));
  const destinations = fields(proposed.mode).filter(key => key === "baseUrl" || key === "tokenUrl" || key === "authorizationUrl" || key === "callbackUrl");
  return <>
    {!changed.length && <p>No profile details changed.{proposed.mode !== "none" && " Saving still replaces the credential."}</p>}
    {destinations.some(key => !changed.includes(key)) && <dl>
      {destinations.filter(key => !changed.includes(key)).map(key => <div key={key}>
        <dt>{labels[key]} (unchanged)</dt><dd className="pm-wrap">{shown(proposed, key)}</dd>
      </div>)}
    </dl>}
    {changed.map(key => <div key={key} className="pm-policy-field">
      <h3>{key === "mode" ? "Mode" : labels[key]}</h3><dl className="pm-diff">
        <div><dt>Currently saved</dt><dd>{shown(previous, key)}</dd></div>
        <div className="pm-proposed"><dt>After saving</dt><dd>{shown(proposed, key)}</dd></div>
      </dl></div>)}
  </>;
}

export function CredentialInputs({ metadata, disabled, change }: { metadata: Metadata; disabled: boolean; change: () => void }) {
  const mode = metadata.mode;
  if (mode === "none") return null;
  const legacy = mode === "oauthPasswordCredentials";
  const pair = mode === "basic" || mode === "digest";
  const label = mode === "bearer" ? "Token" : isOAuth(mode) ? "Client Secret" : "API key";
  const input = (name: string, title: string, required: boolean, type = "password") => {
    const id = `credential-${name}`;
    const label = <label htmlFor={id}>{title}</label>;
    const hint = isOAuth(mode) && name === "value" && !required ? `${id}-hint` : undefined;
    return <div className="pm-policy-field">
      {hint ? <FieldHelp title={title} id={hint} help="Leave blank only if your provider does not require a Client Secret. PostMate will not reuse a previously saved secret.">{label}</FieldHelp> : label}
      <input id={id} name={name} type={type} data-credential-input autoComplete={type === "password" ? "new-password" : "off"}
        aria-describedby={hint} spellCheck={false} readOnly={disabled} required={required} maxLength={8192} onChange={change} />
    </div>;
  };
  return <>
    {(pair || legacy) && <>{input("username", "Username", true, "text")}{input(pair ? "value" : "password", "Password", true)}</>}
    {!pair && metadata.clientAuth !== "none" && input("value", label, mode !== "oauthAuthorizationCode" && !legacy || !!metadata.clientAuth)}
  </>;
}