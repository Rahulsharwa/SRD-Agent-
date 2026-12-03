import { createHmac, timingSafeEqual } from "node:crypto";

export function validCalendlySignature(header: string, bytes: Uint8Array, secret: string, now = Date.now()) {
  const parts = new URLSearchParams(header.replaceAll(",", "&"));
  const time = parts.get("t") ?? "";
  const signature = parts.get("v1") ?? "";
  if (!secret || !/^\d{10}$/.test(time) || !/^[0-9a-f]{64}$/i.test(signature) || Math.abs(now / 1000 - Number(time)) > 300) return false;
  return timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha256", secret).update(time + ".").update(bytes).digest());
}
