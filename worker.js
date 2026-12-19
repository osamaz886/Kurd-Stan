// Cloudflare Worker: پرۆکسیی RSS بۆ Kurd Stan
export default {
  async fetch(req) {
    const cors = { "Access-Control-Allow-Origin": "*" };
    const target = new URL(req.url).searchParams.get("url");
    if (!target || !/^https?:\/\//i.test(target)) return new Response("missing url", { status: 400, headers: cors });
    try {
      const r = await fetch(target, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; KurdStan/1.0)", "Accept": "application/rss+xml, application/xml, text/xml, */*" },
        cf: { cacheTtl: 300, cacheEverything: true },
      });
      return new Response(await r.text(), { status: r.status, headers: { ...cors, "Content-Type": "text/xml; charset=utf-8" } });
    } catch (e) {
      return new Response("fetch failed", { status: 502, headers: cors });
    }
  },
};
