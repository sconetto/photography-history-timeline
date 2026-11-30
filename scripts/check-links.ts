/**
 * pnpm links — fetch every external URL in src/content and fail on any that does not load.
 * Wikipedia article names in `wiki:` fields are checked too. Archive.org and Gutenberg pages
 * print their <title> so a human can confirm they are the right item, not a placeholder.
 * A translation's `wiki:` names an article on that language's Wikipedia (src/content/i18n/pt-br/… → pt.wikipedia.org).
 * Wikipedia articles are checked in batches through the MediaWiki API (one request per 50 titles),
 * because fetching each page trips Wikipedia's rate limit (HTTP 429).
 * Pages behind a bot firewall (Cloudflare, AWS WAF) that refuses scripts are listed to verify by hand, not failed.
 * Links that fail are checked once more after a pause; only those that fail twice fail the run. A site that cannot be
 * reached at all, even then, is an outage there, not a broken link, and is listed to verify later.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { blocked } from '../src/lib/blocklist.ts';

const ROOT = path.resolve(import.meta.dirname, '..', 'src', 'content');
const CONCURRENCY = 8;
const TIMEOUT = 30_000;
/** Wait before checking the failed links a second time. */
const PAUSE = 30_000;
// Wikipedia asks automated clients for a descriptive user agent with a way to reach the operator.
const UA = 'photography-through-time-linkcheck/1.1 (+https://github.com/sconetto/photography-history-timeline)';
/** Sites that refuse all automated requests (403 even to a browser user agent). Listed for a manual check; never a failure. */
const MANUAL = ['loc.gov'];
/**
 * Errors that mean the server could not be reached at all (the connection timed out, was refused or was dropped,
 * or DNS failed for now). After the second try they are listed to verify later, like a site down for maintenance.
 * A domain that no longer exists (ENOTFOUND) is not here: that link has rotted.
 */
const UNREACHABLE = ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EAI_AGAIN'];
const PLACEHOLDER = /(item not available|page not found|this item is no longer available|no results found)/i;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = path.join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.(mdx?|ya?ml)$/.test(f) ? [p] : [];
  });
}

const where = new Map<string, Set<string>>();
const add = (url: string, file: string) => {
  let u = url.replace(/[\].,;'"]+$/, '');
  // drop a trailing ")" only when it closes something outside the URL, keeping Flash_(photography)
  while (u.endsWith(')') && (u.match(/\(/g)?.length ?? 0) < (u.match(/\)/g)?.length ?? 0)) u = u.slice(0, -1).replace(/[.,;]+$/, '');
  if (!where.has(u)) where.set(u, new Set());
  where.get(u)!.add(path.relative(ROOT, file));
};
for (const f of files(ROOT)) {
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>`]+/g)) add(m[0], f);
  const wiki = /^wiki:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(text);
  const lang = /(?:^|[\\/])i18n[\\/]([a-z]+)(?:-[a-z]+)?[\\/]/.exec(path.relative(ROOT, f))?.[1] ?? 'en';
  if (wiki) add(`https://${lang}.wikipedia.org/wiki/${wiki[1]}`, f);
}

type Result = { url: string; ok: boolean; note: string; manual?: boolean; unreachable?: boolean };

/**
 * fetch with retries on 429/503, honouring Retry-After (capped), with a timeout per attempt. A timeout or a failed
 * connection is retried once: slow shop sites (e.g. harmantechnology.com, ~12 s through its store redirects)
 * sometimes time out, and a connection sometimes stalls (exaktacircle.org once took over 10 s to connect).
 */
async function get(url: string, tries = 4, glitches = 1): Promise<Response> {
  for (let i = 0; ; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
    try {
      const res = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'user-agent': UA, accept: 'text/html,application/json,*/*' } });
      if ((res.status === 429 || res.status === 503) && i < tries - 1) {
        await res.body?.cancel();
        const wait = Math.min(Number(res.headers.get('retry-after')) || 2 ** i * 2, 30);
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      return res;
    } catch (e) {
      if (glitches-- > 0) continue;
      throw ctrl.signal.aborted ? new Error('timeout') : e;
    } finally {
      clearTimeout(timer);
    }
  }
}

const WIKI = /^https:\/\/([a-z]+)\.wikipedia\.org\/wiki\/(.+)$/;
/** Check Wikipedia articles 50 at a time per language. Redirects and normalised titles count as found. */
async function checkWikipedia(all: string[]): Promise<Result[]> {
  const out: Result[] = [];
  const hosts = [...new Set(all.map((u) => WIKI.exec(u)![1]))];
  for (const host of hosts) out.push(...(await checkWikiHost(host, all.filter((u) => WIKI.exec(u)![1] === host))));
  return out;
}
async function checkWikiHost(host: string, list: string[]): Promise<Result[]> {
  const out: Result[] = [];
  const title = (u: string) => decodeURIComponent(WIKI.exec(u)![2].split('#')[0]).replace(/_/g, ' ');
  for (let i = 0; i < list.length; i += 50) {
    const batch = list.slice(i, i + 50);
    const api = `https://${host}.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&redirects=1&titles=${encodeURIComponent(batch.map(title).join('|'))}`;
    try {
      const res = await get(api);
      if (!res.ok) { for (const url of batch) out.push({ url, ok: false, note: `Wikipedia API HTTP ${res.status}` }); continue; }
      const q = (await res.json()).query as { normalized?: { from: string; to: string }[]; redirects?: { from: string; to: string }[]; pages: { title: string; missing?: boolean; invalid?: boolean }[] };
      const hop = (t: string, list?: { from: string; to: string }[]) => list?.find((m) => m.from === t)?.to ?? t;
      const pages = new Map(q.pages.map((p) => [p.title, p]));
      for (const url of batch) {
        const t0 = title(url);
        const t = hop(hop(t0, q.normalized), q.redirects);
        const p = pages.get(t);
        out.push(!p || p.missing || p.invalid ? { url, ok: false, note: 'no such Wikipedia article' } : { url, ok: true, note: t === t0 ? 'article exists' : `article exists (→ ${t})` });
      }
    } catch (e) {
      for (const url of batch) out.push({ url, ok: false, note: `Wikipedia API: ${(e as Error).message}` });
    }
  }
  return out;
}
/**
 * A bot firewall in front of a site answers for it, so its refusal says nothing about the page behind it.
 * Returns a note when the response came from such a firewall, or null when it came from the site.
 */
async function firewall(res: Response): Promise<string | null> {
  const server = res.headers.get('server') ?? '';
  if (res.headers.get('cf-mitigated') === 'challenge') return 'bot challenge (Cloudflare)';
  // Cloudflare's "Attention Required!" page: the site's firewall rules block this client outright
  if (res.status === 403 && /cloudflare/i.test(server)) {
    if (/Attention Required! \| Cloudflare|you have been blocked/i.test((await res.text()).slice(0, 20_000))) return 'blocked by its firewall (Cloudflare)';
  }
  // AWS WAF names a challenge or captcha in a header; a 403 made by the load balancer itself (server: awselb) is a WAF block
  const waf = res.headers.get('x-amzn-waf-action');
  if (waf) return `bot ${waf} (AWS WAF)`;
  if (res.status === 403 && /^awselb/i.test(server)) return 'blocked by its firewall (AWS WAF)';
  return null;
}

async function check(url: string): Promise<Result> {
  if (!url.startsWith('https://')) return { url, ok: false, note: 'not https' };
  const bad = blocked(url);
  if (bad) return { url, ok: false, note: `blocked domain (${bad})` };
  const host = new URL(url).hostname;
  if (MANUAL.some((d) => host === d || host.endsWith('.' + d))) return { url, ok: true, manual: true, note: 'blocks automated checks; verify by hand' };
  try {
    const res = await get(url);
    const wall = await firewall(res);
    if (wall) {
      if (!res.bodyUsed) await res.body?.cancel();
      return { url, ok: true, manual: true, note: `${wall}; verify by hand` };
    }
    // A whole site down for planned maintenance (still 503 after the retries) says nothing about this link.
    if (res.status === 503) {
      const body = (await res.text()).slice(0, 20_000);
      if (/down for maintenance|temporarily (down|unavailable)/i.test(body)) {
        return { url, ok: true, manual: true, note: 'site down for maintenance (HTTP 503); verify later' };
      }
    }
    if (!res.ok) return { url, ok: false, note: `HTTP ${res.status}` };
    let note = `${res.status}`;
    if (/archive\.org|gutenberg\.org/.test(url) && (res.headers.get('content-type') ?? '').includes('html')) {
      const html = await res.text();
      const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim().replace(/\s+/g, ' ') ?? '(no title)';
      if (PLACEHOLDER.test(title) || PLACEHOLDER.test(html.slice(0, 20_000))) return { url, ok: false, note: `placeholder page: ${title}` };
      note += ` · ${title}`;
    } else {
      await res.body?.cancel();
    }
    return { url, ok: true, note };
  } catch (e) {
    const err = e as Error & { cause?: Error & { code?: string } };
    if (err.message === 'timeout') return { url, ok: false, note: 'timeout' };
    // No connection to the server at all: an outage at the site, which says nothing about this link.
    const code = err.cause?.code ?? '';
    if (UNREACHABLE.includes(code)) return { url, ok: true, manual: true, unreachable: true, note: `site unreachable (${code}); verify later` };
    return { url, ok: false, note: String(err.cause ?? e) };
  }
}

const print = (r: Result) => console.log(`${r.manual ? 'HAND' : r.ok ? 'ok  ' : 'FAIL'} ${r.url}  ${r.note}`);
/** Check a list of links (Wikipedia through its API, the rest CONCURRENCY at a time), printing each result. */
async function checkAll(list: string[]): Promise<Result[]> {
  const out = await checkWikipedia(list.filter((u) => WIKI.test(u)));
  out.forEach(print);
  const rest = list.filter((u) => !WIKI.test(u));
  let next = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (next < rest.length) {
      const r = await check(rest[next++]);
      out.push(r);
      print(r);
    }
  }));
  return out;
}

const all = [...where.keys()].sort();
const results = await checkAll(all);
// A site that is briefly slow, drops a connection or errors once is not a broken link: every failure and every
// unreachable site is checked again after a pause, and only a link that fails both times fails the run.
const retry = results.filter((r) => !r.ok || r.unreachable).map((r) => r.url);
if (retry.length) {
  console.log(`\n${retry.length} failed or unreachable; checking them again in ${PAUSE / 1000} s.\n`);
  await new Promise((r) => setTimeout(r, PAUSE));
  for (const r of await checkAll(retry)) results[results.findIndex((x) => x.url === r.url)] = r;
}

const failed = results.filter((r) => !r.ok);
const manual = results.filter((r) => r.manual);
console.log(`\n${all.length} links, ${failed.length} failed, ${manual.length} to verify by hand.`);
for (const r of manual) console.log(`  check by hand: ${r.url}`);
for (const r of failed) console.log(`  ${r.url} — ${r.note}\n    in ${[...where.get(r.url)!].join(', ')}`);
process.exit(failed.length ? 1 : 0);
