import { maxResponseHeaderNameLength, protectedResponseHeaders, responseHeaderNamePattern } from "../src/response-header-policy.js";

// Snapshot of the IANA HTTP Field Name Registry (all statuses, excluding its reserved entries):
// https://www.iana.org/assignments/http-fields/field-names.csv
const registeredNames = `
A-IM Accept Accept-Additions Accept-CH Accept-Charset Accept-Datetime Accept-Encoding Accept-Features
Accept-Language Accept-Patch Accept-Post Accept-Query Accept-Ranges Accept-Signature Access-Control
Access-Control-Allow-Credentials Access-Control-Allow-Headers Access-Control-Allow-Methods Access-Control-Allow-Origin
Access-Control-Expose-Headers Access-Control-Max-Age Access-Control-Request-Headers Access-Control-Request-Method
Activate-Storage-Access Age Allow ALPN Alt-Svc Alt-Used Alternates AMP-Cache-Transform Apply-To-Redirect-Ref
Authentication-Control Authentication-Info Authorization Available-Dictionary C-Ext C-Man C-Opt C-PEP C-PEP-Info
Cache-Control Cache-Group-Invalidation Cache-Groups Cache-Status Cal-Managed-ID CalDAV-Timezones Capsule-Protocol
CDN-Cache-Control CDN-Loop Cert-Not-After Cert-Not-Before Clear-Site-Data Client-Cert Client-Cert-Chain
CMCD-Object CMCD-Request CMCD-Session CMCD-Status CMSD-Dynamic CMSD-Static Concealed-Auth-Export
Configuration-Context Connect-UDP-Bind Connection Content-Base Content-Digest Content-Disposition Content-Encoding
Content-ID Content-Language Content-Length Content-Location Content-MD5 Content-Range Content-Script-Type
Content-Security-Policy Content-Security-Policy-Report-Only Content-Style-Type Content-Type Content-Version Cookie Cookie2
Cross-Origin-Embedder-Policy Cross-Origin-Embedder-Policy-Report-Only Cross-Origin-Opener-Policy
Cross-Origin-Opener-Policy-Report-Only Cross-Origin-Resource-Policy CTA-Common-Access-Token DASL Date DAV Default-Style
Delta-Base Deprecation Depth Derived-From Destination Detached-JWS Differential-ID Dictionary-ID Digest DPoP DPoP-Nonce
Early-Data EDIINT-Features ETag Expect Expect-CT Expires Ext Forwarded From GetProfile Hobareg Host HTTP2-Settings If If-Match
If-Modified-Since If-None-Match If-Range If-Schedule-Tag-Match If-Unmodified-Since IM Include-Referred-Token-Binding-ID
Incremental Isolation Keep-Alive Label Last-Event-ID Last-Modified Link Link-Template Location Lock-Token Man Max-Forwards
Memento-Datetime Meter Method-Check Method-Check-Expires MIME-Version Negotiate NEL No-Vary-Search OData-EntityId
OData-Isolation OData-MaxVersion OData-Version Opt Optional-WWW-Authenticate Ordering-Type Origin Origin-Agent-Cluster
OSCORE OSLC-Core-Version Overwrite P3P PEP PEP-Info Permissions-Policy PICS-Label Ping-From Ping-To Position Pragma Prefer
Preference-Applied Priority ProfileObject Protocol Protocol-Info Protocol-Query Protocol-Request Proxy-Authenticate
Proxy-Authentication-Info Proxy-Authorization Proxy-Features Proxy-Instruction Proxy-Public-Address Proxy-Status Public
Public-Key-Pins Public-Key-Pins-Report-Only Range Redirect-Ref Referer Referer-Root Referrer-Policy Refresh
Repeatability-Client-ID Repeatability-First-Sent Repeatability-Request-ID Repeatability-Result Replay-Nonce
Reporting-Endpoints Repr-Digest Retry-After Safe Schedule-Reply Schedule-Tag Sec-Fetch-Dest Sec-Fetch-Mode Sec-Fetch-Site
Sec-Fetch-Storage-Access Sec-Fetch-User Sec-GPC Sec-Purpose Sec-Token-Binding Sec-WebSocket-Accept Sec-WebSocket-Extensions
Sec-WebSocket-Key Sec-WebSocket-Protocol Sec-WebSocket-Version Security-Scheme Server Server-Timing Set-Cookie Set-Cookie2
Set-Txn SetProfile Signature Signature-Input SLUG SoapAction Status-URI Strict-Transport-Security Sunset Surrogate-Capability
Surrogate-Control TCN TE Timeout Timing-Allow-Origin Topic Traceparent Tracestate Trailer Transfer-Encoding TTL Unencoded-Digest
Upgrade Urgency URI Use-As-Dictionary User-Agent Variant-Vary Vary Via Want-Content-Digest Want-Digest Want-Repr-Digest
Want-Unencoded-Digest Warning WWW-Authenticate X-Content-Type-Options X-Frame-Options`;

const commonExtensions = `
RateLimit RateLimit-Policy X-Cache X-Cache-Hits X-Correlation-ID X-Powered-By X-RateLimit-Limit X-RateLimit-Remaining
X-RateLimit-Reset X-Request-ID X-Robots-Tag X-XSS-Protection`;

const normalized = (name: string) => name.trim().toLowerCase();
const isValid = (name: string) => name.length <= maxResponseHeaderNameLength && responseHeaderNamePattern.test(normalized(name));
const options = `${registeredNames} ${commonExtensions}`.trim().split(/\s+/)
  .filter(name => isValid(name) && !protectedResponseHeaders.has(normalized(name)))
  .sort((a, b) => a.localeCompare(b, "en"));
type Option = { name: string; label: string };

export function headerSuggestions(value: string, alreadyUsed: string[]) {
  const query = normalized(value);
  const used = new Set(alreadyUsed.map(normalized));
  const prefix: Option[] = [], other: Option[] = [];
  for (const label of options) {
    const name = normalized(label);
    if (used.has(name) || !name.includes(query)) continue;
    (name.startsWith(query) ? prefix : other).push({ name, label });
  }
  const matches = [...prefix, ...other];
  if (isValid(value) && !used.has(query) && !protectedResponseHeaders.has(query) && !matches.some(({ name }) => name === query)) {
    matches.push({ name: query, label: `Use custom header: ${value.trim()}` });
  }
  return matches;
}

export function headerListIssue(names: string[]) {
  const used = new Set<string>();
  for (const [index, name] of names.entries()) {
    const key = normalized(name);
    if (!key) return { index, message: "Choose or enter a header name, or remove this row." };
    if (!isValid(name)) return { index, message: "Enter one valid HTTP header name without spaces, commas, colons, or wildcards." };
    if (protectedResponseHeaders.has(key)) return { index, message: "This header is protected and its values cannot be shown." };
    if (used.has(key)) return { index, message: "This header is already in the list. Choose another or remove this row." };
    used.add(key);
  }
}