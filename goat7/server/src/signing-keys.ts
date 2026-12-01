/**
 * Generación y verificación de pares de claves ECDSA P-256 (SECP256R1) para:
 *   1. Firma de órdenes de pago (`ORDER_SIGNING_KEY` -> `SILVER_ORDER_PUBKEY`)
 *   2. Firma de manifiestos de actualización (`UPDATE_SIGNING_KEY` -> `SILVER_UPDATE_PUBKEY`)
 *
 * Ambos contratos usan ECDSA P-256 + SHA-256 (DER en base64), compartidos con el agente Python
 * (`order_signature.py` y `updater.py`). Las claves se codifican como PEM en base64 de una sola
 * línea para convivir limpiamente con systemd EnvironmentFile y variables de entorno de Windows.
 */

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";

export interface SigningKeyPair {
  privatePem: string;
  publicPem: string;
  privateB64: string;
  publicB64: string;
}

export interface AllSigningKeys {
  order: SigningKeyPair;
  update: SigningKeyPair;
}

export function decodePemOrBase64(raw: string): string {
  const value = raw.trim().replace(/\\n/g, "\n");
  if (!value) throw new Error("clave PEM vacía");
  if (value.startsWith("-----BEGIN")) return value;
  const decoded = Buffer.from(value, "base64").toString("utf8").trim();
  if (!decoded.startsWith("-----BEGIN")) {
    throw new Error("la clave no es PEM ni base64 de PEM válido");
  }
  return decoded;
}

export function generateP256KeyPair(): SigningKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  return {
    privatePem: privateKey,
    publicPem: publicKey,
    privateB64: Buffer.from(privateKey, "utf8").toString("base64"),
    publicB64: Buffer.from(publicKey, "utf8").toString("base64"),
  };
}

export function generateAllSigningKeys(): AllSigningKeys {
  return {
    order: generateP256KeyPair(),
    update: generateP256KeyPair(),
  };
}

export function signP256(payload: string | Buffer, privateKeyRaw: string): string {
  const key = createPrivateKey(decodePemOrBase64(privateKeyRaw));
  if (key.asymmetricKeyType !== "ec") {
    throw new Error("la clave privada debe ser EC P-256");
  }
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return sign("sha256", data, key).toString("base64");
}

export function verifyP256(
  payload: string | Buffer,
  signatureB64: string,
  publicKeyRaw: string,
): boolean {
  try {
    const key = createPublicKey(decodePemOrBase64(publicKeyRaw));
    if (key.asymmetricKeyType !== "ec") return false;
    const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
    return verify("sha256", data, key, Buffer.from(signatureB64.trim(), "base64"));
  } catch {
    return false;
  }
}
