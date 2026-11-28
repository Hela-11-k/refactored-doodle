/* 云端每日预生成（GitHub Actions 用）
 * 读取仓库根目录的 index.html（内联的 sources/logic），抓 35 家信源，
 * 按 profile.json 的读者画像排一版报纸，再抓每条新闻的 2 段正文节选，
 * 最后用 MyMemory 机翻外刊标题/摘要，输出 edition.json。
 * 运行：node scripts/generate-edition.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';
const HOUR = 3600 * 1000;
const ARTICLE_BUDGET = Number(process.env.ARTICLE_BUDGET || 16);
const TRANSLATE_BUDGET = Number(process.env.TRANSLATE_BUDGET || 4500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
function extractScript(id) {
  const open = '<script id="' + id + '">';
  const start = html.indexOf(open);
  if (start < 0) throw new Error('index.html 里找不到 script#' + id);
  const from = start + open.length;
  const end = html.indexOf('</script>', from);
  return html.slice(from, end);
}
const L = new Function('window', extractScript('logic') + '\n;return window.DailyPaperLogic;')({});
const SOURCES = new Function('window', extractScript('sources') + '\n;return window.DAILY_PAPER_SOURCES;')({});
const profileRaw = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'profile.json'), 'utf8')); } catch { return null; }
})();
const profile = L.normalizeProfile(Object.assign({}, L.DEFAULT_PROFILE, { onboarded: true }, profileRaw || {}));
/* ---------------- 网络 ---------------- */
async function fetchWithTimeout(url, ms, options) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    return await fetch(url, Object.assign({ redirect: 'follow', signal: ctrl.signal }, options || {}));
  } finally { clearTimeout(timer); }
}
async function fetchText(url, ms, headers) {
  const res = await fetchWithTimeout(url, ms, { headers: Object.assign({ 'user-agent': UA, accept: '*/*' }, headers || {}) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}
async function fetchJson(url, ms, headers) {
  const text = await fetchText(url, ms, headers);
  try { return JSON.parse(text); } catch { throw new Error('JSON 解析失败'); }
}
/* ---------------- RSS / Atom 解析 ---------------- */
function stripCdata(s) {
  return String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}
function tagOf(block, names) {
  for (const name of names) {
    const re = new RegExp('<' + name + '[^>]*>([\\s\\S]*?)<\\/' + name + '>', 'i');
    const m = block.match(re);
    if (m && stripCdata(m[1])) return stripCdata(m[1]);
  }
  return '';
}
function linkOf(block) {
  const m = block.match(/<link[^>]+href=["']([^"']+)["']/i);
  if (m) return m[1].trim();
  const t = tagOf(block, ['link', 'guid', 'id']);
  return /^https?:\/\//i.test(t) ? t.trim() : '';
}
function parseFeed(text) {
  const out = [];
  const itemBlocks = [...text.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)].map((m) => m[0]);
  const entryBlocks = [...text.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)].map((m) => m[0]);
  const blocks = itemBlocks.length ? itemBlocks : entryBlocks;
  for (const block of blocks) {
    const title = tagOf(block, ['title']);
    const url = linkOf(block);
    const date = tagOf(block, ['pubDate', 'published', 'updated', 'dc:date']);
    const summary = tagOf(block, ['description', 'summary']);
    const content = tagOf(block, ['content:encoded', 'content']) || summary;
    if (!title || !url) continue;
    out.push({ title, url, publishedAt: date, summary, content });
  }
  return out;
}
/* ---------------- 取信源 ---------------- */
function toRaw(item, src) {
  return {
    title: item.title,
    url: item.url,
    publishedAt: item.publishedAt,
    summary: item.summary,
    content: item.content,
    sourceName: item.sourceName || src.name,
    lang: src.language,
    kind: src.kind,
    maxAgeHours: src.maxAgeHours,
    source: src,
  };
}
async function fetchHN(src) {
  const cutoff = Math.floor((Date.now() - (src.maxAgeHours || 48) * HOUR) / 1000);
  const filters = 'points>40,created_at_i>' + cutoff;
  const url = 'https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=100&numericFilters=' + encodeURIComponent(filters);
  const res = await fetchJson(url, 15000);
  return (res.hits || []).filter((h) => h.title && h.objectID)
    .sort((a, b) => b.created_at_i - a.created_at_i)
    .map((h) => toRaw({
      title: h.title,
      url: h.url || ('https://news.ycombinator.com/item?id=' + h.objectID),
      publishedAt: h.created_at_i * 1000,
      summary: '来自 Hacker News 的技术社区讨论',
      content: '',
      sourceName: 'Hacker News',
    }, src));
}
async function fetchSource(src) {
  if (src.channel === 'hn') return fetchHN(src);
  /* 1) 直连（GitHub 运行器在海外，绝大多数源可直连） */
  try {
    const text = await fetchText(src.feed, 15000);
    const items = parseFeed(text);
    if (items.length) return items.map((it) => toRaw(it, src));
  } catch (e) { /* next */ }
  /* 2) corsfix 公共代理 */
  try {
    const text = await fetchText('https://proxy.corsfix.com/?' + src.feed, 18000, { origin: 'http://localhost:8787' });
    const items = parseFeed(text);
    if (items.length) return items.map((it) => toRaw(it, src));
  } catch (e) { /* next */ }
  /* 3) rss2json 公共网关 */
  try {
    const res = await fetchJson('https://api.rss2json.com/v1/api.json?rss_url=' + encodeURIComponent(src.feed) + '&count=20', 18000);
    if (res && res.status === 'ok' && Array.isArray(res.items)) {
      return res.items.map((it) => toRaw({
        title: it.title, url: it.link || it.guid, publishedAt: it.pubDate,
        summary: it.description || '', content: it.content || it.description || '',
      }, src));
    }
  } catch (e) { /* next */ }
  throw new Error('取数失败');
}
/* ---------------- 正文节选 ---------------- */
function decodeEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/&[a-z]+;/gi, ' ');
}
function cleanPar(htmlPart) {
  return decodeEntities(String(htmlPart || '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .replace(/Comment Loader/gi, ' ')
    .replace(/Save (this )?story/gi, ' ')
    .replace(/Save to wishlist/gi, ' ')
    .replace(/Photograph:\s*[A-Z][^.]{0,40}\./g, ' ')
    .trim();
}
function extractParagraphs(pageHtml) {
  const strip = (s) => s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<nav[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<header[\s\S]*?<\/header>/gi, ' ')
    .replace(/<footer[\s\S]*?<\/footer>/gi, ' ')
    .replace(/<aside[\s\S]*?<\/aside>/gi, ' ');
  const collect = (scope) => {
    const out = [];
    const re = /<p[^>]*>([\s\S]*?)<\/p>/gi;
    let m;
    while ((m = re.exec(scope))) {
      const text = cleanPar(m[1]);
      if (text.length < 45) continue;
      if (/^(Press Enter|Focus to learn|Submission history|Comments?|Share|Subscribe|Sign in|Read more|Related|Topics|Follow us|Download|Image (source|caption)|By [A-Z]|Published |Updated )/i.test(text)) continue;
      out.push(text);
    }
    return out;
  };
  const article = pageHtml.match(/<article[\s\S]*?<\/article>/i);
  let paras = article ? collect(article[0]) : [];
  if (paras.length < 2) {
    const m = pageHtml.match(/<div[^>]+class="[^"]*(?:content|article|post|body|left_zw|artibody|text)[^"]*"[\s\S]*?<\/div>/i);
    if (m) { const more = collect(m[0]); if (more.length > paras.length) paras = more; }
  }
  if (!paras.length) paras = collect(strip(pageHtml));
  const picked = [];
  let total = 0;
  for (const p of paras) {
    if (picked.length >= 2 || total >= 620) break;
    let cut = p;
    if (cut.length > 320) {
      const w = cut.slice(0, 320);
      const i = Math.max(w.lastIndexOf('。'), w.lastIndexOf('.'), w.lastIndexOf('！'), w.lastIndexOf('？'));
      cut = i > 160 ? w.slice(0, i + 1) : w.replace(/[，。；、,;:\s]+$/, '') + '…';
    }
    picked.push(cut);
    total += cut.length;
  }
  return picked;
}
async function fetchArticleBody(item) {
  if (!item.url || item.kind === 'preprint') return [];
  if (item.content && item.content.length > 500) return [];
  const tries = [];
  if (item.sourceChannel === 'direct') tries.push({ url: item.url, ms: 9000 });
  tries.push({ url: 'https://proxy.corsfix.com/?' + item.url, ms: 14000, headers: { origin: 'http://localhost:8787' } });
  for (const t of tries) {
    try {
      const body = await fetchText(t.url, t.ms, t.headers);
      if (!body || body.length < 500) continue;
      const paras = extractParagraphs(body);
      if (paras.length) return paras;
    } catch (e) { /* next */ }
  }
  return [];
}
/* ---------------- 翻译（MyMemory） ---------------- */
async function myMemory(text) {
  const url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=en%7Czh-CN';
  const res = await fetchJson(url, 15000);
  const out = res && res.responseData && res.responseData.translatedText;
  if (!out) return '';
  const decoded = decodeEntities(out).trim();
  if (/MYMEMORY WARNING|QUERY LENGTH LIMIT|QUOTA/i.test(decoded)) throw new Error('translation quota');
  return L.isChineseText(decoded) ? decoded : '';
}
async function translateEdition(edition) {
  const plan = L.translationPlan(edition, TRANSLATE_BUDGET);
  if (!plan.entries.length) return { ok: 0, chars: 0 };
  let chars = 0;
  let ok = 0;
  for (const entry of plan.entries) {
    if (chars >= TRANSLATE_BUDGET) break;
    try {
      const zh = await myMemory(entry.text);
      if (!zh) continue;
      const target = findItem(edition, entry.id);
      if (target) {
        if (entry.field === 'title') target.titleZh = zh;
        else target.summaryZh = zh;
        ok++;
        chars += entry.chars;
      }
    } catch (e) { /* 额度用完就停 */ break; }
    await sleep(320);
  }
  return { ok, chars };
}
function findItem(edition, id) {
  const lists = [edition.lead || []];
  (edition.sections || []).forEach((s) => lists.push(s.items || []));
  (edition.briefs || []).forEach((b) => { if (b.id === id) lists.push([b]); });
  for (const list of lists) for (const it of list) if (it.id === id) return it;
  return null;
}
/* ---------------- 主流程 ---------------- */
async function main() {
  const startedAt = Date.now();
  const enabled = SOURCES.filter((s) => {
    if (!profile.disabledSources || !profile.disabledSources.length) return true;
    return profile.disabledSources.indexOf(s.id) < 0;
  });
  console.log('抓取 ' + enabled.length + ' 家信源…');
  const results = await Promise.all(enabled.map(async (src) => {
    try {
      const items = await fetchSource(src);
      return { src, ok: true, items };
    } catch (e) {
      return { src, ok: false, items: [], error: String(e.message || e) };
    }
  }));
  const okCount = results.filter((r) => r.ok).length;
  const rawItems = [];
  results.forEach((r) => r.items.forEach((it) => rawItems.push(it)));
  console.log('信源 ' + okCount + '/' + enabled.length + ' 成功，候选 ' + rawItems.length + ' 条');
  const edition = L.buildEdition({ items: rawItems, profile, now: Date.now() });
  if (!edition.stats.total) throw new Error('没有排出任何内容，检查网络或信源');
  edition.editionNo = Math.max(1, Math.round((Date.now() - Date.parse(edition.dateKey + 'T00:00:00')) / 86400000) + 1);
  /* 抓正文节选 */
  const bodyTargets = [];
  (edition.lead || []).forEach((it) => bodyTargets.push(it));
  (edition.sections || []).forEach((s) => (s.items || []).forEach((it) => bodyTargets.push(it)));
  const picked = bodyTargets.slice(0, ARTICLE_BUDGET);
  let bodyDone = 0;
  let bi = 0;
  const workers = new Array(Math.min(4, picked.length)).fill(0).map(async () => {
    while (bi < picked.length) {
      const item = picked[bi++];
      const body = await fetchArticleBody(item);
      if (body.length) { item.body = body; bodyDone++; }
    }
  });
  await Promise.all(workers);
  console.log('正文节选 ' + bodyDone + '/' + picked.length + ' 条');
  /* 翻译 */
  const tr = await translateEdition(edition);
  console.log('机翻 ' + tr.ok + ' 条 / ' + tr.chars + ' 字符');
  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    translation: tr.ok ? 'mymemory' : 'none',
    profile,
    edition,
  };
  const outPath = path.join(ROOT, 'edition.json');
  fs.writeFileSync(outPath, JSON.stringify(payload));
  const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log('已写入 edition.json（' + kb + ' KB，' + edition.stats.total + ' 条）');
  console.log('总耗时 ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's');
  if (okCount < enabled.length) {
    console.log('失败信源：' + results.filter((r) => !r.ok).map((r) => r.src.id).join(', '));
  }
}
main().catch((err) => {
  console.error('生成失败：', err && err.stack ? err.stack : err);
  process.exit(1);
});
