export const DISCORD_FIXTURE_BOT_TOKEN = "test-bot-token";

// RFC 8032 test vector 1. This key pair is public fixture data.
export const DISCORD_FIXTURE_PUBLIC_KEY =
  "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a";
const DISCORD_FIXTURE_PKCS8_HEX =
  "302e020100300506032b6570042204209d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";

export async function signDiscordInteraction(body: string) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const keyBytes = Uint8Array.from(DISCORD_FIXTURE_PKCS8_HEX.matchAll(/../g), ([byte]) =>
    Number.parseInt(byte, 16),
  );
  const key = await crypto.subtle.importKey("pkcs8", keyBytes, "Ed25519", false, ["sign"]);
  const signature = await crypto.subtle.sign(
    "Ed25519",
    key,
    new TextEncoder().encode(timestamp + body),
  );
  return new Request("https://sturm.test/discord", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature-ed25519": Array.from(new Uint8Array(signature), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join(""),
      "x-signature-timestamp": timestamp,
    },
    body,
  });
}
