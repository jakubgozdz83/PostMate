import { constants as zlibConstants } from "node:zlib";

const dnsCodes = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_FAIL", "ENODATA"]);
const unreachableCodes = new Set(["EHOSTUNREACH", "EHOSTDOWN", "ENETUNREACH", "ENETDOWN"]);
const untrustedCodes = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "CERT_UNTRUSTED", "CERT_REJECTED",
]);
const invalidCertificateCodes = new Set([
  "CERT_REVOKED", "CERT_SIGNATURE_FAILURE", "INVALID_CA", "INVALID_PURPOSE", "PATH_LENGTH_EXCEEDED",
]);
const brotliErrorPrefix = "BROTLI_DECODER_ERROR_";
const decompressionCodes = new Set([
  "Z_DATA_ERROR", "Z_BUF_ERROR", "Z_NEED_DICT",
  ...Object.keys(zlibConstants).filter((name) => name.startsWith(brotliErrorPrefix))
    .map((name) => `ERR__ERROR_${name.slice(brotliErrorPrefix.length)}`),
]);
const otherCodes = new Set([
  "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EPROTO", "EPIPE", "ETIMEDOUT",
  "ERR_STREAM_PREMATURE_CLOSE", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SSL_WRONG_VERSION_NUMBER", "ERR_SSL_PACKET_LENGTH_TOO_LONG",
  "ERR_SSL_UNSUPPORTED_PROTOCOL", "ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
  "ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED", "ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE",
  "HPE_INVALID_CONSTANT", "HPE_INVALID_VERSION", "HPE_INVALID_STATUS", "HPE_INVALID_HEADER_TOKEN",
  "HPE_INVALID_CONTENT_LENGTH", "HPE_UNEXPECTED_CONTENT_LENGTH", "HPE_INVALID_CHUNK_SIZE",
  "HPE_HEADER_OVERFLOW", "HPE_INVALID_EOF_STATE", "HPE_UNEXPECTED_SPACE",
]);

const fallbackKinds = Object.freeze({
  connect: "connection_failed",
  tls: "tls_handshake_failed",
  exchange: "http_exchange_failed",
  read: "response_read_failed",
});

/**
 * @template {string} Kind
 * @param {Kind} kind
 * @param {string} [causeCode]
 */
function diagnostic(kind, causeCode) {
  return { kind, causeCode };
}

/**
 * @param {keyof typeof fallbackKinds} phase
 * @param {unknown} error
 */
export function transportFailure(phase, error) {
  const code = error !== null && typeof error === "object" && "code" in error &&
    typeof error.code === "string" ? error.code : "";
  // Only fixed, allowlisted codes leave the transport. Never forward exception text or fields.
  if (phase === "tls") {
    if (untrustedCodes.has(code)) return diagnostic("tls_certificate_untrusted", code);
    if (invalidCertificateCodes.has(code)) return diagnostic("tls_certificate_invalid", code);
    if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return diagnostic("tls_hostname_mismatch", code);
    if (code === "CERT_HAS_EXPIRED") return diagnostic("tls_certificate_expired", code);
    if (code === "CERT_NOT_YET_VALID") return diagnostic("tls_certificate_not_yet_valid", code);
  }
  if (phase === "connect") {
    if (dnsCodes.has(code)) return diagnostic("dns_lookup_failed", code);
    if (code === "ECONNREFUSED") return diagnostic("connection_refused", code);
    if (unreachableCodes.has(code)) return diagnostic("connection_unreachable", code);
  }
  if (phase === "read" && decompressionCodes.has(code)) {
    return diagnostic("response_decompression_failed", code);
  }
  return diagnostic(fallbackKinds[phase], otherCodes.has(code) ? code : undefined);
}