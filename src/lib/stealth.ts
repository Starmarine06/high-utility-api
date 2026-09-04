// $0 stealth fetch — pretends to be a real Chrome user.
// No browser binary, no extra deps. Works on Cloudflare Workers Free Tier.
// Mimics got-scraping / header-generator: rotated UAs, proper sec-ch-ua, cookies.

const UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
];

function pickUa(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return UAS[Math.abs(h) % UAS.length];
}

function chromeVersion(ua: string): string {
  const m = ua.match(/Chrome\/(\d+)\./);
  return m ? m[1] : "122";
}

export function stealthHeaders(url: string, ua?: string): Record<string, string> {
  const u = ua ?? pickUa(url);
  const ver = chromeVersion(u);
  const secChUa = `"Chromium";v="${ver}", "Not(A:Brand";v="24", "Google Chrome";v="${ver}"`;
  return {
    "user-agent": u,
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "accept-language": "en-US,en;q=0.9",
    "accept-encoding": "gzip",
    "cache-control": "no-cache",
    pragma: "no-cache",
    "sec-ch-ua": secChUa,
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "document",
    "sec-fetch-mode": "navigate",
    "sec-fetch-site": "none",
    "sec-fetch-user": "?1",
    "upgrade-insecure-requests": "1",
  };
}

export interface StealthResult {
  res: Response;
  html: string;
  finalUrl: string;
  redirects: number;
}

/**
 * Stealth fetch with cookie jar + Googlebot fallback.
 * Follows redirects manually to preserve cookies, then returns html.
 */
export async function stealthFetch(
  inputUrl: string,
  signal: AbortSignal,
  opts: { maxRedirects?: number; ua?: string } = {},
): Promise<StealthResult> {
  const maxRedirects = opts.maxRedirects ?? 5;
  let url = inputUrl;
  let cookies: string[] = [];
  let lastRes: Response | null = null;
  let redirects = 0;

  for (let i = 0; i <= maxRedirects; i++) {
    const headers: Record<string, string> = stealthHeaders(url, opts.ua);
    if (cookies.length) headers["cookie"] = cookies.join("; ");

    const res = await fetch(url, {
      redirect: "manual",
      signal,
      headers,
    });

    // Collect cookies
    const setCookie = res.headers.get("set-cookie");
    if (setCookie) {
      // naive: split on comma not in expires
      const parts = setCookie.split(/,(?=[^;]+=[^;]+)/);
      for (const p of parts) {
        const kv = p.split(";")[0].trim();
        if (kv) cookies.push(kv);
      }
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) {
        lastRes = res;
        break;
      }
      url = new URL(loc, url).toString();
      redirects++;
      lastRes = res;
      continue;
    }

    // If blocked, retry once with Googlebot UA
    if ((res.status === 403 || res.status === 429) && !opts.ua) {
      const retry = await fetch(url, {
        redirect: "follow",
        signal,
        headers: {
          ...stealthHeaders(url, "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"),
          ...(cookies.length ? { cookie: cookies.join("; ") } : {}),
        },
      });
      if (retry.ok) {
        const html = await retry.text();
        return { res: retry, html, finalUrl: retry.url || url, redirects };
      }
    }

    lastRes = res;
    break;
  }

  if (!lastRes) throw new Error("fetch_failed");

  // Follow final non-redirect fetch if we stopped on manual
  if (lastRes.status >= 300 && lastRes.status < 400) {
    const final = await fetch(url, { redirect: "follow", signal, headers: stealthHeaders(url, opts.ua) });
    const html = await final.text();
    return { res: final, html, finalUrl: final.url || url, redirects };
  }

  const html = await lastRes.text();
  return { res: lastRes, html, finalUrl: lastRes.url || url, redirects };
}
