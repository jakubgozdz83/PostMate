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

## Try the read-only tool

Set `POSTMATE_READ_URL` in the trusted launch environment to an absolute HTTP(S) URL, without credentials or a fragment. Restart PostMate to change the endpoint. When unset, `tools/list` is empty. When set, call `prototype_http_get` without arguments to send a GET to that endpoint. There is no request authentication, cookie handling, or custom request-header input.

For a temporary local run, create `dist/local-data/read.env` containing only `POSTMATE_READ_URL=<url>`. Pass `--env-file` and that file's absolute path as the first two Node arguments, before the absolute `dist/index.js` path. An existing environment value overrides the file. PostMate does not load the file itself; it creates only `dist/local-data/` at startup, beside the entry point. Files there are temporary build output, not durable storage.

By default, the tool does not follow redirects, times out after 30 seconds, and reads up to 1 MiB after decompression. The result reports the effective limits in `responseTimeoutPolicy.limitMs` and `bodyPolicy.limitBytes`. It returns allowlisted header values (`Content-Type`, `Retry-After`, and `Date` by default). Set `POSTMATE_RETURN_RESPONSE_HEADER_VALUES=false` before starting PostMate to omit all header values by default, or pass `returnResponseHeaderValues: false` to omit them for a single call. When values are disabled for a call, the `values_disabled` message points to `headerPolicy` for the effective settings and configuration guidance. `Set-Cookie` values are always omitted. See the [read tool specification](spec/104_spec-tool-end-to-end-read.md) for all startup defaults and per-call overrides.

## Trust boundaries

- PostMate does not load application configuration from the working directory or accept it through MCP. The tool cannot choose a URL, HTTP method, or request headers. If redirects are enabled, every follow-up must stay on the configured origin (same scheme, hostname, and effective port).
- Only configure endpoints whose response body, header names, and any returned header values are intended for the MCP client. The header policy does not redact the body.
- `stdout` carries only MCP messages. PostMate uses fixed diagnostics on `stderr` without including raw inputs or exception details.

See the [AS-IS documentation](docs/README.md) for the architecture and technology stack, [CHANGELOG.md](CHANGELOG.md) for notable changes, and [ROADMAP.md](ROADMAP.md) for upcoming work.
