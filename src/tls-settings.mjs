import { X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import * as tls from "node:tls";

const maxCaFileBytes = 1024 * 1024;
export const maxCaPathLength = 4096;

/** @param {string} path */
export function localCaPath(path) {
  if (path.length > maxCaPathLength || /[\x00-\x1f\x7f]/.test(path)) return false;
  // No UNC paths, device namespaces, alternate data streams or drive-relative paths.
  return process.platform === "win32" ? /^[a-z]:[\\/][^:]*$/i.test(path) : /^\/(?!\/)/.test(path);
}

function baseCertificates() {
  if (typeof tls.getCACertificates !== "function") return undefined;
  const defaults = tls.getCACertificates("default");
  const extra = tls.getCACertificates("extra");
  const baseCount = defaults.length - extra.length;
  // Node appends the launch bundle to its default roots. Remove only those
  // entries, retaining any identical roots already trusted by the platform.
  // Fail closed if the runtime does not expose this trust store (e.g. OpenSSL CA mode).
  if (baseCount <= 0 || !extra.every((pem, index) => pem === defaults[baseCount + index])) return undefined;
  return defaults.slice(0, baseCount);
}

export function canOverrideExtraCa() {
  return baseCertificates() !== undefined;
}

/** @param {string} path */
export async function caForConnection(path) {
  const base = baseCertificates();
  if (!base || !localCaPath(path)) return undefined;
  try {
    const resolved = await realpath(path);
    if (!localCaPath(resolved) || !(await stat(resolved)).isFile()) return undefined;
    const file = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size < 1 || info.size > maxCaFileBytes) return undefined;
      const buffer = Buffer.alloc(info.size + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total !== info.size) return undefined;
      const pem = buffer.toString("utf8", 0, total);
      const block = /-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----/g;
      const certs = pem.match(block);
      if (!certs || pem.replace(block, "").trim()) return undefined;
      return [...base, ...certs.map((cert) => new X509Certificate(cert).toString())];
    } finally {
      await file.close();
    }
  } catch {
    return undefined; // Never disclose file contents, paths or raw filesystem errors.
  }
}