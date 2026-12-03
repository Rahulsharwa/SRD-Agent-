import "server-only";

import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { isIP } from "node:net";
import { htmlToPlainText } from "@/lib/email/htmlToText";
import { isBlockedAddress } from "@/lib/grid/runners/http";

export class WebsiteError extends Error {}
const MAX_BYTES = 512 * 1024;
const MAX_PAGES = 4;
const MAX_REDIRECTS = 3;

export function parseWebsite(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new WebsiteError("Enter a public HTTPS company website.");
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search ||
      !url.hostname.includes(".") || url.hostname.endsWith(".") || isIP(url.hostname.replace(/^\[|\]$/g, ""))) {
    throw new WebsiteError("Use a public HTTPS website without credentials, a custom port, or query parameters.");
  }
  url.hash = "";
  return url;
}

const site = (url: URL) => url.hostname.replace(/^www\./, "");

export function selectWebsiteAddress(addresses: { address: string; family: number }[]) {
  const forbidden = (address: string, family: number) => isBlockedAddress(address)
    || (family === 6 && (!/^[23][0-9a-f]{3}:/i.test(address) || /^(2002|3fff):|^2001:(?:0?:|[0-9a-f]{1,2}:|1[0-9a-f]{2}:|db8:)/i.test(address)))
    || (family === 4 && /^(192\.0\.2|192\.88\.99|198\.51\.100|203\.0\.113)\./.test(address));
  if (!addresses.length || addresses.some(({ address, family }) => forbidden(address, family))) {
    throw new WebsiteError("The website resolves to an internal or unsupported network address.");
  }
  return addresses.find((answer) => answer.family === 4) ?? addresses[0];
}

async function getPage(url: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  const addresses = await lookup(url.hostname, { all: true });
  // Only native global-unicast IPv6 is eligible, alongside public IPv4.
  // Refuse mixed public/private answers and connect to the exact checked address.
  const address = selectWebsiteAddress(addresses);
  return new Promise<{ location?: string; html?: string }>((resolve, reject) => {
    const request = get({
      hostname: address.address, servername: url.hostname, path: url.pathname, agent: false, signal,
      headers: { Host: url.host, Accept: "text/html, application/xhtml+xml", "Accept-Encoding": "identity", "User-Agent": "AgentSDR-Company-Profile/1.0" },
    }, (response) => {
      const status = response.statusCode ?? 0;
      response.on("error", reject);
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        resolve({ location: response.headers.location });
        response.destroy();
        return;
      }
      if (status < 200 || status >= 300 || !/^(text\/html|application\/xhtml\+xml)\b/i.test(response.headers["content-type"] ?? "") ||
          (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity")) {
        reject(new WebsiteError("The website must return a readable HTML page."));
        response.destroy();
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) {
          reject(new WebsiteError("The website page is too large to analyse."));
          response.destroy();
        } else {
          chunks.push(chunk);
        }
      });
      response.on("end", () => resolve({ html: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
  });
}

async function follow(start: URL, signal: AbortSignal) {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const result = await getPage(url, signal);
    if (result.html !== undefined) return { url, html: result.html };
    const next = parseWebsite(new URL(result.location!, url).href);
    if (site(next) !== site(start)) throw new WebsiteError("The company website redirects to a different domain.");
    url = next;
  }
  throw new WebsiteError("The website has too many redirects.");
}

function companyLinks(html: string, base: URL) {
  const links = new Set<string>();
  for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    try {
      const link = parseWebsite(new URL(match[1] ?? match[2] ?? match[3], base).href);
      if (link.href !== base.href && site(link) === site(base) &&
          /\/(?:about|company|products?|services?|solutions?|industries|case-studies|customers|contact)(?:[/-]|$)/i.test(link.pathname)) {
        links.add(link.href);
      }
    } catch {
      // External links, mail links, and non-page URLs provide no company evidence.
    }
    if (links.size >= MAX_PAGES - 1) break;
  }
  return [...links];
}

function pageText(html: string) {
  return htmlToPlainText(html.replace(/<!--[\s\S]*?-->/g, ""))
    .replace(/\s+/g, " ").slice(0, 9_000).trim();
}

export async function readCompanyWebsite(value: string, cancel?: AbortSignal) {
  const timeout = AbortSignal.timeout(12_000);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  const root = await follow(parseWebsite(value), signal);
  const secondary = await Promise.allSettled(companyLinks(root.html, root.url).map((href) => follow(new URL(href), signal)));
  const pages = [root, ...secondary.flatMap((item) => item.status === "fulfilled" ? [item.value] : [])];
  const unique = new Map(pages.map(({ url, html }) => [url.href, pageText(html)]));
  const sources = Array.from(unique, ([url, text]) => ({ url, text })).filter(({ text }) => text.length > 40);
  if (!sources.length) throw new WebsiteError("The website provided no readable company information.");
  return sources;
}
