import { describe, expect, test } from "bun:test";
import { outboundTestMode, testModeRefusal, testRecipientAllowed } from "./testMode";

describe("outboundTestMode", () => {
  test("is on outside production and off in production by default", () => {
    expect(outboundTestMode({ NODE_ENV: "development" }).on).toBe(true);
    expect(outboundTestMode({ NODE_ENV: "test" }).on).toBe(true);
    expect(outboundTestMode({ NODE_ENV: "production" }).on).toBe(false);
  });
  test("an explicit flag wins either way", () => {
    expect(outboundTestMode({ NODE_ENV: "production", OUTBOUND_TEST_MODE: "true" }).on).toBe(true);
    expect(outboundTestMode({ NODE_ENV: "development", OUTBOUND_TEST_MODE: "false" }).on).toBe(false);
  });
});

describe("testRecipientAllowed", () => {
  const mode = outboundTestMode({ NODE_ENV: "development", OUTBOUND_TEST_RECIPIENTS: "me@example.com, @agentsdr.com" });
  test("allows listed addresses and domains only", () => {
    expect(testRecipientAllowed("Me@Example.com", mode)).toBe(true);
    expect(testRecipientAllowed("anyone@agentsdr.com", mode)).toBe(true);
    expect(testRecipientAllowed("someone@example.com", mode)).toBe(false);
    expect(testRecipientAllowed("x@sub.agentsdr.com", mode)).toBe(false);
  });
  test("an empty list allows nobody but reserved test domains; off allows everybody", () => {
    expect(testRecipientAllowed("me@customer.com", outboundTestMode({ NODE_ENV: "development" }))).toBe(false);
    expect(testRecipientAllowed("lead@fabrikam.test", outboundTestMode({ NODE_ENV: "development" }))).toBe(true);
    expect(testRecipientAllowed("me@example.com", outboundTestMode({ NODE_ENV: "development" }))).toBe(false);
    expect(testRecipientAllowed("me@mail.example", outboundTestMode({ NODE_ENV: "development" }))).toBe(true);
    expect(testRecipientAllowed("me@example.com", outboundTestMode({ NODE_ENV: "production" }))).toBe(true);
  });
  test("testModeRefusal names how many were refused", () => {
    expect(testModeRefusal(["me@example.com"], mode)).toBeNull();
    expect(testModeRefusal(["a@b.com", "c@d.com"], mode)).toContain("2 recipients");
    expect(testModeRefusal(["a@b.test"], mode)).toBeNull();
  });
});
