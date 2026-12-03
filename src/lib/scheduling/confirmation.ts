import { createHmac, timingSafeEqual } from "node:crypto";

const lifetime = 48 * 3600;

export function confirmationToken(secret: string, org: string, proposal: string, now = Date.now()) {
  const expires = Math.floor(now / 1000) + lifetime;
  const signature = createHmac("sha256", secret).update(`${org}:${proposal}:${expires}`).digest("hex");
  return `${expires}.${signature}`;
}

export function validConfirmationToken(secret: string, org: string, proposal: string, token: string, now = Date.now()) {
  const [expiry, signature] = token.split(".");
  const expires = Number(expiry);
  if (!secret || !/^\d{10}\.[0-9a-f]{64}$/.test(token) || expires <= Math.floor(now / 1000)
    || expires > Math.floor(now / 1000) + lifetime) return false;
  const expected = createHmac("sha256", secret).update(`${org}:${proposal}:${expires}`).digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}
