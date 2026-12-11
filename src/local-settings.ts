import { z } from "zod";
import { isValidHttpHeader, loopbackCallbackTarget, parseReadEndpoint, URL, urlQueryKeys } from "./node-runtime.mjs";
import { timeoutMs } from "./read-config.js";
import { maxResponseHeaderNameLength, maxResponseHeaderNames, protectedResponseHeaders, responseHeaderNamePattern } from "./response-header-policy.js";
import { localCaPath } from "./tls-settings.mjs";

export const defaultHttpBodyBytes = 1_048_576;
export const maxHttpBodyBytes = 16_777_216;
export const bodyBytes = z.number().int().min(1).max(maxHttpBodyBytes);
export const defaultAllowedResponseHeaders = ["content-type", "retry-after", "date"] as const;
export { protectedResponseHeaders };
export const alias = z.string().regex(/^[A-Za-z0-9 _-]{1,255}$/);

export function aliasRecord<T extends z.ZodType>(value: T) {
  // Zod's record parser drops __proto__. Validate the entries as a Map,
  // then create own properties without invoking any object setters.
  return z.custom<Record<string, unknown>>((input) => {
    if (input === null || typeof input !== "object") return false;
    const prototype = Object.getPrototypeOf(input);
    return prototype === Object.prototype || prototype === null;
  }).transform((input) => new Map(Object.entries(input)))
    .pipe(z.map(alias, value)).transform((entries) => Object.fromEntries(entries));
}

const baseUrl = z.string().max(8_192).transform((raw, ctx) => {
  const url = /^https?:\/\/[^/?#@\\]+\/?$/iu.test(raw) && parseReadEndpoint(raw);
  if (url) return new URL(url).origin;
  ctx.addIssue({ code: "custom", message: "Expected an HTTP(S) scheme, host, and optional port only." });
  return z.NEVER;
});
// Upgraded profiles keep their existing credentials but remain unusable until reviewed locally.
const destination = { baseUrl: baseUrl.optional() };
const noAuth = z.strictObject({ mode: z.literal("none"), baseUrl });
const headerName = z.string().min(1).max(256).refine((name) => isValidHttpHeader(name, ""));
const secret = z.string().min(1).max(8_192).regex(/^[^\x00-\x1f\x7f]+$/u);
const bearer = z.strictObject({ mode: z.literal("bearer"), ...destination });
const basic = z.strictObject({ mode: z.literal("basic"), ...destination });
const apiKey = z.strictObject({ mode: z.literal("apiKey"), ...destination, headerName });
const digest = z.strictObject({ mode: z.literal("digest"), ...destination, allowLegacyMd5: z.boolean().default(false) });
// Fixed provider query parameters are allowed, but must not compete with
// protocol parameters on either side of a token exchange.
const oauthParameters = new Set(["grant_type", "client_id", "client_secret", "client_assertion",
  "client_assertion_type", "scope", "code", "code_verifier", "redirect_uri", "refresh_token",
  "response_type", "response_mode", "state", "code_challenge", "code_challenge_method", "username", "password"]);
const oauthUrl = z.string().max(8_192).regex(/^https:\/\/[^/?#@]+(?:[/?][^#]*)?$/iu)
  .refine((raw) => !/[\\\s\u0000-\u001f\u007f]/u.test(raw))
  .pipe(z.url({ protocol: /^https$/, normalize: true }))
  .refine((url) => urlQueryKeys(url)?.every((key) => !oauthParameters.has(key.toLowerCase())) === true);
const oauthFields = {
  ...destination, tokenUrl: oauthUrl, clientId: secret,
  scope: z.string().max(8_192).regex(/^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/).optional(),
};
const clientCredentials = z.strictObject({
  mode: z.literal("oauthClientCredentials"), ...oauthFields,
  clientAuth: z.enum(["client_secret_basic", "client_secret_post"]).default("client_secret_basic"),
});
const optionalClientAuth = z.enum(["none", "client_secret_basic", "client_secret_post"]).optional();
const authorizationCode = z.strictObject({
  mode: z.literal("oauthAuthorizationCode"), ...oauthFields, authorizationUrl: oauthUrl,
  callbackUrl: z.string().max(2_048).refine((url) => loopbackCallbackTarget(url) !== undefined),
  stateContext: secret.optional(), clientAuth: optionalClientAuth,
});
const passwordCredentials = z.strictObject({
  mode: z.literal("oauthPasswordCredentials"), ...oauthFields, clientAuth: optionalClientAuth, legacyOptIn: z.literal(true),
});
const hasMatchingClientAuth = ({ clientAuth, clientSecret }: { clientAuth?: string | undefined; clientSecret?: string | undefined }) =>
  clientAuth === undefined || (clientAuth === "none") === (clientSecret === undefined);

export const credentialMetadata = z.discriminatedUnion("mode", [noAuth, bearer, basic, apiKey, digest, clientCredentials, authorizationCode, passwordCredentials])
  .refine((profile) => profile.mode === "none" || profile.baseUrl?.startsWith("https://") === true, { path: ["baseUrl"] });
export const credential = z.discriminatedUnion("mode", [
  noAuth,
  bearer.extend({ token: secret.regex(/^[A-Za-z0-9._~+/-]+=*$/) }),
  basic.extend({ username: secret.regex(/^[^:]+$/u), password: secret }),
  apiKey.extend({ key: secret.refine((key) => isValidHttpHeader("x-api-key", key)) }),
  digest.extend({ username: secret.regex(/^[^:]+$/u), password: secret }),
  clientCredentials.extend({ clientSecret: secret }),
  authorizationCode.extend({ clientSecret: secret.optional() }).refine(hasMatchingClientAuth),
  passwordCredentials.extend({ username: secret, password: secret, clientSecret: secret.optional() }).refine(hasMatchingClientAuth),
]).transform((profile) => {
  if (profile.mode !== "oauthAuthorizationCode" && profile.mode !== "oauthPasswordCredentials") return profile;
  const { clientAuth, clientSecret, ...fields } = profile;
  return { ...fields, clientAuth: clientAuth ?? (clientSecret ? "client_secret_basic" : "none"),
    ...(clientSecret !== undefined && { clientSecret }) };
});
type CredentialProfile = z.infer<typeof credential>;
export type OAuthProfile = Extract<CredentialProfile, { tokenUrl: string }>;
export type DigestProfile = Extract<CredentialProfile, { mode: "digest" }>;

export function isOAuthProfile(profile: CredentialProfile): profile is OAuthProfile {
  return "tokenUrl" in profile;
}

export function distinctOAuthCallbacks(profiles: Iterable<z.infer<typeof credentialMetadata>>) {
  const servers = new Map<string, string>();
  for (const profile of profiles) {
    if (profile.mode !== "oauthAuthorizationCode") continue;
    const provider = JSON.stringify([profile.authorizationUrl, profile.tokenUrl]);
    const existing = servers.get(profile.callbackUrl);
    if (existing !== undefined && existing !== provider) return false;
    servers.set(profile.callbackUrl, provider);
  }
  return true;
}

export const ordinarySettings = z.strictObject({
  timeoutMs: timeoutMs.default(30_000),
  httpBodyLimitBytes: bodyBytes.default(defaultHttpBodyBytes),
  returnResponseHeaderValues: z.boolean().default(true),
  allowedResponseHeaders: z.array(z.string().max(maxResponseHeaderNameLength).transform((name) => name.trim().toLowerCase())
    .pipe(z.string().regex(responseHeaderNamePattern))).max(maxResponseHeaderNames)
    .default([...defaultAllowedResponseHeaders])
    .transform((names) => [...new Set(names.filter((name) => !protectedResponseHeaders.has(name)))]),
});

export const tlsSettings = z.strictObject({
  tlsExtraCaCerts: z.string().refine(localCaPath).optional(),
  tlsRejectUnauthorized: z.boolean().optional(),
});

export const settingsSchema = ordinarySettings.extend({
  ...tlsSettings.shape,
  credentials: aliasRecord(credential).default({})
    .refine((profiles) => Object.keys(profiles).length <= 64 && distinctOAuthCallbacks(Object.values(profiles))),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaultSettings = () => settingsSchema.parse({});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// Only use on persisted JSON. The panel and new writes use the strict schema.
export const persistedSettingsSchema = z.preprocess((value) => {
  if (!isRecord(value)) return value;
  const { endpoint: _legacyEndpoint, ...settings } = value;
  if (!isRecord(settings.credentials)) return settings;
  const credentials = Object.fromEntries(Object.entries(settings.credentials).map(([name, profile]) => {
    if (!isRecord(profile) || !Object.hasOwn(profile, "origin")) return [name, profile];
    const { origin: _legacyOrigin, ...current } = profile;
    return [name, current];
  }));
  return { ...settings, credentials };
}, settingsSchema);