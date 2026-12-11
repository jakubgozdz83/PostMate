import { z } from "zod";
import { alias, bodyBytes } from "./local-settings.js";
import { requestHeaders, timeoutMs, validRequestHeaders } from "./read-config.js";

const methods = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] as const;
const bodyMethods = new Set<string>(["POST", "PUT", "PATCH"]);
const pairs = z.array(z.tuple([z.string(), z.string()]));
// Quoted Content-Disposition parameters: no control characters, quotes or escapes.
const partName = z.string().min(1).regex(/^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/);
const fileName = partName.regex(/^[^/]+$/);
const mediaType = z.string().regex(/^(?!\*\/)[!#$%&'*+.^_`|~0-9A-Za-z-]+\/(?!\*$)[!#$%&'*+.^_`|~0-9A-Za-z-]+$/);
const part = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), name: partName, value: z.string() }),
  z.strictObject({
    type: z.literal("file"), name: partName, filename: fileName,
    data: z.string(), contentType: mediaType.optional(),
  }),
]);
const body = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("json"), value: z.json() }),
  z.strictObject({ type: z.literal("urlencoded"), fields: pairs }),
  z.strictObject({ type: z.literal("multipart"), parts: z.array(part).min(1) }),
  z.strictObject({ type: z.literal("raw"), encoding: z.enum(["utf8", "base64"]), data: z.string() }),
]);

export const responseLimitInstructions = "Omit maxResponseBodyBytes by default to use the MCP server's configured response body limit (httpBodyLimitBytes). " +
  "Set it only when the user explicitly requests a response body limit or asks to retry a call that returned body_limit_exceeded. " +
  "This per-call override cannot exceed the saved limit and does not change the request body limit.";

export const httpRequestSchema = z.strictObject({
  method: z.enum(methods),
  path: z.string().max(8_192).regex(/^\/(?!\/)[^?#\\\s\x00-\x1f\x7f]*$/u)
    .describe("Path on the selected profile's API, starting with one slash. Pass query parameters separately."),
  credentialAlias: alias.describe("Saved profile alias for the destination and authentication. Omit to use this MCP instance's active profile. For public APIs use a No Auth profile.").optional(),
  query: pairs.describe("Query pairs appended to the request path in order.").optional(),
  headers: requestHeaders.optional(),
  body: body.describe("Optional request body, only for POST, PUT and PATCH.").optional(),
  timeoutMs: timeoutMs.optional(),
  maxResponseBodyBytes: bodyBytes.describe(responseLimitInstructions).optional(),
  returnResponseHeaderValues: z.boolean().optional(),
});

export function parseHttpRequestArguments(input: Record<string, unknown>, savedLimit: number) {
  try {
    const parsed = httpRequestSchema.safeParse(input);
    if (!parsed.success) return undefined;
    if ((parsed.data.maxResponseBodyBytes ?? 0) > savedLimit) return undefined;
    const { method, body } = parsed.data;
    const supportsBody = bodyMethods.has(method);
    if (body && !supportsBody) return undefined;
    const { headers } = input;
    if (headers !== undefined && !validRequestHeaders(headers)) return undefined;
    // Use the validated originals. Record parsing may drop keys such as __proto__.
    return { ...parsed.data, body: input.body as typeof body, headers, supportsBody };
  } catch (error) {
    // A deeply nested JSON value may exceed the validator's call stack.
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

export type HttpRequestArguments = NonNullable<ReturnType<typeof parseHttpRequestArguments>>;
