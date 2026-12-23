import { describe, expect, test } from "bun:test";
import * as pageStaticInfo from "next/dist/build/analysis/get-page-static-info";
import { getMiddlewareRouteMatcher } from "next/dist/shared/lib/router/utils/middleware-route-matcher";
import { config } from "./proxy";

// Exported by the module, though not by its type declarations.
const { getMiddlewareMatchers } = pageStaticInfo as unknown as {
  getMiddlewareMatchers: (matcher: unknown, nextConfig: unknown) => Parameters<typeof getMiddlewareRouteMatcher>[0];
};

/** The matcher compiled the way Next.js compiles it. What it leaves out never reaches the proxy. */
const matches = getMiddlewareRouteMatcher(getMiddlewareMatchers(config.matcher, {}));
const runsProxy = (pathname: string) => matches(pathname, { headers: {} } as never, {});

describe("proxy matcher", () => {
  test("pages and API routes go through it", () => {
    for (const pathname of ["/", "/settings", "/api/crm/conversations", "/api/v1/campaigns"]) {
      expect(runsProxy(pathname)).toBe(true);
    }
  });

  test("static files skip it", () => {
    expect(runsProxy("/logo.png")).toBe(false);
    expect(runsProxy("/_next/static/chunks/app.js")).toBe(false);
  });
});
