import { describe, expect, test } from "bun:test";
import { finite, metricName, metricsAccess } from "./metrics";

const token = "a".repeat(32);

describe("metrics access", () => {
  test("the right token from inside the VCN is allowed", () => {
    expect(metricsAccess({ token, authorization: `Bearer ${token}`, viaCloudflare: false })).toBe("ok");
  });

  test("no token configured, a short one, a wrong or missing bearer: not found", () => {
    expect(metricsAccess({ token: undefined, authorization: `Bearer ${token}`, viaCloudflare: false })).toBe("not_found");
    expect(metricsAccess({ token: "short", authorization: "Bearer short", viaCloudflare: false })).toBe("not_found");
    expect(metricsAccess({ token, authorization: `Bearer ${"b".repeat(32)}`, viaCloudflare: false })).toBe("not_found");
    expect(metricsAccess({ token, authorization: null, viaCloudflare: false })).toBe("not_found");
  });

  test("anything through Cloudflare is refused even with the token", () => {
    expect(metricsAccess({ token, authorization: `Bearer ${token}`, viaCloudflare: true })).toBe("not_found");
  });
});

describe("metric values", () => {
  test("names are OCI-safe and values finite", () => {
    expect(metricName("email.stuck-send")).toBe("email_stuck_send");
    expect(finite("1.26")).toBe(1.3);
    expect(finite(null)).toBe(0);
    expect(finite(Number.NaN)).toBe(0);
  });
});
