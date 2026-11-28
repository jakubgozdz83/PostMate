import { z } from "zod";

export const serverConfigSchema = z.strictObject({
  name: z.literal("postmate"),
  version: z.string().min(1),
});

const credentialAliasSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

export const httpOriginSchema = z.string()
  // Check the original text before URL normalization can erase paths or whitespace.
  .regex(/^https?:\/\/[^/?#@\\\s\u0000-\u001f\u007f]+\/?$/u)
  .pipe(z.url({ protocol: /^https?$/, normalize: true }))
  .transform((url) => url.slice(0, -1));

export const credentialProfilesSchema = z.record(credentialAliasSchema, z.strictObject({
  type: z.literal("bearer"),
  origin: httpOriginSchema.refine((origin) => origin.startsWith("https://"), "Expected an HTTPS origin"),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
}));

export const credentialAliasInputSchema = z.strictObject({
  credentialAlias: credentialAliasSchema,
});