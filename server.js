import express from 'express';
import path from 'path';
import dns from 'dns/promises';
import net from 'net';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

// Literal path.join(__dirname, '...') calls let Vercel bundle each file into the function.
const STATIC_PATHS = {
  '/index.html': path.join(__dirname, 'index.html'),
  '/manifest.webmanifest': path.join(__dirname, 'manifest.webmanifest'),
  '/sw.js': path.join(__dirname, 'sw.js'),
  '/icon-192.png': path.join(__dirname, 'icon-192.png'),
  '/icon-512.png': path.join(__dirname, 'icon-512.png'),
  '/icon-maskable-512.png': path.join(__dirname, 'icon-maskable-512.png'),
  '/apple-touch-icon.png': path.join(__dirname, 'apple-touch-icon.png'),
  '/og-image.png': path.join(__dirname, 'og-image.png'),
};

app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

/* ===== Simple TTL Cache ===== */
function createCache(maxEntries = 150) {
  const map = new Map();
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return null;
      if (Date.now() > hit.exp) {
        map.delete(key);
        return null;
      }
      return hit.val;
    },
    set(key, val, ttlMs) {
      if (map.size >= maxEntries) {
        const first = map.keys().next().value;
        if (first !== undefined) map.delete(first);
      }
      map.set(key, { val, exp: Date.now() + ttlMs });
    },
  };
}

const rssCache = createCache(200);
const widgetCache = createCache(60);
const previewCache = createCache(400);
const logoCache = createCache(150);
const resolveCache = createCache(500);
const inflightResolve = new Map();

/* ===== Safe Outbound URL Validation ===== */
function isPrivateIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(ip) {
  const norm = ip.toLowerCase();
  if (norm === '::' || norm === '::1') return true;
  if (norm.startsWith('::ffff:')) {
    const v4 = norm.slice(7);
    if (net.isIPv4(v4)) return isPrivateIPv4(v4);
    return true;
  }
  if (/^(fc|fd|fe8|fe9|fea|feb|ff)/.test(norm)) return true;
  return false;
}

function isBlockedIp(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) return isPrivateIPv6(ip);
  return true;
}

async function assertSafeUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('INVALID_URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('INVALID_PROTOCOL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('CREDENTIALS_NOT_ALLOWED');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost')
  ) {
    throw new Error('BLOCKED_HOST');
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error('BLOCKED_IP');
    return parsed.toString();
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some(r => isBlockedIp(r.address))) {
    throw new Error('BLOCKED_IP');
  }
  return parsed.toString();
}

async function readBodyLimited(res, maxBytes = 2 * 1024 * 1024, truncate = false) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        if (truncate) {
          const remain = maxBytes - (total - value.byteLength);
          if (remain > 0) chunks.push(value.subarray(0, remain));
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw new Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
}

async function safeFetchText(rawUrl, { accept = '*/*', timeoutMs = 10000, maxBytes = 2 * 1024 * 1024, truncate = false } = {}) {
  let current = rawUrl;
  for (let hop = 0; hop <= 3; hop++) {
    const safe = await assertSafeUrl(current);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(safe, {
        method: 'GET',
        redirect: 'manual',
        signal: ac.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: accept,
          'Accept-Language': 'ckb,ar;q=0.9,en-US;q=0.8,en;q=0.7',
        },
      });
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc || hop === 3) throw new Error('TOO_MANY_REDIRECTS');
      current = new URL(loc, safe).toString();
      continue;
    }
    const text = await readBodyLimited(res, maxBytes, truncate);
    return { status: res.status, ok: res.ok, text, url: safe, contentType: res.headers.get('content-type') || '' };
  }
  throw new Error('TOO_MANY_REDIRECTS');
}

/* ===== HTML Text Extraction (No DOM Execution) ===== */
const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
};

function decodeEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function extractParagraphsFromScope(scope) {
  const paragraphs = [];
  const pRegex = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  let m;
  while ((m = pRegex.exec(scope)) !== null) {
    const plain = decodeEntities(m[1].replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (plain.length >= 40) {
      paragraphs.push(plain);
      if (paragraphs.length >= 60) break;
    }
  }
  return paragraphs;
}

function extractArticleParagraphs(html) {
  const cleaned = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form|iframe|button|select)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const totalLen = arr => arr.reduce((sum, p) => sum + p.length, 0);
  let best = [];

  for (const m of cleaned.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)) {
    const ps = extractParagraphsFromScope(m[1]);
    if (totalLen(ps) > totalLen(best)) best = ps;
  }
  if (totalLen(best) >= 180) return best;

  for (const m of cleaned.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)) {
    const ps = extractParagraphsFromScope(m[1]);
    if (totalLen(ps) > totalLen(best)) best = ps;
  }
  if (totalLen(best) >= 180) return best;

  const full = extractParagraphsFromScope(cleaned);
  return totalLen(full) > totalLen(best) ? full : best;
}

/* ===== Gemini Translation Setup ===== */
const DIALECT_NAMES = {
  ckb: 'standard journalistic Kurdish Sorani (کوردی سۆرانی), written ONLY in the Kurdish Arabic script (ی ک ە ۆ ێ ڕ ڵ ڤ). Replace all Arabic prepositions, conjunctions, and forms (في، على، من، إلى، هذا، ة، ي، ك). No stray Arabic or English words except official acronyms.',
  kmr: 'authentic journalistic Kurdish Badini (کوردی بادینی — Duhok, Zakho, Amedi standard), written ONLY in the Kurdish Arabic script (NOT Latin). Use pure Badini grammar and vocabulary (دبیت، دکەت، دچیت، دڤێت، دێ، ئەڤرۆ، دوھی، سبەھی، گەلەک، هەمی، بەری، پشتی، ل دویڤ، ژ بۆ، لگەل، د ناڤبەرا، پتریا، باژێڕ، دەنگوباس، بڕیار، شەڕ، کۆمبوون، دا زانین، ھاتە راگەھاندن، وەلات، حکوومەت، پارێزگار، ئاڤ، کو، ژ بەر هندێ). ZERO stray Arabic words, ZERO Arabic letters (no ي ك ة ى), ZERO Latin words except official acronyms like UN, NATO, BBC.',
  kmrl: 'standard journalistic Kurdish Kurmanji (Kurmancî), written ONLY in the Hawar Latin alphabet (a b c ç d e ê f g h i î j k l m n o p q r s ş t u û v w x y z). ZERO Arabic script, ZERO Turkish letters (no ı ğ ö ü), ZERO stray Arabic words.',
};

const TR_QUALITY_RULES =
  'Translate faithfully into clear, formal, academic newsroom Kurdish. Preserve every number, time, unit, proper name, negation, and meaning accurately. Never leave untranslated Arabic words or phrases mixed in. Never invent details or add commentary.';

function getGeminiClient() {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function safeJsonArray(rawText, expectedLength) {
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText);
    if (Array.isArray(parsed) && parsed.length === expectedLength && parsed.every(x => typeof x === 'string')) {
      return parsed.map(x => x.trim());
    }
  } catch {}
  try {
    const i = rawText.indexOf('[');
    const j = rawText.lastIndexOf(']');
    if (i >= 0 && j > i) {
      const parsed = JSON.parse(rawText.slice(i, j + 1));
      if (Array.isArray(parsed) && parsed.length === expectedLength && parsed.every(x => typeof x === 'string')) {
        return parsed.map(x => x.trim());
      }
    }
  } catch {}
  return null;
}

/* ===== Static Header Rules (from _headers) ===== */
app.use((req, res, next) => {
  if (req.path === '/sw.js') {
    res.setHeader('Cache-Control', 'no-cache');
  } else if (req.path === '/manifest.webmanifest') {
    res.setHeader('Content-Type', 'application/manifest+json');
  }
  next();
});

/* ===== API Routes ===== */
app.get('/api/status', (req, res) => {
  res.json({
    geminiConfigured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
  });
});

app.get('/api/rss', async (req, res) => {
  const target = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!target || target.length > 2048) {
    return res.status(400).json({ error: 'Missing or invalid url parameter' });
  }
  const cached = rssCache.get(target);
  if (cached) {
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=180');
    return res.send(cached);
  }
  try {
    const result = await safeFetchText(target, {
      accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
      timeoutMs: 10000,
      maxBytes: 2 * 1024 * 1024,
    });
    if (!result.ok) {
      return res.status(502).json({ error: `Upstream HTTP ${result.status}` });
    }
    if (!/<(rss|feed|rdf:RDF|channel|item|entry)\b/i.test(result.text)) {
      return res.status(422).json({ error: 'URL did not return a valid RSS or Atom feed' });
    }
    rssCache.set(target, result.text, 5 * 60 * 1000);
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=180');
    return res.send(result.text);
  } catch (err) {
    const msg = err?.message || 'FETCH_FAILED';
    if (['INVALID_URL', 'INVALID_PROTOCOL', 'BLOCKED_HOST', 'BLOCKED_IP', 'CREDENTIALS_NOT_ALLOWED'].includes(msg)) {
      return res.status(400).json({ error: 'URL not allowed' });
    }
    return res.status(502).json({ error: 'Could not fetch RSS feed' });
  }
});

/* ===== Google News Redirect Resolution ===== */
function extractGoogleNewsId(rawUrl) {
  try {
    const p = new URL(rawUrl);
    if (p.hostname !== 'news.google.com') return '';
    const m = p.pathname.match(/\/(?:rss\/)?articles\/([^/?#]+)/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

let googleCooldownUntil = 0;

async function resolveGoogleNewsUrl(rawUrl) {
  const id = extractGoogleNewsId(rawUrl);
  if (!id) return rawUrl;

  const cached = resolveCache.get(id);
  if (cached !== null) return cached;

  if (Date.now() < googleCooldownUntil) return '';
  if (inflightResolve.has(id)) return inflightResolve.get(id);

  const task = (async () => {
    try {
      const pageUrl = `https://news.google.com/articles/${encodeURIComponent(id)}?hl=en-US&gl=US&ceid=US:en`;
      const ac1 = new AbortController();
      const t1 = setTimeout(() => ac1.abort(), 6500);
      let html = '';
      try {
        const r = await fetch(pageUrl, {
          signal: ac1.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
            Accept: 'text/html,application/xhtml+xml',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        });
        if (r.status === 429) {
          googleCooldownUntil = Date.now() + 5 * 60 * 1000;
          return '';
        }
        if (!r.ok) return '';
        html = await readBodyLimited(r, 400 * 1024, true);
      } finally {
        clearTimeout(t1);
      }

      const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
      const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
      if (!sg || !ts) {
        resolveCache.set(id, '', 15 * 60 * 1000);
        return '';
      }

      const reqPayload = [[['Fbv4je', JSON.stringify([
        'garturlreq',
        [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
        id,
        Number(ts),
        sg,
      ]), null, 'generic']]];

      const ac2 = new AbortController();
      const t2 = setTimeout(() => ac2.abort(), 6500);
      let bt = '';
      try {
        const br = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je', {
          method: 'POST',
          signal: ac2.signal,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          },
          body: 'f.req=' + encodeURIComponent(JSON.stringify(reqPayload)),
        });
        if (!br.ok) return '';
        bt = await readBodyLimited(br, 64 * 1024, true);
      } finally {
        clearTimeout(t2);
      }

      const match = bt.match(/garturlres\\",\\"(https?:\/\/[^\\"]+)/);
      const candidate = match ? match[1].replace(/\\u003d/gi, '=').replace(/\\u0026/gi, '&') : '';
      if (!candidate) {
        resolveCache.set(id, '', 15 * 60 * 1000);
        return '';
      }
      const safe = await assertSafeUrl(candidate);
      if (new URL(safe).hostname === 'news.google.com') {
        resolveCache.set(id, '', 15 * 60 * 1000);
        return '';
      }
      resolveCache.set(id, safe, 12 * 60 * 60 * 1000);
      return safe;
    } catch {
      resolveCache.set(id, '', 10 * 60 * 1000);
      return '';
    } finally {
      inflightResolve.delete(id);
    }
  })();

  inflightResolve.set(id, task);
  return task;
}

app.get('/api/resolve', async (req, res) => {
  const target = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!target || target.length > 2048) {
    return res.status(400).json({ resolvedUrl: '' });
  }
  const resolvedUrl = await resolveGoogleNewsUrl(target);
  return res.json({ resolvedUrl: resolvedUrl && resolvedUrl !== target ? resolvedUrl : '' });
});

app.get('/api/article', async (req, res) => {
  const target = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!target || target.length > 2048) {
    return res.status(400).json({ ok: false, error: 'Missing or invalid url parameter' });
  }
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return res.status(400).json({ ok: false, error: 'Invalid URL' });
  }

  let fetchUrl = target;
  if (extractGoogleNewsId(target)) {
    const resolved = await resolveGoogleNewsUrl(target);
    if (!resolved) {
      return res.json({ ok: false, reason: 'google-redirect', resolvedUrl: '', img: '', video: '', videoType: '', paragraphs: [] });
    }
    fetchUrl = resolved;
  }

  try {
    const result = await safeFetchText(fetchUrl, {
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      timeoutMs: 10000,
      maxBytes: 2 * 1024 * 1024,
    });
    const finalUrl = result.url || fetchUrl;
    if (!result.ok) {
      return res.json({ ok: false, reason: 'upstream-error', resolvedUrl: finalUrl, img: '', video: '', videoType: '', paragraphs: [] });
    }
    const media = extractMetaMedia(result.text, finalUrl);
    if (media.img || media.video) {
      previewCache.set(target, { ...media, resolvedUrl: finalUrl }, 2 * 60 * 60 * 1000);
    }
    const paragraphs = extractArticleParagraphs(result.text);
    const totalLen = paragraphs.reduce((acc, p) => acc + p.length, 0);
    if (totalLen < 180) {
      return res.json({ ok: false, reason: 'short', resolvedUrl: finalUrl, img: media.img, video: media.video, videoType: media.videoType, paragraphs: [] });
    }
    return res.json({ ok: true, resolvedUrl: finalUrl, img: media.img, video: media.video, videoType: media.videoType, paragraphs });
  } catch (err) {
    const msg = err?.message || 'FETCH_FAILED';
    if (['INVALID_URL', 'INVALID_PROTOCOL', 'BLOCKED_HOST', 'BLOCKED_IP', 'CREDENTIALS_NOT_ALLOWED'].includes(msg)) {
      return res.status(400).json({ ok: false, error: 'URL not allowed' });
    }
    return res.json({ ok: false, reason: 'fetch-failed', resolvedUrl: fetchUrl !== target ? fetchUrl : '', img: '', video: '', videoType: '', paragraphs: [] });
  }
});

function resolveSafeImg(candidate, baseUrl) {
  if (!candidate) return '';
  try {
    const clean = decodeEntities(candidate).trim();
    if (!clean || /^data:/i.test(clean)) return '';
    const u = new URL(clean, baseUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

function extractMetaAttr(tag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const m = tag.match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

function upgradeImgQuality(url) {
  if (!url) return '';
  return url
    .replace(/(ichef\.bbci\.co\.uk\/ace\/ws\/)\d+(\/)/i, '$1976$2')
    .replace(/(ichef\.bbci\.co\.uk\/ace\/standard\/)\d+(\/)/i, '$1976$2')
    .replace(/(ichef\.bbci\.co\.uk\/news\/)\d+(\/)/i, '$1976$2')
    .replace(/(s\.france24\.com\/media\/display\/[^/]+\/w:)\d+(\/)/i, '$11280$2')
    .replace(/(media\.cnn\.com\/[^"']*?[?&]q=w_)\d+/i, '$11200');
}

function isBadNewsImage(url) {
  if (!url) return true;
  if (/lh3\.googleusercontent\.com\/J6_coFbogxhRI9iM864NL_liGXvsQp2AupsKei7z0cNNfD/i.test(url)) return true;
  if (/images\.skynewsarabia\.com\/images\/v1\/.*\/(?:95|120|150|160)\/\d+\//i.test(url)) return true;
  if (/\.svg(\?|$)|\.ico(\?|$)|1x1|pixel|spacer|tracking|blank\.gif|sprite/i.test(url)) return true;
  if (/\/(favicon|apple-touch-icon|avatar|emoji|badges?)\b/i.test(url)) return true;
  return false;
}

function normalizeVideoUrl(candidate, baseUrl) {
  const u = resolveSafeImg(candidate, baseUrl);
  if (!u) return { video: '', videoType: '' };
  try {
    const p = new URL(u);
    const yt = u.match(/(?:youtube\.com\/(?:embed\/|watch\?v=|shorts\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/i);
    if (yt) return { video: `https://www.youtube.com/embed/${yt[1]}?rel=0`, videoType: 'embed' };
    const vm = u.match(/(?:player\.)?vimeo\.com\/(?:video\/)?(\d{6,12})/i);
    if (vm) return { video: `https://player.vimeo.com/video/${vm[1]}`, videoType: 'embed' };
    if (/\.(mp4|webm|m3u8)(\?|$)/i.test(p.pathname)) return { video: u, videoType: 'file' };
    return { video: '', videoType: '' };
  } catch {
    return { video: '', videoType: '' };
  }
}

function extractJsonLdImage(html, baseUrl) {
  for (const m of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const raw = m[1].trim();
    if (!raw || raw.length > 120000) continue;
    try {
      const data = JSON.parse(raw);
      const stack = Array.isArray(data) ? [...data] : [data];
      while (stack.length) {
        const node = stack.shift();
        if (!node || typeof node !== 'object') continue;
        if (Array.isArray(node['@graph'])) stack.push(...node['@graph']);
        for (const key of ['image', 'thumbnailUrl']) {
          const val = node[key];
          const cand = typeof val === 'string'
            ? val
            : Array.isArray(val)
              ? (typeof val[0] === 'string' ? val[0] : val[0]?.url)
              : val?.url;
          const resolved = resolveSafeImg(cand, baseUrl);
          if (resolved && !isBadNewsImage(resolved)) return resolved;
        }
      }
    } catch {}
  }
  return '';
}

function extractMetaMedia(html, baseUrl) {
  const sample = String(html || '').slice(0, 420000);
  let ogImg = '';
  let twImg = '';
  let linkImg = '';
  let touchIcon = '';
  let icon = '';
  let video = '';
  let videoType = '';

  for (const m of sample.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const prop = extractMetaAttr(tag, 'property').toLowerCase();
    const name = extractMetaAttr(tag, 'name').toLowerCase();
    const content = extractMetaAttr(tag, 'content');
    if (!content) continue;
    if (!ogImg && (prop === 'og:image:secure_url' || prop === 'og:image' || prop === 'og:image:url')) {
      const c = resolveSafeImg(content, baseUrl);
      if (c && !isBadNewsImage(c)) ogImg = c;
    }
    if (!twImg && (name === 'twitter:image' || prop === 'twitter:image' || name === 'twitter:image:src' || prop === 'twitter:image:src')) {
      const c = resolveSafeImg(content, baseUrl);
      if (c && !isBadNewsImage(c)) twImg = c;
    }
    if (!video && (prop === 'og:video:secure_url' || prop === 'og:video' || prop === 'og:video:url' || name === 'twitter:player')) {
      const v = normalizeVideoUrl(content, baseUrl);
      if (v.video) { video = v.video; videoType = v.videoType; }
    }
  }

  for (const m of sample.matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const rel = extractMetaAttr(tag, 'rel').toLowerCase();
    const href = extractMetaAttr(tag, 'href');
    if (!href) continue;
    if (!linkImg && rel === 'image_src') {
      const c = resolveSafeImg(href, baseUrl);
      if (c && !isBadNewsImage(c)) linkImg = c;
    }
    if (!touchIcon && rel.includes('apple-touch-icon')) touchIcon = resolveSafeImg(href, baseUrl);
    if (!icon && /\bicon\b/.test(rel) && !/\.ico(\?|$)/i.test(href)) icon = resolveSafeImg(href, baseUrl);
  }

  let img = ogImg || twImg || linkImg || extractJsonLdImage(sample, baseUrl) || '';

  // Fallback to first real video element or YouTube/Vimeo embed inside the page
  if (!video) {
    const vm = sample.match(/<(?:video|source)\b[^>]*\bsrc=["']([^"']+\.(?:mp4|webm|m3u8)[^"']*)["']/i);
    if (vm) {
      const v = normalizeVideoUrl(vm[1], baseUrl);
      if (v.video) { video = v.video; videoType = v.videoType; }
    }
  }
  if (!video) {
    const im = sample.match(/<iframe\b[^>]*\bsrc=["']([^"']*(?:youtube\.com\/embed\/|player\.vimeo\.com\/video\/)[^"']*)["']/i);
    if (im) {
      const v = normalizeVideoUrl(im[1], baseUrl);
      if (v.video) { video = v.video; videoType = v.videoType; }
    }
  }

  // Fallback: if no meta image yet, inspect first large-looking <img> in <article>/<main>
  if (!img) {
    const scopeMatch = sample.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i) || sample.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
    const body = scopeMatch ? scopeMatch[1] : sample;
    for (const im of body.matchAll(/<img\b[^>]*>/gi)) {
      const tag = im[0];
      const src = extractMetaAttr(tag, 'data-src') || extractMetaAttr(tag, 'src');
      const w = Number(extractMetaAttr(tag, 'width') || 0);
      const h = Number(extractMetaAttr(tag, 'height') || 0);
      if ((w && w < 220) || (h && h < 140)) continue;
      if (/logo|icon|avatar|brand|header/i.test(tag)) continue;
      const c = resolveSafeImg(src, baseUrl);
      if (c && !isBadNewsImage(c)) { img = c; break; }
    }
  }

  // If YouTube embed exists without image, use its high-res thumbnail
  if (!img && video && /youtube\.com\/embed\/([A-Za-z0-9_-]{11})/i.test(video)) {
    const ytId = video.match(/embed\/([A-Za-z0-9_-]{11})/i)[1];
    img = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
  }

  return {
    img: upgradeImgQuality(img),
    video,
    videoType,
    logo: touchIcon || icon || '',
  };
}

app.get('/api/preview', async (req, res) => {
  const target = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!target || target.length > 2048) {
    return res.status(400).json({ img: '', video: '', videoType: '', logo: '', resolvedUrl: '' });
  }
  try {
    new URL(target);
  } catch {
    return res.status(400).json({ img: '', video: '', videoType: '', logo: '', resolvedUrl: '' });
  }
  const cached = previewCache.get(target);
  if (cached) return res.json(cached);

  let fetchUrl = target;
  if (extractGoogleNewsId(target)) {
    const resolved = await resolveGoogleNewsUrl(target);
    if (!resolved) {
      const empty = { img: '', video: '', videoType: '', logo: '', resolvedUrl: '' };
      previewCache.set(target, empty, 10 * 60 * 1000);
      return res.json(empty);
    }
    fetchUrl = resolved;
  }

  try {
    const result = await safeFetchText(fetchUrl, {
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      timeoutMs: 7000,
      maxBytes: 420 * 1024,
      truncate: true,
    });
    const finalUrl = result.url || fetchUrl;
    const out = result.ok
      ? { ...extractMetaMedia(result.text, finalUrl), resolvedUrl: finalUrl }
      : { img: '', video: '', videoType: '', logo: '', resolvedUrl: finalUrl };
    previewCache.set(target, out, out.img || out.video ? 2 * 60 * 60 * 1000 : 20 * 60 * 1000);
    return res.json(out);
  } catch {
    const empty = { img: '', video: '', videoType: '', logo: '', resolvedUrl: fetchUrl !== target ? fetchUrl : '' };
    previewCache.set(target, empty, 15 * 60 * 1000);
    return res.json(empty);
  }
});

app.get('/api/channel-logo', async (req, res) => {
  const raw = typeof req.query.url === 'string' ? req.query.url.trim() : '';
  if (!raw || raw.length > 512) {
    return res.status(400).json({ logo: '' });
  }
  let origin = '';
  try {
    const p = new URL(raw);
    if (p.protocol !== 'http:' && p.protocol !== 'https:') return res.status(400).json({ logo: '' });
    origin = p.origin;
  } catch {
    return res.status(400).json({ logo: '' });
  }
  const cached = logoCache.get(origin);
  if (cached) return res.json({ logo: cached });

  try {
    const result = await safeFetchText(origin, {
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      timeoutMs: 6000,
      maxBytes: 160 * 1024,
      truncate: true,
    });
    const found = result.ok ? extractMetaMedia(result.text, result.url) : { img: '', logo: '' };
    const logo = found.logo || found.img || '';
    logoCache.set(origin, logo, logo ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000);
    return res.json({ logo });
  } catch {
    logoCache.set(origin, '', 20 * 60 * 1000);
    return res.json({ logo: '' });
  }
});

app.get('/api/widgets', async (req, res) => {
  const lat = Number(req.query.lat ?? 36.19);
  const lon = Number(req.query.lon ?? 44.01);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'Invalid coordinates' });
  }
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = widgetCache.get(cacheKey);
  if (cached) return res.json(cached);

  const fxCached = widgetCache.get('fx_v2');
  const eqCached = widgetCache.get('eq_latest');

  const fetchJson = async url => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 7500);
    try {
      const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'KurdStanNews/5.1' } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  };

  // نرخی بازاڕی دۆلار و زێڕ بە پێی نزیکترین شار — سەرچاوە: Dinarlive (API ی بەخۆڕایی، بێ کلیل)
  const DL_LOCS = { erbil: [36.19, 44.01], sulaymaniah: [35.56, 45.43], duhok: [36.87, 42.99], kirkuk: [35.47, 44.39], baghdad: [33.31, 44.37] };
  const dlLoc = Object.entries(DL_LOCS).map(([k, [a, b]]) => [k, (a - lat) ** 2 + (b - lon) ** 2]).sort((x, y) => x[1] - y[1])[0][0];
  const dlNear = Math.sqrt(Math.min(...Object.values(DL_LOCS).map(([a, b]) => (a - lat) ** 2 + (b - lon) ** 2))) < 6; // نزیک عێراق
  const dlKey = 'dl_' + dlLoc;
  let market = widgetCache.get(dlKey) || null;
  if (!market && dlNear) {
    const getItem = async id => {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 7000);
      try {
        const mr = await fetch(`https://dinarlive.com/api/v2/get-price?id=${id}&location=${dlLoc}`, { signal: ac.signal, headers: { 'User-Agent': 'KurdStanNews/5.1' } });
        if (!mr.ok) throw new Error('HTTP ' + mr.status);
        const mj = await mr.json();
        const v = Number(mj?.value);
        return Number.isFinite(v) && v > 0 ? { v, at: mj?.created_at || null } : null;
      } finally { clearTimeout(t); }
    };
    try {
      const [usd, g24, g22, g21, g18] = await Promise.all([5, 3, 4, 2, 1].map(id => getItem(id).catch(e => { console.error('[dinarlive]', id, e?.message || e); return null; })));
      if (usd && usd.v > 50000 && usd.v < 500000) {
        market = {
          loc: dlLoc,
          usd100: usd.v,
          sell: usd.v / 100,
          at: usd.at,
          gold: g24 ? { k24: g24.v, k22: g22?.v || null, k21: g21?.v || null, k18: g18?.v || null } : null,
        };
        widgetCache.set(dlKey, market, 15 * 60 * 1000);
      }
    } catch (e) { console.error('[dinarlive]', e?.message || e); }
  }

  const [weatherRes, aqiRes, fxRes, goldRes, silverRes, eqRes] = await Promise.allSettled([
    fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,cloud_cover&hourly=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset,precipitation_probability_max&timezone=auto&forecast_days=7`),
    fetchJson(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=us_aqi,pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone`),
    fxCached ? Promise.resolve(fxCached.fx) : fetchJson('https://open.er-api.com/v6/latest/USD'),
    fxCached ? Promise.resolve(fxCached.gold) : fetchJson('https://api.gold-api.com/price/XAU'),
    fxCached ? Promise.resolve(fxCached.silver) : fetchJson('https://api.gold-api.com/price/XAG'),
    eqCached ? Promise.resolve(eqCached) : fetchJson('https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&minmagnitude=2.5&orderby=time&limit=1&minlatitude=25&maxlatitude=42&minlongitude=35&maxlongitude=60'),
  ]);

  const fx = fxRes.status === 'fulfilled' ? fxRes.value : null;
  const gold = goldRes.status === 'fulfilled' ? goldRes.value : null;
  const silver = silverRes.status === 'fulfilled' ? silverRes.value : null;
  if (!fxCached && (fx || gold || silver)) {
    widgetCache.set('fx_v2', { fx, gold, silver }, 10 * 60 * 1000);
  }
  const eqData = eqRes.status === 'fulfilled' ? eqRes.value : null;
  if (!eqCached && eqData) {
    widgetCache.set('eq_latest', eqData, 5 * 60 * 1000);
  }

  const latestF = eqData?.features?.[0];
  const latestQuake = latestF ? {
    mag: latestF.properties?.mag ?? 0,
    place: latestF.properties?.place || '',
    time: latestF.properties?.time || 0,
    depth: latestF.geometry?.coordinates?.[2] ?? 0,
    url: latestF.properties?.url || '',
  } : null;

  const r = fx?.rates || null;
  const payload = {
    weather: weatherRes.status === 'fulfilled' ? weatherRes.value : null,
    aqi: aqiRes.status === 'fulfilled' ? aqiRes.value : null,
    rates: r ? { IQD: r.IQD, EUR: r.EUR, TRY: r.TRY, GBP: r.GBP, IRR: r.IRR, SAR: r.SAR, AED: r.AED } : null,
    iqdSource: market ? 'market' : 'official',
    market,
    goldUsd: typeof gold?.price === 'number' ? gold.price : null,
    silverUsd: typeof silver?.price === 'number' ? silver.price : null,
    latestQuake,
  };
  widgetCache.set(cacheKey, payload, 5 * 60 * 1000);
  return res.json(payload);
});

app.post('/api/translate', async (req, res) => {
  const { texts, dialect, quality } = req.body || {};
  if (!Array.isArray(texts) || texts.length === 0 || texts.length > 25) {
    return res.status(400).json({ error: 'texts must be an array of 1 to 25 strings' });
  }
  if (!texts.every(t => typeof t === 'string' && t.length <= 4000)) {
    return res.status(400).json({ error: 'Each text item must be a string up to 4000 characters' });
  }
  const totalLen = texts.reduce((a, b) => a + b.length, 0);
  if (totalLen > 15000) {
    return res.status(400).json({ error: 'Total text payload too large' });
  }
  const targetName = DIALECT_NAMES[dialect];
  if (!targetName) {
    return res.status(400).json({ error: 'Invalid target dialect' });
  }

  const ai = getGeminiClient();
  if (!ai) {
    return res.status(503).json({
      error: 'Gemini API key is not configured in Settings > Secrets',
      code: 'NO_KEY',
    });
  }

  const model = quality ? 'gemini-helium' : 'gemini-3.5-flash-lite';
  const systemInstruction = `You are a native-level Kurdish translator. Silently detect the source language of each item and translate each string into ${targetName}. ${TR_QUALITY_RULES} Return ONLY a JSON array of exactly ${texts.length} translated strings in the exact same order.`;

  try {
    const interaction = await ai.interactions.create({
      model,
      system_instruction: systemInstruction,
      input: JSON.stringify(texts),
      store: false,
      generation_config: quality ? { thinking_level: 'low' } : { thinking_level: 'minimal' },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'array',
          items: { type: 'string' },
        },
      },
    });

    const outArr = safeJsonArray(interaction.output_text, texts.length);
    if (!outArr) {
      return res.status(502).json({ error: 'Translation model returned an unexpected format' });
    }
    return res.json({ translations: outArr, model });
  } catch (err) {
    const status = Number(err?.status || err?.statusCode || 0);
    console.error('[translate] Gemini error:', status, err?.message || err);
    if (status === 401 || status === 403 || /API_KEY/i.test(String(err?.message || ''))) {
      return res.status(403).json({ error: 'Invalid or unauthorized Gemini API key. Check Settings > Secrets.', code: 'BAD_KEY' });
    }
    if (status === 429) {
      return res.status(429).json({ error: 'Translation quota exceeded. Please try again shortly.', code: 'RATE_LIMIT' });
    }
    return res.status(502).json({ error: 'Translation service failed. Please try again.' });
  }
});

/* ===== Static File Serving (Explicit Allowlist) ===== */
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).end();
  }
  const staticFile = Object.prototype.hasOwnProperty.call(STATIC_PATHS, req.path) ? STATIC_PATHS[req.path] : null;
  if (staticFile) {
    return res.sendFile(staticFile);
  }
  next();
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not Found' });
  }
  if (req.accepts('html') && !path.extname(req.path)) {
    return res.sendFile(path.join(__dirname, 'index.html'));
  }
  return res.status(404).send('Not Found');
});

app.listen(PORT, HOST, () => {
  console.log(`Kurd Stan server running at http://${HOST}:${PORT}`);
});
