# PostMate
PostMate is a local-first Model Context Protocol (MCP) server that turns your AI agent into a full-featured HTTP & API client directly inside your chat workflow.

## Development

Use the official full-ICU Node.js 26.13.1 build for development (see `.node-version`). The minimum supported version is Node.js 22.12.0.

```sh
npm ci
npm run typecheck
npm run build
npm run test:smoke
npm start
```

PostMate serves MCP `2026-07-28` and accepts the MCP `2025-11-25` `initialize` handshake over `stdio`. Configure `node` as the host command and the absolute path to `dist/index.js` as its argument. Launch the entry point directly so npm's startup banner stays off the protocol stream.

## Try the HTTP tools

Set `POSTMATE_READ_URL` in the trusted launch environment to an absolute HTTP(S) URL, without credentials or a fragment. Restart PostMate to change the endpoint. Both tools are always listed; without an endpoint they return `endpoint_not_configured` without sending a request. PostMate does not load credentials or manage cookies.

- `prototype_http_get` sends a GET when called without arguments. It defaults to a 1 MiB response limit.
- `http_request` accepts `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`. Pass `method`, optional ordered `query` pairs, and optional `headers`. `POST`, `PUT`, and `PATCH` also accept a `body` of type `json`, `urlencoded`, `multipart`, or `raw`. See [specification 201](spec/201_spec-tool-read-only-http-requests.md) for the complete input contract.

To send custom request headers, pass `headers`, an object of header names and string values, for example `{"headers":{"Accept":"application/json"}}`. Do not include secrets in tool arguments. PostMate sends valid values unchanged, independently of response header filtering. Reserved names such as `Host` and `Content-Length`, malformed fields, and case-insensitive duplicates such as `Accept` and `accept` return `invalid_arguments` without sending a request. See the [request header rules](spec/104_spec-tool-end-to-end-read.md#request-headers) for the full list.

For a temporary local run, create `dist/local-data/read.env` containing only `POSTMATE_READ_URL=<url>`. Pass `--env-file` and that file's absolute path as the first two Node arguments, before the absolute `dist/index.js` path. An existing environment value overrides the file. PostMate does not load the file itself; it creates only `dist/local-data/` at startup, beside the entry point. Files there are temporary build output, not durable storage.

Neither tool follows redirects or retries. The default timeout is 30 seconds. The result reports the effective limits in `responseTimeoutPolicy.limitMs` and `bodyPolicy.limitBytes`. It returns allowlisted header values (`Content-Type`, `Retry-After`, and `Date` by default). Set `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` before starting PostMate to omit all header values by default, or pass `returnResponseHeaderValues: false` to omit them for a single call. When values are disabled for a call, the `values_disabled` message points to `headerPolicy` for the effective settings and configuration guidance. `Set-Cookie` values are always omitted. See the [read tool specification](spec/104_spec-tool-end-to-end-read.md) for all startup defaults and per-call overrides.

`POSTMATE_HTTP_MAX_BODY_BYTES` sets the request and default response body limits for `http_request` independently of the prototype. It defaults to 10 MiB per body; `maxResponseBodyBytes` can only lower the response limit for one call. The HTTP response limit counts bytes after decompression. PostMate derives a separate input buffer for the serialized MCP message, including Base64 and JSON overhead. See the [transport contract](spec/201_spec-tool-read-only-http-requests.md#mcp-stdio-message-limit).

## Trust boundaries

- PostMate does not load application configuration from the working directory or accept it through MCP. Callers cannot replace the fixed endpoint or set HTTP client-controlled headers.
- Configure only endpoints where writes from the MCP host are acceptable. PostMate does not ask for confirmation before sending a write; a timeout, connection failure, or cancellation does not rule out a change at the endpoint.
- Only configure endpoints whose response body, header names, and any returned header values are intended for the MCP client. The header policy does not redact the body.
- `stdout` carries only MCP messages. PostMate uses fixed diagnostics on `stderr` without including raw inputs or exception details.

See the [AS-IS documentation](docs/README.md) for the architecture and technology stack, [CHANGELOG.md](CHANGELOG.md) for notable changes, and [ROADMAP.md](ROADMAP.md) for upcoming work.
