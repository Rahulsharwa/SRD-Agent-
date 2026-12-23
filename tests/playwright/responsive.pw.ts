/** Pages fit every width without sideways scrolling; small tap targets are reported. */
import { PAGES } from "./routes";
import { expect, open, test } from "./fixtures";

const WIDTHS = [390, 768, 820, 1440];
// The busiest pages at every width; the rest at phone width.
const KEY = ["/", "/analytics", "/leads", "/crm", "/crm/actions", "/outreach/campaigns", "/outreach/campaigns/new", "/outreach/inbox", "/lead-discovery", "/settings", "/settings/email-connection", "/tables"];

const cases = [...KEY.flatMap((p) => WIDTHS.map((w) => [p, w] as const)), ...PAGES.filter((p) => !KEY.includes(p)).map((p) => [p, 390] as const)];

for (const [path, width] of cases) {
  test(`${path} at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page, path);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "page scrolls sideways (px)").toBeLessThanOrEqual(0);
    if (width === 390) {
      // Visible controls smaller than 24×24 with no larger hit area (CLAUDE.md: 24 px+).
      const small = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>("a[href], button, [role=button], input:not([type=hidden]), select")]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            // Hidden, off-screen (closed drawer) or inline text links (WCAG 2.5.8 exempts those).
            if (!r.width || !r.height || el.closest("[aria-hidden=true]") || r.right <= 0 || r.left >= innerWidth) return false;
            if (el.tagName === "A" && getComputedStyle(el).display === "inline") return false;
            // A checkbox or radio whose label is the larger target.
            const label = el.closest("label")?.getBoundingClientRect();
            if (label && label.width >= 24 && label.height >= 24) return false;
            const after = getComputedStyle(el, "::after");
            const inset = after.content !== "none" && after.position === "absolute";
            return !inset && (r.width < 24 || r.height < 24);
          })
          .slice(0, 5)
          .map((el) => `${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}"`),
      );
      expect.soft(small, "tap targets under 24px").toEqual([]);
    }
  });
}
