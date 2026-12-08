import { z } from "zod";
import { isValidHttpHeader, parseReadEndpoint, readEnvironment, supportsReadEncodings } from "./node-runtime.mjs";

export const timeoutMs = z.number().int().min(1).max(1_800_000);
const maxResponseBodyBytes = z.number().int().min(1).max(10_485_760);
const reservedRequestHeaders = new Set([
  "host", "content-length", "transfer-encoding", "trailer",
  "connection", "keep-alive", "te", "upgrade", "expect",
]);

export const requestHeaders = z.record(z.string(), z.string()).describe(
  "Custom request headers for this call. Do not include secrets or duplicate names (case-insensitive). " +
  `Reserved for the HTTP client: ${[...reservedRequestHeaders].join(", ")}.`,
);

export const readArguments = z.strictObject({
  headers: requestHeaders.optional(),
  timeoutMs: timeoutMs.optional(),
  maxResponseBodyBytes: maxResponseBodyBytes.optional(),
  returnResponseHeaderValues: z.boolean().optional(),
});

export type ReadOptions = Required<z.infer<typeof readArguments>>;

export function validRequestHeaders(input: unknown): input is Record<string, string> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(input)) {
    const key = name.toLowerCase();
    if (reservedRequestHeaders.has(key) || seen.has(key) || typeof value !== "string" ||
        !isValidHttpHeader(name, value)) return false;
    seen.add(key);
  }
  return true;
}

export function parseReadArguments(input: Record<string, unknown>) {
  const parsed = readArguments.safeParse(input);
  if (!parsed.success) return undefined;
  const { headers } = input;
  if (headers === undefined) return parsed.data;
  // Validate and use the original fields: the record parser can discard keys such as __proto__.
  if (!validRequestHeaders(headers)) return undefined;
  return { ...parsed.data, headers };
}

export class ReadConfigError extends Error {}

export function invalid(name: string): never {
  throw new ReadConfigError(`invalid ${name}`);
}

function readBoolean(name: string, fallback: boolean): boolean {
  const value = readEnvironment(name);
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  return invalid(name);
}

export function readInteger(name: string, schema: z.ZodNumber, fallback: number): number {
  const value = readEnvironment(name);
  if (value === undefined) return fallback;
  if (!value || /[^0-9]/.test(value)) return invalid(name);
  const parsed = schema.safeParse(Number(value));
  return parsed.success ? parsed.data : invalid(name);
}

export const defaultAllowedResponseHeaders = "Content-Type,Retry-After,Date";

function readAllowedHeaders() {
  const name = "POSTMATE_ALLOWED_RESPONSE_HEADERS";
  const value = (readEnvironment(name) ?? defaultAllowedResponseHeaders).trim();
  if (value === "") return new Set<string>();
  const names = value.split(",").map((field) => field.trim().toLowerCase());
  // HTTP field-name token syntax, except that '*' is not allowed in the allowlist.
  if (names.some((field) => !/^[!#$%&'+.^_`|~0-9a-z-]+$/.test(field))) return invalid(name);
  return new Set(names.filter((field) => field !== "set-cookie"));
}

export function readStartupConfig() {
  const endpointName = "POSTMATE_READ_URL";
  const raw = readEnvironment(endpointName);
  const endpoint = raw === undefined ? undefined : (parseReadEndpoint(raw) ?? invalid(endpointName));
  if (endpoint !== undefined && !supportsReadEncodings()) {
    throw new ReadConfigError("the HTTP read tool requires full-ICU Node.js");
  }

  const defaults: ReadOptions = {
    headers: {},
    timeoutMs: readInteger("POSTMATE_REQUEST_TIMEOUT_MS", timeoutMs, 30_000),
    maxResponseBodyBytes: readInteger("POSTMATE_MAX_RESPONSE_BODY_BYTES", maxResponseBodyBytes, 1_048_576),
    returnResponseHeaderValues: readBoolean("POSTMATE_RETURN_RESPONSE_HEADER_VALUES", true),
  };
  return {
    endpoint,
    defaults,
    allowedHeaders: readAllowedHeaders(),
  };
}
