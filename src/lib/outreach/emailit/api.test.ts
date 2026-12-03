import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readBoundedBody, sendEmailit, verifyEmailitSignature } from "./api";

describe("Emailit webhooks", () => {
  const timestamp = "1764676800";
  const now = Number(timestamp) * 1000;
  const raw = Buffer.from('[{"type":"email.received"}]');
  const secret = "fixture-only";
  const signed = new Headers({
    "X-Emailit-Timestamp": timestamp,
    "X-Emailit-Signature": createHmac("sha256", secret).update(timestamp + ".").update(raw).digest("hex"),
  });

  test("authenticates the original bytes and rejects altered or replayed payloads", () => {
    expect(verifyEmailitSignature(signed, raw, secret, now)).toBe(true);
    expect(verifyEmailitSignature(signed, Buffer.from(raw.toString() + " "), secret, now)).toBe(false);
    expect(verifyEmailitSignature(signed, raw, "wrong", now)).toBe(false);
    expect(verifyEmailitSignature(signed, raw, secret, now + 301_000)).toBe(false);
    expect(verifyEmailitSignature(new Headers(), raw, secret, now)).toBe(false);
  });

  test("bounds payload size even when no length is declared", async () => {
    await expect(readBoundedBody(new Response("payload"), 3)).rejects.toMatchObject({ status: 413 });
  });
});

test("blocks additional recipients before calling Emailit", async () => {
  await expect(sendEmailit("fixture-only", {
    from: "sales@example.test", replyTo: "reply@inbound.example.test",
    to: ["recipient@example.test"], cc: ["other@example.test"],
    subject: "Update", text: "Your update", sendId: "fixture-send",
  })).rejects.toMatchObject({ phase: "prepare" });
});
