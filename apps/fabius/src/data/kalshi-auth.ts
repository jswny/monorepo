import { createPrivateKey } from "node:crypto";

export type KalshiCredentials = {
  apiKeyId: string;
  privateKeyPem: string;
};

export async function kalshiSigner(
  credentials: KalshiCredentials,
): Promise<(path: string) => Promise<Headers>> {
  if (!credentials.apiKeyId?.trim() || !credentials.privateKeyPem?.trim()) {
    throw new Error("Kalshi API key ID and private key are required");
  }
  const key = createPrivateKey(credentials.privateKeyPem);
  if (key.asymmetricKeyType !== "rsa" && key.asymmetricKeyType !== "ed25519") {
    throw new Error("Kalshi private key must be RSA or Ed25519");
  }
  const ed25519 = key.asymmetricKeyType === "ed25519";
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(key.export({ format: "der", type: "pkcs8" })),
    ed25519 ? { name: "Ed25519" } : { name: "RSA-PSS", hash: "SHA-256" },
    false,
    ["sign"],
  );

  return async (path) => {
    const timestamp = String(Date.now());
    const message = new TextEncoder().encode(`${timestamp}GET${path.split("?", 1)[0]}`);
    const signature = await crypto.subtle.sign(
      ed25519 ? "Ed25519" : { name: "RSA-PSS", saltLength: 32 },
      cryptoKey,
      message,
    );
    return new Headers({
      "KALSHI-ACCESS-KEY": credentials.apiKeyId,
      "KALSHI-ACCESS-TIMESTAMP": timestamp,
      "KALSHI-ACCESS-SIGNATURE": Buffer.from(signature).toString("base64"),
    });
  };
}
