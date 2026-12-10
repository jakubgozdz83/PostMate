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

## Configure PostMate

Ask your agent for the settings link (`get_settings_ui_url`), or run `node dist/index.js --settings` and open the URL printed in the terminal. The link works only in a browser on the machine running PostMate. Do not forward it or enter credentials in the agent conversation.

Each MCP instance has its own panel URL. Its panel closes when that instance disconnects. The standalone command starts a separate panel that expires after five minutes. All panels for the same installation share saved settings.

Enter an absolute HTTP(S) endpoint without user information, a query, a fragment, or secrets in the path. Review and confirm your changes. The next call in any MCP instance from this installation uses the saved settings without reconnecting. To migrate, enter the old endpoint in the panel; PostMate no longer reads `.env` or `POSTMATE_*` settings. Use `http_request` with `method: "GET"` in place of the removed prototype.

PostMate stores settings in `dist/local-data/settings.json`, with the five most recent committed saves in `dist/local-data/settings-history/`. Retain `dist/local-data/` when rebuilding or updating. Stop older MCP and panel processes before switching builds; if the old build used `history/`, PostMate renames it automatically. Corruption can cause an earlier valid revision to be restored; a missing file starts with defaults and no endpoint. An I/O failure leaves MCP running but prevents HTTP requests until settings are readable again.

The panel can store and explicitly show Bearer, Basic and header API key credentials. They are **plaintext** in the active file and retained revisions, and removing a credential from the active file does not erase it from history. The panel has no login; local processes can reach it while it runs.

### HTTPS and private certificates

PostMate verifies HTTPS certificates and hostnames by default. If `http_request` reports `tls_certificate_untrusted`, first check the server's certificate chain. For an internal CA (certificate authority), obtain its trusted certificate in PEM format (often `.pem` or `.crt`) from your administrator. Set `NODE_EXTRA_CA_CERTS` to its absolute file path in the **MCP host's launch environment for PostMate**, not in the PostMate settings panel, `settings.json`, or tool arguments. For example:

```json
{
  "mcpServers": {
    "postmate": {
      "command": "node",
      "args": ["C:/path/to/PostMate/dist/index.js"],
      "env": { "NODE_EXTRA_CA_CERTS": "C:/certs/internal-ca.pem" }
    }
  }
}
```

In Augment, edit the PostMate MCP server and add the variable under **Environment variables**. Restart PostMate from the MCP host after changing it: Node.js loads extra CA certificates at process startup. If the certificate is trusted but its name does not match the endpoint, use the DNS name covered by the certificate or have the certificate corrected. An endpoint entered as an IP needs that IP in the certificate's subject alternative names.

**Local development only:** set `NODE_TLS_REJECT_UNAUTHORIZED` to the string `0` in the same launch environment to skip certificate and hostname verification, including for calls with `credentialAlias`. Restart PostMate to apply or remove it. A saved credential still requires a matching configured HTTPS origin, but an attacker could impersonate that origin and capture the credential. Use disposable test credentials and synthetic data only. Leave the variable unset for normal use; a trusted CA via `NODE_EXTRA_CA_CERTS` is the recommended solution.

## Send an HTTP request

`http_request` accepts `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`. Pass `method`, optional ordered `query` pairs, and optional `headers`. `POST`, `PUT`, and `PATCH` also accept a `body` of type `json`, `urlencoded`, `multipart`, or `raw`. See the [HTTP request input contract](spec/201_spec-tool-read-only-http-requests.md#mcp-tool-input).

To send custom request headers, pass `headers`, an object of header names and string values, for example `{"headers":{"Accept":"application/json"}}`. Do not include secrets in tool arguments. PostMate sends valid values unchanged, independently of response header filtering. Reserved names such as `Host` and `Content-Length`, malformed fields, and case-insensitive duplicates such as `Accept` and `accept` return `invalid_arguments` without sending a request. See the [request header rules](spec/104_spec-tool-end-to-end-read.md#request-headers) for the full list.

To attach a saved credential, set `credentialAlias` to its non-secret alias, for example `staging-api`. The endpoint must match the profile's HTTPS scheme, host, and port. By default it must also pass TLS certificate and hostname verification; see the [local development exception](#https-and-private-certificates). Do not also supply the managed header in `headers`. Omit the alias to send no managed credential. See the [authentication contract](spec/203_spec-tool-http-authentication.md).

`http_request` does not follow redirects, retry requests, or manage cookies. Its default timeout is 30 seconds. It returns allowlisted header values (`Content-Type`, `Retry-After`, and `Date` by default). Turn off header visibility in the panel to omit all values for new calls, or pass `returnResponseHeaderValues: false` for a single call. `Set-Cookie` values are always omitted. Results report effective limits and the header policy.

The HTTP body limit applies separately to the encoded request body and to the response body after decompression. It defaults to 10 MiB and can be set from 1 byte to 16 MiB; `maxResponseBodyBytes` can only lower the response limit for a single call. The [fixed MCP input budget](spec/202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery) also accounts for JSON and Base64 overhead. The host may enforce a lower limit.

### Understand an error

`code` is the API's HTTP status, or `null` if no final response headers arrived. A completed `401`, `403`, or `500` is an HTTP response: PostMate returns the status, filtered headers, and decoded body, with `error: null`. If PostMate cannot complete the call, `error.kind` identifies the failure and `error.message` explains what to check. `error.causeCode`, when available, gives the recognized Node.js code (for example, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` or `ECONNREFUSED`). PostMate never forwards raw exception text; it still returns the status and filtered headers if received. See the [diagnostic codes](spec/201_spec-tool-read-only-http-requests.md#transport-and-response-diagnostics).

## Trust boundaries

- PostMate does not load application configuration from the working directory or accept it through MCP. Callers cannot replace the saved endpoint or set HTTP client-controlled headers. PostMate blocks direct `http_request` connections to registered settings panels from the same installation.
- Configure only endpoints where writes from the MCP host are acceptable. PostMate does not ask for confirmation before sending a write; a timeout, connection failure, or cancellation does not rule out a change at the endpoint.
- Only configure endpoints whose responses are intended for the MCP client. With or without an alias, `http_request` redacts known forms of all credentials in the call's settings snapshot, omits matching header names, and returns no partial body on a failed read when saved credentials are present. This does not protect against arbitrary transformations or other sensitive response data.
- `stdout` carries only MCP messages. PostMate uses fixed diagnostics on `stderr` without including raw inputs or exception details.

See the [AS-IS documentation](docs/README.md) for the architecture and technology stack, [CHANGELOG.md](CHANGELOG.md) for notable changes, and [ROADMAP.md](ROADMAP.md) for upcoming work.
