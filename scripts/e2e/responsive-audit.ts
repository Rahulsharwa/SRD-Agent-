/**
 * Responsive audit: opens each page in headless Chrome (DevTools protocol, no
 * extra dependency) at the supported widths and reports horizontal overflow —
 * the document or the app's page scroller wider than the screen, and the
 * outermost elements that stick out past the right edge (inside a container
 * that does not scroll sideways on purpose, like a table wrapper).
 *
 *   BASE_URL=http://localhost:3000 SESSION_COOKIE=<better-auth.session_token value> \
 *   bun run scripts/e2e/responsive-audit.ts [paths file] [--shots dir] [--widths 375,768]
 *
 * The paths file holds one path per line (# comments allowed). Read-only: it
 * only loads pages; it never clicks anything.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const host = new URL(BASE_URL).hostname;
if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) throw new Error("responsive-audit runs against a local server only");

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const shotsDir = flag("--shots");
const widths = (flag("--widths") ?? "320,375,390,430,768,1024,1280,1440,1920,2560").split(",").map(Number);
const shotWidths = new Set((flag("--shot-widths") ?? "375,768,1440").split(",").map(Number));
const pathsFile = args[0];
const paths = pathsFile
  ? readFileSync(pathsFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  : ["/"];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = Number(process.env.CDP_PORT ?? 9333);
const chrome = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=/tmp/responsive-audit-chrome-${process.pid}`,
  "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "about:blank",
], { stdio: "ignore" });

async function wsUrl(): Promise<string> {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      return ((await res.json()) as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl;
    } catch {
      await Bun.sleep(200);
    }
  }
  throw new Error("Chrome did not start");
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
const ws = new WebSocket(await wsUrl());
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let seq = 0;
const pending = new Map<number, Pending>();
const listeners: Array<(m: { method: string; sessionId?: string; params: unknown }) => void> = [];
ws.addEventListener("message", (ev) => {
  const msg = JSON.parse(String(ev.data));
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)!;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  } else if (msg.method) listeners.forEach((l) => l(msg));
});
function send<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params, sessionId }));
  return new Promise((resolve, reject) => pending.set(id, { resolve: resolve as (v: unknown) => void, reject }));
}

const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
const s = (method: string, params: object = {}) => send(method, params, sessionId);
await s("Page.enable");
await s("Runtime.enable");
const cookie = process.env.SESSION_COOKIE;
if (cookie) {
  await s("Network.setCookie", { name: "better-auth.session_token", value: cookie, url: BASE_URL, httpOnly: true });
}

function waitForLoad(timeoutMs = 60_000) {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    const l = (m: { method: string; sessionId?: string }) => {
      if (m.method === "Page.loadEventFired" && m.sessionId === sessionId) {
        clearTimeout(t);
        listeners.splice(listeners.indexOf(l), 1);
        resolve();
      }
    };
    listeners.push(l);
  });
}

/** Runs in the page: overflow facts at the current width. */
const PROBE = `(() => {
  const DEBUG_ALL = ${process.env.AUDIT_ALL === "1"};
  const vw = window.innerWidth;
  const doc = document.documentElement.scrollWidth - vw;
  const main = document.querySelector('[data-app-scroller]') || document.querySelector('.relative.min-h-0.min-w-0.flex-1.overflow-y-auto');
  const mainOver = main ? main.scrollWidth - main.clientWidth : 0;
  const clipsX = (el) => { const v = getComputedStyle(el).overflowX; return v === 'auto' || v === 'scroll' || v === 'hidden' || v === 'clip'; };
  const describe = (el) => {
    const cls = typeof el.className === 'string' ? el.className.split(/\\s+/).slice(0, 6).join('.') : '';
    const txt = (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
    const r = el.getBoundingClientRect();
    return el.tagName.toLowerCase() + (cls ? '.' + cls : '') + ' ' + getComputedStyle(el).position.slice(0,3) + ' w=' + Math.round(r.width) + ' right=' + Math.round(r.right) + (txt ? ' "' + txt + '"' : '');
  };
  const offenders = [];
  const candidates = [];
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    // Content spilling out of a box that does not clip it (long words, nowrap text) counts by where it ends.
    const spill = getComputedStyle(el).overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 ? r.left + el.scrollWidth : 0;
    if (r.width === 0 || (r.height === 0 && !DEBUG_ALL) || Math.max(r.right, spill) <= vw + 1) continue;
    const cs = getComputedStyle(el);
    if (cs.position === 'fixed' || (cs.visibility === 'hidden' && !DEBUG_ALL)) continue;
    // An overflow box clips an absolutely positioned descendant only if it is
    // (or contains) that descendant's containing block — a positioned box.
    let p = el.parentElement, scrolled = false;
    let escaping = cs.position === 'absolute';
    while (p && p !== document.body) {
      const pos = getComputedStyle(p).position;
      if (clipsX(p) && p !== main && (!escaping || pos !== 'static')) { scrolled = p; break; }
      if (p === main) break;
      if (pos !== 'static') escaping = pos === 'absolute';
      p = p.parentElement;
    }
    if (scrolled && !DEBUG_ALL) continue;
    candidates.push({ el, spill, scrolled });
  }
  // A box that sticks out is reported unless a box above it sticks out too; a
  // box whose content only spills is reported when nothing inside it is flagged.
  const live = candidates.filter((c) => !c.scrolled);
  const boxes = new Set(live.filter((c) => c.el.getBoundingClientRect().right > vw + 1).map((c) => c.el));
  for (const { el, spill, scrolled } of DEBUG_ALL ? candidates : live) {
    const isBox = boxes.has(el);
    if (isBox) {
      let a = el.parentElement, covered = false;
      while (a && a !== document.body) { if (boxes.has(a)) { covered = true; break; } a = a.parentElement; }
      if (covered) continue;
    } else if (live.some((o) => o.el !== el && el.contains(o.el))) continue;
    offenders.push((isBox ? '' : 'SPILL→' + Math.round(spill) + ' ') + describe(el) + (scrolled ? '  ⊂ ' + describe(scrolled) : ''));
  }
  if (DEBUG_ALL && main) {
    const reach = (el) => { const r = el.getBoundingClientRect(); return clipsX(el) ? r.right : Math.max(r.right, r.left + el.scrollWidth); };
    let cur = main, path = [];
    for (let i = 0; i < 40; i++) {
      const kids = [...cur.children];
      if (!kids.length) break;
      const best = kids.reduce((a, b) => reach(b) > reach(a) ? b : a);
      if (reach(best) <= vw + 1) break;
      path.push(describe(best) + ' reach=' + Math.round(reach(best)) + ' pos=' + getComputedStyle(best).position);
      cur = best;
    }
    offenders.unshift(...path.slice(-5));
  }
  if (DEBUG_ALL && main) offenders.unshift('MAIN ' + describe(main) + ' sw=' + main.scrollWidth + ' cw=' + main.clientWidth);
  return { doc, mainOver, offenders: offenders.slice(0, DEBUG_ALL ? 12 : 6) };
})()`;

/** Runs in the page at a phone width: visible controls smaller than 24×24 (WCAG 2.2 target size), by kind. */
const TARGETS = `(() => {
  const out = [];
  const all = [];
  for (const el of document.querySelectorAll('a[href], button, [role=button], [role=tab], [role=checkbox], [role=switch], input:not([type=hidden]), select, summary')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight * 3) continue;
    if (el.closest('[aria-hidden=true], .sr-only')) continue;
    // A target inside running text is exempt (WCAG 2.5.8 inline exception).
    if (el.tagName === 'A' && getComputedStyle(el).display === 'inline') continue;
    // An absolutely positioned ::before/::after with negative insets widens the hit area.
    let w = r.width, h = r.height;
    for (const which of ['::before', '::after']) {
      const a = getComputedStyle(el, which);
      if (a.content === 'none' || a.position !== 'absolute') continue;
      const n = (v) => parseFloat(v) || 0;
      w = Math.max(w, r.width - n(a.left) - n(a.right));
      h = Math.max(h, r.height - n(a.top) - n(a.bottom));
    }
    // A checkbox or radio inside (or named by) a label is tapped through the label.
    const labelEl = el.closest('label') || (el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : null);
    if (labelEl) { const lr = labelEl.getBoundingClientRect(); w = Math.max(w, lr.width); h = Math.max(h, lr.height); }
    if (w >= 24 && h >= 24) { all.push({ el, r, small: false }); continue; }
    all.push({ el, r, w, h, small: true });
  }
  // WCAG 2.5.8 spacing exception: an undersized target passes when a 24px
  // circle on its centre touches no other target and no other such circle.
  const centre = (r) => [r.left + r.width / 2, r.top + r.height / 2];
  const circleHitsRect = (c, r) => {
    const dx = Math.max(r.left - c[0], 0, c[0] - r.right), dy = Math.max(r.top - c[1], 0, c[1] - r.bottom);
    return dx * dx + dy * dy < 144;
  };
  for (const t of all) {
    if (!t.small) continue;
    const c = centre(t.r);
    const crowded = all.some((o) => o !== t && !o.el.contains(t.el) && !t.el.contains(o.el) && (
      circleHitsRect(c, o.r) || (o.small && Math.hypot(c[0] - centre(o.r)[0], c[1] - centre(o.r)[1]) < 24)));
    if (!crowded) continue;
    const el = t.el;
    const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('title') || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 30);
    out.push(Math.round(t.w) + 'x' + Math.round(t.h) + ' ' + el.tagName.toLowerCase() + ' "' + label + '"');
  }
  return out;
})()`;
const checkTargets = process.env.AUDIT_TARGETS === "1";

type Probe = { doc: number; mainOver: number; offenders: string[] };
const results: Array<{ path: string; width: number; status: string; probe?: Probe }> = [];

for (const path of paths) {
  await s("Emulation.setDeviceMetricsOverride", { width: widths[0], height: 900, deviceScaleFactor: 1, mobile: widths[0] < 768 });
  const load = waitForLoad();
  await s("Page.navigate", { url: BASE_URL + path });
  await load;
  await Bun.sleep(2500);
  const finalUrl = ((await s("Runtime.evaluate", { expression: "location.pathname", returnByValue: true })) as { result: { value: string } }).result.value;
  for (const width of widths) {
    await s("Emulation.setDeviceMetricsOverride", { width, height: width < 768 ? 800 : 900, deviceScaleFactor: 1, mobile: width < 768 });
    await Bun.sleep(450);
    let probe: Probe | undefined;
    for (let attempt = 0; attempt < 3 && !probe; attempt++) {
      const r = (await s("Runtime.evaluate", { expression: PROBE, returnByValue: true })) as { result: { value?: Probe } };
      probe = r.result.value;
      if (!probe) await Bun.sleep(1000);
    }
    if (!probe) {
      results.push({ path, width, status: "PROBE FAILED" });
      continue;
    }
    const bad = probe.doc > 1 || probe.mainOver > 1 || probe.offenders.length > 0;
    results.push({ path, width, status: bad ? "OVERFLOW" : "ok", probe });
    if (checkTargets && width === 375) {
      const t = (await s("Runtime.evaluate", { expression: TARGETS, returnByValue: true })) as { result: { value?: string[] }; exceptionDetails?: { exception?: { description?: string } } };
      if (!t.result.value) console.log(`  target check failed on ${path}: ${t.exceptionDetails?.exception?.description ?? "no result"}`);
      else if (t.result.value.length) console.log(`  small targets at 375 on ${path}: ${t.result.value.length}\n${t.result.value.slice(0, 8).map((x) => `      ${x}`).join("\n")}`);
    }
    if (shotsDir && shotWidths.has(width)) {
      const shot = (await s("Page.captureScreenshot", { format: "png" })) as { data: string };
      const name = `${path.replace(/[/?=&]+/g, "_").replace(/^_/, "") || "root"}_${width}.png`;
      writeFileSync(`${shotsDir}/${name}`, Buffer.from(shot.data, "base64"));
    }
  }
  const bads = results.filter((r) => r.path === path && r.status !== "ok");
  console.log(`${bads.length ? "✗" : "✓"} ${path}${finalUrl !== path.split("?")[0] ? ` (→ ${finalUrl})` : ""}${bads.length ? `  overflow at ${bads.map((b) => b.width).join(",")}` : ""}`);
  for (const b of bads.slice(0, 3)) {
    if (!b.probe) { console.log(`    ${b.width}px ${b.status}`); continue; }
    console.log(`    ${b.width}px doc+${b.probe.doc} main+${b.probe.mainOver}`);
    for (const o of b.probe.offenders.slice(0, 4)) console.log(`      ${o}`);
  }
}

const failed = new Set(results.filter((r) => r.status !== "ok").map((r) => r.path));
console.log(`\n${paths.length - failed.size}/${paths.length} pages clean at ${widths.join(", ")}`);
ws.close();
chrome.kill();
process.exit(0);
