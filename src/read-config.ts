import { z } from "zod";
import { isValidHttpHeader } from "./node-runtime.mjs";

export const timeoutMs = z.number().int().min(1).max(1_800_000);
const reservedRequestHeaders = new Set([
  "host", "content-length", "transfer-encoding", "trailer",
  "connection", "keep-alive", "te", "upgrade", "expect",
]);

export const requestHeaders = z.record(z.string(), z.string()).describe(
  "Custom request headers for this call. Do not include secrets or duplicate names (case-insensitive). " +
  `Reserved for the HTTP client: ${[...reservedRequestHeaders].join(", ")}.`,
);

export type ReadOptions = {
  headers: Record<string, string>;
  timeoutMs: number;
  maxResponseBodyBytes: number;
  returnResponseHeaderValues: boolean;
};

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
