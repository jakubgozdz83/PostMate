import { historyRedaction } from "./http-authentication.js";
import type { httpHistory } from "./http-history.mjs";
import type { CapturedExchange } from "./http-read.mjs";
import type { Settings } from "./local-settings.js";

export function historyEntry(history: ReturnType<typeof httpHistory>, revision: string,
  credentials: Settings["credentials"], oauthLiterals: () => string[]) {
  const known = oauthLiterals();
  let last: CapturedExchange | undefined;
  let runtime: string[] = [];
  return {
    capture(exchange: CapturedExchange, literals: string[] = []) {
      last = exchange;
      runtime = literals;
    },
    async run<T>(request: () => Promise<T>) {
      try { return await request(); }
      finally {
        const exchange = last;
        if (exchange) await history.record(revision, () => {
          const { text, body, matchesBody } = historyRedaction(credentials, [...known, ...runtime, ...oauthLiterals()]);
          const headers = (pairs: [string, string][] | null) => pairs?.map(([name, value]) => [text(name), text(value)]) ?? null;
          const { request, response, failure } = exchange;
          // Keep compressed bytes unless a recognized credential in the decoded
          // data requires masking that data instead.
          const encoded = response?.encodedBody && (response.body === null || !matchesBody(response.body))
            ? response.encodedBody : undefined;
          const responseBody = encoded ?? response?.body;
          return { failure, request: { method: text(request.method), url: text(request.url), headers: headers(request.headers),
            bodyBase64: request.body === null ? null : body(request.body), bodyComplete: request.bodyComplete },
          response: response && { status: response.status, headers: headers(response.headers),
            bodyBase64: responseBody == null ? null : body(responseBody), bodyComplete: encoded ? response.encodedComplete : response.bodyComplete,
            bodyRepresentation: encoded ? "content-encoded" : response.contentDecoded ? "content-decoded" : "identity" } };
        });
      }
    },
  };
}