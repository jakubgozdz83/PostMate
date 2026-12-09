import { z } from "zod";
import { isValidHttpHeader, parseReadEndpoint } from "./node-runtime.mjs";
import { timeoutMs } from "./read-config.js";

export const defaultHttpBodyBytes = 10_485_760;
export const maxHttpBodyBytes = 16_777_216;
export const bodyBytes = z.number().int().min(1).max(maxHttpBodyBytes);
export const defaultAllowedResponseHeaders = ["content-type", "retry-after", "date"] as const;
export const protectedResponseHeaders = new Set(["set-cookie"]);
export const alias = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const endpoint = z.string().max(8_192).transform((raw, ctx) => {
  const url = !raw.includes("?") && parseReadEndpoint(raw);
  if (url) return url;
  ctx.addIssue({ code: "custom", message: "Expected an HTTP(S) URL without credentials, a query, or a fragment." });
  return z.NEVER;
});
const origin = z.string().max(8_192).regex(/^https:\/\/[^/?#@\\\s\u0000-\u001f\u007f]+\/?$/u)
  .pipe(z.url({ protocol: /^https$/, normalize: true }))
  .transform((url) => url.slice(0, -1));
const headerName = z.string().min(1).max(256).refine((name) => isValidHttpHeader(name, ""));
const secret = z.string().min(1).max(8_192).regex(/^[^\x00-\x1f\x7f]+$/u);
const bearer = z.strictObject({ mode: z.literal("bearer"), origin });
const basic = z.strictObject({ mode: z.literal("basic"), origin });
const apiKey = z.strictObject({ mode: z.literal("apiKey"), origin, headerName });
export const credentialMetadata = z.discriminatedUnion("mode", [bearer, basic, apiKey]);
export const credential = z.discriminatedUnion("mode", [
  bearer.extend({ token: secret.regex(/^[A-Za-z0-9._~+/-]+=*$/) }),
  basic.extend({ username: secret.regex(/^[^:]+$/u), password: secret }),
  apiKey.extend({ key: secret.refine((key) => isValidHttpHeader("x-api-key", key)) }),
]);

export const ordinarySettings = z.strictObject({
  endpoint: endpoint.optional(),
  timeoutMs: timeoutMs.default(30_000),
  httpBodyLimitBytes: bodyBytes.default(defaultHttpBodyBytes),
  returnResponseHeaderValues: z.boolean().default(true),
  allowedResponseHeaders: z.array(z.string().max(256).transform((name) => name.trim().toLowerCase())
    .pipe(z.string().regex(/^[!#$%&'+.^_`|~0-9a-z-]+$/))).max(256)
    .default([...defaultAllowedResponseHeaders])
    .transform((names) => [...new Set(names.filter((name) => !protectedResponseHeaders.has(name)))]),
});

export const settingsSchema = ordinarySettings.extend({
  credentials: z.record(alias, credential).default({})
    .refine((profiles) => Object.keys(profiles).length <= 64),
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaultSettings = () => settingsSchema.parse({});