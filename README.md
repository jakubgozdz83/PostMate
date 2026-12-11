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

Ask your agent for the settings link (the `settings` tool), or run `node dist/index.js --settings` and open the URL printed in the terminal. The link works only in a browser on the machine running PostMate. Do not forward it or enter credentials in the agent conversation.

If you previously called `get_settings_ui_url` directly, update the call to `settings` and reconnect your MCP client to the updated server. The old name is no longer accepted. No saved settings need to change.

Each MCP instance has its own panel URL. Its panel closes when that instance disconnects. The standalone command starts a separate panel that expires after five minutes. All panels for the same installation share saved settings.

The panel opens on **Connection**. Enter an absolute HTTP(S) endpoint without user information, a query, a fragment, or secrets in the path. Leave it blank to clear the saved address. Choose **Review change**, then **Confirm and save**. Saving does not test API reachability. The next call in any MCP instance from this installation uses the saved settings without reconnecting.

Saved credential profiles are not tied to an API origin. After an endpoint change, new calls can send the selected credential or OAuth access token to the new HTTPS destination, including when a call omits the alias and its instance has an active profile. Review the destination before saving: a valid certificate verifies the server's identity, not whether it should receive your credential. Managed calls to HTTP fail with `credential_https_required`. Pass `credentialAlias: null` for a single call without managed credentials, or clear the active profile to change what happens when the alias is omitted.

Open **HTTP Policies** to edit **Request timeout**, **HTTP body limit**, and **Response headers** in three cards. Select **Share allowlisted response header values with the AI agent** to include those values in tool results. Use **Add header**, type to filter suggestions from the IANA HTTP Field Name Registry and common extensions, or enter a custom name. Removing every row omits all values, even when sharing is enabled. Select **?** next to a field for more information. Choose **Review changes**, then **Confirm and save**. The classic forms remain available at `/classic` on the same panel.

To migrate, enter the old endpoint in the panel; PostMate no longer reads `.env` or `POSTMATE_*` settings. Use `http_request` with `method: "GET"` in place of the removed prototype.

PostMate stores settings in `dist/local-data/settings.json`, with the five most recent committed saves in `dist/local-data/settings-history/`. Retain `dist/local-data/` when rebuilding or updating. Stop older MCP and panel processes before switching builds; if the old build used `history/`, PostMate renames it automatically. Corruption can cause an earlier valid revision to be restored; a missing file starts with defaults and no endpoint. An I/O failure leaves MCP running but prevents HTTP requests until settings are readable again.

Upgrading from profiles with an `origin` field requires no manual migration. PostMate ignores the old field on read and leaves valid files untouched until a confirmed save or recovery write. Older builds that require `origin` cannot read profiles written in the new format; do not share the settings directory between those builds and the upgraded version.

Open **Credential Profiles** to add, edit, show, or remove a profile. Add requires an unused alias; Edit replaces the credential for the selected alias. Enter new credentials in the Add or Edit form, then choose **Review profile**. Review shows only profile details; the credential values are submitted on **Confirm and save**. The `/classic` form still asks for credentials on its confirmation screen. Saved values are never prefilled; **Show** opens the selected credential in a separate tab. The panel manages saved profiles, not the active selection.

Aliases use 1–255 ASCII letters (`A`–`Z`, `a`–`z`), digits, spaces, hyphens, or underscores (for example, `2 Test_API-Prod`). When passing `credentialAlias`, use the exact case and spacing. Existing aliases still work; older builds do not support aliases outside their original format.

The panel supports Bearer Token, Basic Auth, header API key, Digest Auth, and three OAuth 2.0 grants: Client Credentials, Authorization Code, and opt-in Password Credentials. Configured secrets are **plaintext** in the active file and retained revisions; removing a credential from the active file does not erase it from history. The panel has no login; local processes can reach it while it runs.

For service-to-service OAuth, select **OAuth 2.0** → **Client Credentials**. Enter the provider's exact **Access Token URL**, **Client ID**, **Client Secret**, and optional **Scope**. Choose `client_secret_basic` (the default) or `client_secret_post` as required by the provider, then review and confirm. Saving does not contact the provider. A call with the alias obtains a token on demand; tokens with a valid expiry can be reused in that MCP process, and tokens without an expiry are used for only one call. An API endpoint change does not change provider URLs or refresh a usable token. The new API may reject the token because of its audience, scope, or provider policy. Issued tokens never enter the settings files.

For user sign-in, register an exact loopback **Callback URL** with the provider, for example `http://127.0.0.1:49152/oauth/callback`. In the panel choose **OAuth 2.0** → **Authorization Code**, enter that callback, the provider's **Authorization URL** and **Access Token URL**, and the client ID. Leave **Client Secret** blank for a public client. For a confidential client the default is `client_secret_basic`, or choose `client_secret_post` if required. PostMate always uses PKCE with S256. **State** is optional local context, not the value sent to the provider.

Open the panel using `settings` in the MCP instance that will make the requests. Under **Credential Profiles**, choose **Sign in**, then **Confirm and sign in**. In the new tab, choose **Continue to authorization provider**. The callback port must be free, and distinct authorization servers need distinct callback URLs. After signing in, return to the panel, choose **Refresh session status**, and use the saved `credentialAlias`. An undated access token permits one call within 60 seconds; a refresh token can renew the session on demand. Choose **Sign out** and confirm to clear this instance's session, or sign in again if a call reports `authorization_required`. The standalone panel can edit the profile but cannot sign in or out. Signing out does not revoke the provider's tokens.

For an existing integration that requires the legacy password grant, select **OAuth 2.0** → **Password Credentials**. Read the warning, explicitly enable the grant for that profile, and enter its exact HTTPS **Access Token URL**, **Username**, and **Password**. Client authentication works as for Authorization Code: leave **Client Secret** blank for a public client, or use `client_secret_basic` (default with a secret) or `client_secret_post` for a confidential client. A call with the alias sends the username and password only to that token endpoint; the API receives the Bearer access token. There is no browser sign-in, refresh, or fallback. [RFC 9700 §2.4](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.4) says not to use this grant; use Authorization Code with PKCE for new user integrations.

For **Digest Auth**, enter **Username** and **Password**, then review the profile. PostMate supports SHA-256 and SHA-512/256 (including session variants), with `qop=auth` or `auth-int`. Leave **Allow legacy MD5 algorithms** off unless the API requires it.

Before a Digest write, make a successful `GET`, `HEAD`, or `OPTIONS` call authenticated with the same profile in the same MCP instance at the write's API origin (scheme, host, and port). The read can pass the alias explicitly or use the active profile. PostMate remembers the challenge for up to five minutes. The write must be within the server's same-origin `domain` scope; if the server does not declare a domain, the path and query must match the read exactly. If PostMate reports `digest_challenge_required`, no write was sent. Make another compatible read before trying again. PostMate never retries a write automatically, even after `401`.

### Choose an active credential profile

Use `list_credential_profiles` to see saved aliases and authentication modes and this MCP instance's active alias. No credential values or provider settings are returned. To choose a default, call `set_active_credential_profile` with `credentialAlias: "staging-api"`. Pass `credentialAlias: null` to that tool to clear the default. Each instance starts with no active profile, even when profiles are saved. The selection is never written to disk and is lost on restart.

In `http_request`, omit `credentialAlias` to use the active profile, if set. Pass a saved alias to override it for one request, or pass `null` to send no managed credential for that request. This applies to writes too. Switching the active profile does not change a request already in progress. No Auth does not remove caller-supplied headers or disable response redaction.

If the active alias has been deleted, requests relying on it fail with `credential_not_found` until you change or clear the selection, or recreate that alias. The selection follows the name: clear it before reusing the same alias for a different account.

### HTTPS and private certificates

PostMate verifies HTTPS certificates and hostnames by default. If `http_request` reports `tls_certificate_untrusted`, first check the server's certificate chain. For an internal CA (certificate authority), obtain its trusted certificate in PEM format (often `.pem` or `.crt`) from your administrator. In the settings panel, open **TLS**, enter its absolute local file path under **Extra CA Certificates**, then review and confirm. The file must contain only PEM certificates and be no larger than 1 MiB.

The saved path replaces the extra CA bundle set at launch, not Node's standard roots. It applies to new HTTPS connections without a restart, including OAuth token requests. If the file becomes unusable, PostMate fails the connection rather than falling back. Leave the path blank to inherit the MCP launch environment. The panel's CA override needs Node 22.15+ and a Node-managed trust store; where unavailable, use the launch environment instead. For example:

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

In Augment, edit the PostMate MCP server and add the launch variable under **Environment variables**. Restart PostMate after changing a launch variable. If the certificate is trusted but its name does not match the endpoint, use the DNS name covered by the certificate or have the certificate corrected. An endpoint entered as an IP needs that IP in the certificate's subject alternative names.

Under **TLS Certificate Verification**, choose **Verify** to require verification even if `NODE_TLS_REJECT_UNAUTHORIZED` is `0` at launch, or **Inherit launch environment** to use the launch setting. **Do not verify (local development only)** skips certificate and hostname verification for No Auth, Bearer Token, Basic Auth, and header API key calls. An impersonated server could capture credentials, so use disposable test credentials and synthetic data only. OAuth 2.0 and Digest always verify the API; OAuth also verifies the token endpoint. Neither setting can be passed to `http_request`.

## Send an HTTP request

`http_request` accepts `GET`, `HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, and `DELETE`. Pass `method`, optional ordered `query` pairs, and optional `headers`. `POST`, `PUT`, and `PATCH` also accept a `body` of type `json`, `urlencoded`, `multipart`, or `raw`. See the [HTTP request input contract](spec/201_spec-tool-read-only-http-requests.md#mcp-tool-input).

To send custom request headers, pass `headers`, an object of header names and string values, for example `{"headers":{"Accept":"application/json"}}`. Do not include secrets in tool arguments. PostMate sends valid values unchanged, independently of response header filtering. Reserved names such as `Host` and `Content-Length`, malformed fields, and case-insensitive duplicates such as `Accept` and `accept` return `invalid_arguments` without sending a request. See the [request header rules](spec/104_spec-tool-end-to-end-read.md#request-headers) for the full list.

To attach a saved credential, set `credentialAlias` to its non-secret alias, for example `staging-api`. The endpoint must match the profile's HTTPS scheme, host, and port. Do not also supply the managed header in `headers`. Omit the alias to send no managed credential. See the [authentication contract](spec/203_spec-tool-http-authentication.md) and the [OAuth requirements](spec/400_spec-design-phase-4-advanced-http-authentication.md#oauth-20).

`http_request` does not follow redirects or manage cookies. The only automatic follow-up is one Digest read after a usable `401` challenge; both exchanges share the same timeout (30 seconds by default). It returns allowlisted header values (`Content-Type`, `Retry-After`, and `Date` by default). Turn off header visibility in the panel to omit all values for new calls, or pass `returnResponseHeaderValues: false` for a single call. `Set-Cookie` values are always omitted, as are `WWW-Authenticate` and `Authentication-Info` values on Digest calls. Results report effective limits and the header policy.

The HTTP body limit applies separately to the encoded request body and to the response body after decompression. The built-in default is 1 MiB (1,048,576 bytes). Explicitly saved limits stay unchanged and can range from 1 byte to 16 MiB; `maxResponseBodyBytes` can only lower the response limit for a single call. The [fixed MCP input budget](spec/202_spec-design-local-settings-ui.md#stable-mcp-tool-discovery) also accounts for JSON and Base64 overhead. The host may enforce a lower limit.

AI agents should omit `maxResponseBodyBytes` unless the user explicitly asks for a response limit or asks to retry after `body_limit_exceeded`. For a retry, prefer dropping an earlier lower override. If the call already used the saved ceiling, request less data (for example, with pagination) or change the saved limit in the settings panel; the tool argument cannot raise it.

### Understand an error

`code` is the API's HTTP status, or `null` if no final response headers arrived. A completed `401`, `403`, or `500` is an HTTP response: PostMate returns the status, filtered headers, and decoded body, with `error: null`. If PostMate cannot complete the call, `error.kind` identifies the failure and `error.message` explains what to check. `error.causeCode`, when available, gives the recognized Node.js code (for example, `UNABLE_TO_VERIFY_LEAF_SIGNATURE` or `ECONNREFUSED`). PostMate never forwards raw exception text; it still returns the status and filtered headers if received. See the [diagnostic codes](spec/201_spec-tool-read-only-http-requests.md#transport-and-response-diagnostics).

## Trust boundaries

- PostMate does not load application configuration from the working directory or accept it through MCP. Callers cannot replace the saved endpoint or set HTTP client-controlled headers. PostMate blocks direct `http_request` connections to registered settings panels from the same installation.
- Configure only endpoints where writes from the MCP host are acceptable. PostMate does not ask for confirmation before sending a write; a timeout, connection failure, or cancellation does not rule out a change at the endpoint.
- Only configure endpoints whose responses are intended for the MCP client. With or without an alias, `http_request` redacts known forms of all credentials in the call's settings snapshot, omits matching header names, and returns no partial body on a failed read when saved credentials are present. This does not protect against arbitrary transformations or other sensitive response data.
- `stdout` carries only MCP messages. PostMate uses fixed diagnostics on `stderr` without including raw inputs or exception details.

See the [AS-IS documentation](docs/README.md) for the architecture and technology stack, [CHANGELOG.md](CHANGELOG.md) for notable changes, and [ROADMAP.md](ROADMAP.md) for upcoming work.
