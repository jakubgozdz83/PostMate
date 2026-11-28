import { z } from "zod";
import { readTrustedConfigInput } from "./node-runtime.mjs";
import { httpOriginSchema } from "./schemas.js";

const trustedConfigSchema = z.strictObject({
  allowedOrigins: z.array(httpOriginSchema),
});

export type TrustedConfig = z.infer<typeof trustedConfigSchema>;

export function readTrustedConfig(): TrustedConfig | undefined {
  return parseTrustedConfig(readTrustedConfigInput());
}

export function parseTrustedConfig(raw: string | undefined): TrustedConfig | undefined {
  if (raw === undefined) return { allowedOrigins: [] };

  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return undefined;
  }

  const result = trustedConfigSchema.safeParse(input);
  return result.success ? result.data : undefined;
}