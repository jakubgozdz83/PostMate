import { generateKeyPairSync, sign } from "node:crypto";

// Minimal DER encoding for an ephemeral, localhost-only X.509 test fixture.
function der(tag, ...parts) {
  const content = Buffer.concat(parts);
  const length = content.length;
  const size = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
}

const bytes = (...values) => Buffer.from(values);
const sequence = (...parts) => der(0x30, ...parts);
const oid = (hex) => der(0x06, Buffer.from(hex, "hex"));

export function localhostCertificate({ validFrom = "200101000000Z", validTo = "20990101000000Z" } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const algorithm = sequence(oid("2a8648ce3d040302")); // ecdsa-with-SHA256
  const localhost = Buffer.from("localhost");
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, localhost))));
  const extensions = sequence(
    sequence(oid("551d13"), der(0x01, bytes(0xff)), der(0x04, sequence(der(0x01, bytes(0xff))))), // CA:TRUE
    sequence(oid("551d11"), der(0x04, sequence(der(0x82, localhost)))), // subjectAltName: DNS localhost, no IP
  );
  const tbs = sequence(
    der(0xa0, der(0x02, bytes(2))), der(0x02, bytes(1)), algorithm, name,
    sequence(der(0x17, Buffer.from(validFrom)), der(0x18, Buffer.from(validTo))),
    name, publicKey.export({ type: "spki", format: "der" }), der(0xa3, extensions),
  );
  const certificate = sequence(tbs, algorithm, der(0x03, bytes(0), sign("sha256", tbs, privateKey)));
  const pem = certificate.toString("base64").match(/.{1,64}/g).join("\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${pem}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}