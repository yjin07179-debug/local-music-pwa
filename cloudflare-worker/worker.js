// 阿诺音乐 — Douyin share-link parse backend (Cloudflare Worker, free tier)
// POST /parse {url: "<share text or link>"} -> {ok,title,author,audioUrl,videoUrl,cover,proxyAudioUrl,proxyVideoUrl,notice}
// GET  /proxy?url=<encoded media url>     -> streamed media with CORS (allowlisted CDN hosts only)
// GET  /health                            -> {ok:true,...}
// POST /transcribe (raw audio body)       -> {ok,source,model,text,lines:[[sec,text],...]}
//   Cloudflare Workers AI Whisper; requires [ai] binding="AI" in wrangler.toml
//   (or AI binding added in dashboard). Without it: 501 ai_binding_missing.
//
// Honest scope: this only follows a public share link server-side (the thing a
// browser cannot do because of CORS / platform checks) and reads the public
// share page data. It does not bypass login, paywalls, DRM or private content,
// and makes no "watermark removal" claim. Only parse content you have the
// right to save. Platform changes can break parsing at any time; errors are
// reported honestly so the app can fall back to save-to-album import.

const ALLOWED_ORIGINS = new Set([
  'https://yjin07179-debug.github.io',
  'http://localhost:8000',
  'http://127.0.0.1:8000',
]);
const NOTICE = '只解析你有权保存的公开分享内容；平台改版可能导致解析失败。';
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : 'https://yjin07179-debug.github.io';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(origin) },
  });
}
function fail(message, status, origin, code) {
  return json({ ok: false, error: message, code: code || 'parse_failed', notice: NOTICE }, status, origin);
}

export function extractUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s，。；;'"<>]+/);
  return m ? m[0].replace(/[)）\]]+$/, '') : null;
}
export function isDouyinHost(host) {
  return /(^|\.)douyin\.com$/.test(host) || /(^|\.)iesdouyin\.com$/.test(host);
}
export function videoIdFromUrl(url) {
  const s = String(url);
  const m =
    s.match(/\/(?:share\/)?(?:video|slides|note)\/(\d{6,})/) ||
    s.match(/[?&](?:modal_id|aweme_id|item_id|video_id)=(\d{6,})/);
  return m ? m[1] : null;
}

async function fetchWithTimeout(fetchImpl, url, init = {}, ms = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Follow redirects manually so short links (v.douyin.com) resolve server-side.
export async function resolveShareUrl(fetchImpl, startUrl) {
  let url = startUrl;
  for (let hop = 0; hop < 8; hop++) {
    const res = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
    });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      url = new URL(loc, url).toString();
      continue;
    }
    return { finalUrl: url, response: res };
  }
  throw new Error('重定向次数过多，链接可能已失效。');
}

function firstUrl(node) {
  if (!node) return '';
  if (typeof node === 'string') return node.startsWith('http') ? node : '';
  if (Array.isArray(node)) {
    for (const x of node) { const u = firstUrl(x); if (u) return u; }
    return '';
  }
  if (typeof node === 'object') {
    return firstUrl(node.url_list) || firstUrl(node.urlList) || firstUrl(node.uri) || firstUrl(node.url) || '';
  }
  return '';
}

// Recursively find an aweme/video detail object in parsed page JSON.
export function findAweme(node, depth = 0, seen = new Set()) {
  if (!node || typeof node !== 'object' || depth > 14 || seen.has(node)) return null;
  seen.add(node);
  const video = node.video;
  const music = node.music;
  const hasMedia =
    (video && (firstUrl(video.play_addr) || firstUrl(video.playAddr) || firstUrl(video.download_addr))) ||
    (music && (firstUrl(music.play_url) || firstUrl(music.playUrl)));
  if (hasMedia && (node.desc !== undefined || node.author || node.aweme_id || node.id)) return node;
  for (const key of Object.keys(node)) {
    const found = findAweme(node[key], depth + 1, seen);
    if (found) return found;
  }
  return null;
}

export function awemeToResult(aweme, videoId) {
  if (!aweme) return null;
  const video = aweme.video || {};
  const music = aweme.music || {};
  const author = aweme.author || {};
  const videoUrl =
    firstUrl(video.play_addr) || firstUrl(video.playAddr) || firstUrl(video.download_addr) || '';
  let audioUrl = firstUrl(music.play_url) || firstUrl(music.playUrl) || '';
  if (!audioUrl && videoUrl) {
    try {
      const embedded = new URL(videoUrl).searchParams.get('video_id') || '';
      if (/^https?:\/\//.test(embedded)) audioUrl = embedded;
    } catch (e) { /* keep original */ }
  }
  const cover =
    firstUrl(video.cover) || firstUrl(video.origin_cover) || firstUrl(video.dynamic_cover) ||
    firstUrl(music.cover_large) || firstUrl(music.cover_medium) || firstUrl(author.avatar_thumb) || '';
  const title =
    (music.title && String(music.title).trim()) ||
    (aweme.desc && String(aweme.desc).trim().slice(0, 80)) ||
    '抖音音乐';
  if (!audioUrl && !videoUrl) return null;
  return {
    ok: true,
    videoId: String(aweme.aweme_id || aweme.id || videoId || ''),
    title,
    author: String(author.nickname || music.author || ''),
    audioUrl,
    videoUrl,
    cover,
    notice: NOTICE,
  };
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&quot;/g, '"').replace(/&#34;/g, '"').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
}

// Extract embedded JSON blobs from share-page HTML (RENDER_DATA etc.).
export function parsePageHtml(html, videoId) {
  const candidates = [];
  const patterns = [
    /<script[^>]+id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/i,
    /<script[^>]+id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/i,
    /window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i,
    /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) candidates.push(m[1]);
  }
  // Fallback: any JSON-ish script containing play_addr
  if (!candidates.length) {
    for (const m of html.matchAll(/<script[^>]*>([\s\S]*?(?:play_addr|play_url)[\s\S]*?)<\/script>/gi)) {
      candidates.push(m[1]);
      if (candidates.length >= 3) break;
    }
  }
  for (const raw of candidates) {
    for (const variant of [raw, decodeURIComponentSafe(raw), decodeHtmlEntities(raw), decodeURIComponentSafe(decodeHtmlEntities(raw))]) {
      try {
        const data = JSON.parse(variant.trim());
        const result = awemeToResult(findAweme(data), videoId);
        if (result) return result;
      } catch (e) { /* try next variant */ }
    }
  }
  return null;
}
function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

async function tryItemInfoApi(fetchImpl, videoId) {
  if (!videoId) return null;
  const urls = [
    'https://www.iesdouyin.com/web/api/v2/aweme/iteminfo/?item_ids=' + videoId,
    'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=' + videoId + '&aid=6383',
  ];
  for (const u of urls) {
    try {
      const res = await fetchWithTimeout(fetchImpl, u, {
        headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/', Accept: 'application/json' },
      });
      if (!res.ok) continue;
      const data = await res.json();
      const result = awemeToResult(findAweme(data), videoId);
      if (result) return result;
    } catch (e) { /* try next */ }
  }
  return null;
}

export async function parseDouyin(input, fetchImpl = fetch) {
  const url = extractUrl(input);
  if (!url) throw Object.assign(new Error('没有识别到链接。'), { code: 'no_url', status: 400 });
  let host;
  try { host = new URL(url).hostname; } catch (e) {
    throw Object.assign(new Error('链接格式不正确。'), { code: 'bad_url', status: 400 });
  }
  if (!isDouyinHost(host)) {
    throw Object.assign(new Error('目前只支持抖音分享链接。'), { code: 'unsupported_host', status: 400 });
  }
  const { finalUrl, response } = await resolveShareUrl(fetchImpl, url);
  const videoId = videoIdFromUrl(finalUrl) || videoIdFromUrl(url);

  // Strategy 1: public item-info endpoints (when they answer).
  let result = await tryItemInfoApi(fetchImpl, videoId);
  if (result) return result;

  // Strategy 2: share-page embedded data. Reuse redirect-chain response if HTML,
  // otherwise fetch the canonical share page for the video id.
  let html = '';
  const ctype = response.headers.get('content-type') || '';
  if (response.ok && /text\/html/.test(ctype)) {
    html = await response.text();
    result = parsePageHtml(html, videoId);
    if (result) return result;
  }
  if (videoId) {
    const shareUrls = [
      'https://www.iesdouyin.com/share/slides/' + videoId + '/',
      'https://www.iesdouyin.com/share/video/' + videoId + '/',
      'https://www.douyin.com/video/' + videoId,
      'https://www.douyin.com/note/' + videoId,
    ];
    for (const su of shareUrls) {
      try {
        const res = await fetchWithTimeout(fetchImpl, su, {
          headers: { 'User-Agent': UA, Accept: 'text/html', Referer: 'https://www.douyin.com/' },
        });
        if (!res.ok) continue;
        result = parsePageHtml(await res.text(), videoId);
        if (result) return result;
      } catch (e) { /* try next */ }
    }
  }
  throw Object.assign(
    new Error('解析失败：平台可能已改版或拦截了服务器请求。请保存视频到相册后用「提取视频音频」导入。'),
    { code: 'parse_failed', status: 502 }
  );
}

const PROXY_HOST_SUFFIXES = [
  '.douyinvod.com', '.douyinpic.com', '.douyinstatic.com',
  '.byteimg.com', '.bytedance.com', '.snssdk.com', '.zjcdn.com', '.pstatp.com',
];
export function proxyAllowed(urlStr) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    return PROXY_HOST_SUFFIXES.some((s) => u.hostname === s.slice(1) || u.hostname.endsWith(s));
  } catch (e) { return false; }
}

async function handleProxy(request, origin, fetchImpl = fetch) {
  const target = new URL(request.url).searchParams.get('url') || '';
  if (!proxyAllowed(target)) return fail('代理只允许抖音媒体域名。', 403, origin, 'proxy_forbidden');
  const upstream = await fetchWithTimeout(fetchImpl, target, {
    headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/' },
  }, 30000);
  if (!upstream.ok) return fail('媒体下载失败（' + upstream.status + '），链接可能已过期，请重新解析。', 502, origin, 'proxy_upstream');
  const headers = new Headers(corsHeaders(origin));
  headers.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  const len = upstream.headers.get('content-length');
  if (len) headers.set('Content-Length', len);
  headers.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: 200, headers });
}


const TRANSCRIBE_MODEL = '@cf/openai/whisper-large-v3-turbo';
const TRANSCRIBE_MAX_BYTES = 20 * 1024 * 1024;
const TRANSCRIBE_PROMPT =
  '这是一段中文歌曲演唱。请逐句转录实际听到的歌词，保留重复歌词，不要翻译、总结或补写。';

/* Clean ASR lines: [[seconds,text],...] sorted, clamped >=0, empty and
   consecutive-duplicate lines dropped. */
export function cleanTranscribeLines(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!Array.isArray(item)) continue;
    const t = Number(item[0]);
    const text = String(item[1] == null ? '' : item[1]).replace(/\s+/g, ' ').trim();
    if (!Number.isFinite(t) || !text) continue;
    out.push([Math.max(0, Math.round(t * 100) / 100), text]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out.filter((line, i) => i === 0 || line[1] !== out[i - 1][1] || line[0] - out[i - 1][0] > 20);
}
export function segmentsToLines(segments) {
  return cleanTranscribeLines(
    (Array.isArray(segments) ? segments : []).map((seg) => [
      seg && (seg.start != null ? seg.start : seg.begin),
      seg && seg.text,
    ])
  );
}
export function parseVtt(vtt) {
  const lines = [];
  const blocks = String(vtt || '').replace(/\r\n/g, '\n').split(/\n\n+/);
  for (const block of blocks) {
    const m = block.match(/(\d+):(\d+):(\d+(?:\.\d+)?)\s*-->/);
    if (!m) continue;
    const start = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    const text = block
      .split('\n')
      .filter((l) => !l.includes('-->') && !/^\d+$/.test(l.trim()) && !/^WEBVTT/i.test(l.trim()))
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .trim();
    if (text) lines.push([start, text]);
  }
  return cleanTranscribeLines(lines);
}
export function transcribeResultToLines(result) {
  if (!result || typeof result !== 'object') return [];
  const fromSegments = segmentsToLines(result.segments);
  if (fromSegments.length) return fromSegments;
  if (result.vtt) return parseVtt(result.vtt);
  const text = String(result.text || '').trim();
  return text ? [[0, text]] : [];
}

async function handleTranscribe(request, origin, env) {
  if (!env || !env.AI || typeof env.AI.run !== 'function') {
    return fail('歌词转化服务未启用（缺少 AI 绑定）。', 501, origin, 'ai_binding_missing');
  }
  const ctype = (request.headers.get('content-type') || '').toLowerCase();
  if (ctype && !ctype.startsWith('audio/') && !ctype.startsWith('video/') &&
      !ctype.startsWith('application/octet-stream')) {
    return fail('请上传音频文件。', 400, origin, 'bad_audio_type');
  }
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > TRANSCRIBE_MAX_BYTES) {
    return fail('音频超过 20MB，无法转化。', 413, origin, 'audio_too_large');
  }
  let bytes;
  try {
    bytes = new Uint8Array(await request.arrayBuffer());
  } catch (e) {
    return fail('音频读取失败，请重试。', 400, origin, 'bad_audio');
  }
  if (!bytes.length) return fail('音频是空的。', 400, origin, 'bad_audio');
  if (bytes.length > TRANSCRIBE_MAX_BYTES) {
    return fail('音频超过 20MB，无法转化。', 413, origin, 'audio_too_large');
  }
  let result;
  try {
    result = await env.AI.run(TRANSCRIBE_MODEL, {
      audio: [...bytes],
      task: 'transcribe',
      language: 'zh',
      initial_prompt: TRANSCRIBE_PROMPT,
      vad_filter: false,
    });
  } catch (e) {
    return fail('歌词转化失败：' + String((e && e.message) || e || 'AI 服务异常'), 502, origin, 'transcribe_failed');
  }
  const lines = transcribeResultToLines(result);
  const text = String((result && result.text) || lines.map((l) => l[1]).join('\n')).trim();
  return json({
    ok: true,
    source: 'cloudflare_whisper',
    model: TRANSCRIBE_MODEL,
    language: 'zh',
    text,
    lines,
  }, 200, origin);
}

export async function handleRequest(request, fetchImpl = fetch, env = null) {
  const origin = request.headers.get('origin') || '';
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (url.pathname === '/health' || url.pathname === '/') {
    return json({ ok: true, service: 'ano-music-douyin-parse', version: 'V1.3.0', notice: NOTICE }, 200, origin);
  }
  if (url.pathname === '/proxy' && request.method === 'GET') {
    try { return await handleProxy(request, origin, fetchImpl); }
    catch (e) { return fail('媒体代理失败，请重新解析或保存到相册导入。', 502, origin, 'proxy_failed'); }
  }
  if (url.pathname === '/transcribe' && request.method === 'POST') {
    return handleTranscribe(request, origin, env);
  }
  if (url.pathname === '/parse' && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch (e) { return fail('请求格式不正确。', 400, origin, 'bad_json'); }
    try {
      const result = await parseDouyin(body && (body.url || body.text), fetchImpl);
      const base = url.origin;
      if (result.audioUrl) result.proxyAudioUrl = base + '/proxy?url=' + encodeURIComponent(result.audioUrl);
      if (result.videoUrl) result.proxyVideoUrl = base + '/proxy?url=' + encodeURIComponent(result.videoUrl);
      return json(result, 200, origin);
    } catch (e) {
      return fail(e.message || '解析失败。', e.status || 502, origin, e.code);
    }
  }
  return fail('Not found', 404, origin, 'not_found');
}

export default {
  fetch(request, env) { return handleRequest(request, fetch, env); },
};
