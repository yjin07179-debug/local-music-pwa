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
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, X-Ano-Duration, X-Ano-Source-Duration',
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


/* ===== Audio-only extraction (V2.2.0) =====
   Douyin MP4 interleaves ~1 AAC sample per chunk among video data
   (青衣: 13724 audio chunks scattered over 153MB), so client-side
   sparse Range would need >10k requests. Instead the server streams
   the source once, keeps only AAC sample bytes and remuxes them into
   an M4A (no decode, no re-encode): the phone downloads ~5MB audio,
   never the video. Requires faststart MP4 (moov before mdat, the
   Douyin norm); anything else returns audio_unsupported and the app
   falls back to the old whole-file path with integrity checks. */
function mp4Boxes(u8, start, end) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const out = [];
  let o = start;
  while (o + 8 <= end) {
    let size = dv.getUint32(o);
    const type = String.fromCharCode(u8[o + 4], u8[o + 5], u8[o + 6], u8[o + 7]);
    let hdr = 8;
    if (size === 1) { size = Number(dv.getBigUint64(o + 8)); hdr = 16; }
    else if (size === 0) size = end - o;
    if (size < hdr) break;
    out.push({ type, start: o, size, hdr, end: o + size });
    o += size;
  }
  return out;
}
function mp4Find(u8, start, end, type) {
  return mp4Boxes(u8, start, end).find((b) => b.type === type) || null;
}
export function parseMp4AudioTrack(u8, baseOffset, totalSize) {
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const moov = mp4Find(u8, 0, u8.length, 'moov');
  if (!moov || moov.end > u8.length) throw Object.assign(new Error('moov 不完整'), { code: 'audio_unsupported' });
  for (const trak of mp4Boxes(u8, moov.start + moov.hdr, moov.end).filter((b) => b.type === 'trak')) {
    const mdia = mp4Find(u8, trak.start + trak.hdr, trak.end, 'mdia');
    if (!mdia) continue;
    const hdlr = mp4Find(u8, mdia.start + mdia.hdr, mdia.end, 'hdlr');
    if (!hdlr || String.fromCharCode(u8[hdlr.start + 16], u8[hdlr.start + 17], u8[hdlr.start + 18], u8[hdlr.start + 19]) !== 'soun') continue;
    const mdhd = mp4Find(u8, mdia.start + mdia.hdr, mdia.end, 'mdhd');
    const minf = mp4Find(u8, mdia.start + mdia.hdr, mdia.end, 'minf');
    const stbl = minf && mp4Find(u8, minf.start + minf.hdr, minf.end, 'stbl');
    if (!mdhd || !stbl) continue;
    const ver = u8[mdhd.start + 8];
    const timescale = ver ? dv.getUint32(mdhd.start + 28) : dv.getUint32(mdhd.start + 20);
    const durationUnits = ver ? Number(dv.getBigUint64(mdhd.start + 32)) : dv.getUint32(mdhd.start + 24);
    const stsd = mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'stsd');
    const stts = mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'stts');
    const stsc = mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'stsc');
    const stsz = mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'stsz');
    const stco = mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'stco') || mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'co64');
    const ctts = mp4Find(u8, stbl.start + stbl.hdr, stbl.end, 'ctts');
    if (!stsd || !stts || !stsc || !stsz || !stco) continue;
    const entryType = String.fromCharCode(u8[stsd.start + 20], u8[stsd.start + 21], u8[stsd.start + 22], u8[stsd.start + 23]);
    if (entryType !== 'mp4a') throw Object.assign(new Error('音轨不是 AAC: ' + entryType), { code: 'audio_unsupported' });
    const sampleSize = dv.getUint32(stsz.start + 12);
    const sampleCount = dv.getUint32(stsz.start + 16);
    const sizes = [];
    for (let i = 0; i < sampleCount; i++) sizes.push(sampleSize || dv.getUint32(stsz.start + 20 + i * 4));
    const durations = [];
    const sttsCount = dv.getUint32(stts.start + 12);
    for (let i = 0; i < sttsCount; i++) {
      const n = dv.getUint32(stts.start + 16 + i * 8), d = dv.getUint32(stts.start + 20 + i * 8);
      for (let k = 0; k < n; k++) durations.push(d);
    }
    let ctoffs = null;
    if (ctts) {
      ctoffs = [];
      const cttsCount = dv.getUint32(ctts.start + 12);
      for (let i = 0; i < cttsCount; i++) {
        const n = dv.getUint32(ctts.start + 16 + i * 8), d = dv.getUint32(ctts.start + 20 + i * 8);
        for (let k = 0; k < n; k++) ctoffs.push(d);
      }
      if (ctoffs.length !== sampleCount) ctoffs = null;
    }
    const chunkCount = dv.getUint32(stco.start + 12);
    const chunkOffsets = [];
    for (let i = 0; i < chunkCount; i++) {
      chunkOffsets.push(stco.type === 'co64'
        ? Number(dv.getBigUint64(stco.start + 16 + i * 8))
        : dv.getUint32(stco.start + 16 + i * 4));
    }
    const stscEntries = [];
    const stscCount = dv.getUint32(stsc.start + 12);
    for (let i = 0; i < stscCount; i++) {
      stscEntries.push({
        firstChunk: dv.getUint32(stsc.start + 16 + i * 12),
        perChunk: dv.getUint32(stsc.start + 20 + i * 12),
      });
    }
    const samples = [];
    let si = 0;
    for (let c = 0; c < chunkCount && si < sampleCount; c++) {
      let per = 1;
      for (const e of stscEntries) if (e.firstChunk <= c + 1) per = e.perChunk;
      let off = chunkOffsets[c];
      for (let k = 0; k < per && si < sampleCount; k++, si++) {
        samples.push({ offset: off, size: sizes[si], dur: durations[si] || 1024, cto: ctoffs ? ctoffs[si] : 0 });
        off += sizes[si];
      }
    }
    if (samples.length !== sampleCount) throw Object.assign(new Error('sample 表不完整'), { code: 'audio_unsupported' });
    if (totalSize) {
      for (const s of samples) {
        if (s.offset < 0 || s.offset + s.size > totalSize) throw Object.assign(new Error('sample 越界'), { code: 'audio_unsupported' });
      }
    }
    let mediaTime = 0;
    const edts = mp4Find(u8, trak.start + trak.hdr, trak.end, 'edts');
    const elst = edts && mp4Find(u8, edts.start + edts.hdr, edts.end, 'elst');
    if (elst && dv.getUint32(elst.start + 12) >= 1 && u8[elst.start + 8] === 0) {
      mediaTime = dv.getInt32(elst.start + 20);
      if (mediaTime < 0) mediaTime = 0;
    }
    return {
      timescale, durationUnits,
      durationSec: timescale ? durationUnits / timescale : 0,
      stsd: u8.slice(stsd.start, stsd.end),
      samples, hasCtts: !!ctoffs, mediaTime,
    };
  }
  throw Object.assign(new Error('没有 AAC 音轨'), { code: 'audio_unsupported' });
}
function concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
function mp4Box(type, payload) {
  const out = new Uint8Array(8 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}
function u32s(vals) {
  const out = new Uint8Array(vals.length * 4);
  const dv = new DataView(out.buffer);
  vals.forEach((v, i) => dv.setUint32(i * 4, v >>> 0));
  return out;
}
export function buildM4aHeader(info, keepCount) {
  const samples = info.samples.slice(0, keepCount);
  const durUnits = samples.reduce((a, s) => a + s.dur, 0);
  const durMs = Math.round(durUnits * 1000 / info.timescale);
  const audioBytes = samples.reduce((a, s) => a + s.size, 0);
  const runs = (vals) => {
    const out = [];
    for (const v of vals) {
      if (out.length && out[out.length - 1][1] === v) out[out.length - 1][0]++;
      else out.push([1, v]);
    }
    return out;
  };
  const sttsRuns = runs(samples.map((s) => s.dur));
  const ftyp = mp4Box('ftyp', concatBytes([
    new TextEncoder().encode('M4A '), u32s([0]),
    new TextEncoder().encode('M4A mp42isom'),
  ]));
  const buildMoov = (chunkOffset) => {
    const mvhd = mp4Box('mvhd', concatBytes([u32s([0, 0, 0, 1000, durMs, 0x00010000, 0x01000000, 0, 0,
      0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000, 0, 0, 0, 0, 0, 0, 2])]));
    const tkhd = mp4Box('tkhd', concatBytes([u32s([7, 0, 0, 1, 0, durMs, 0, 0, 0, 0,
      0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000, 0, 0])]));
    /* tkhd volume field: patch bytes 36..37 of payload (after size/type/version) */
    const tkhdDv = new DataView(tkhd.buffer, tkhd.byteOffset, tkhd.byteLength);
    tkhdDv.setUint16(8 + 36, 0x0100);
    const edts = info.mediaTime > 0
      ? mp4Box('edts', mp4Box('elst', concatBytes([u32s([0, 1, durMs, info.mediaTime, 0x00010000])])))
      : new Uint8Array(0);
    const mdhd = mp4Box('mdhd', concatBytes([u32s([0, 0, 0, info.timescale, durUnits, 0x55c40000])]));
    const hdlr = mp4Box('hdlr', concatBytes([u32s([0, 0]),
      new TextEncoder().encode('soun'), u32s([0, 0, 0]),
      new TextEncoder().encode('SoundHandler\0')]));
    const smhd = mp4Box('smhd', u32s([0, 0]));
    const dinf = mp4Box('dinf', mp4Box('dref', concatBytes([u32s([0, 1]),
      mp4Box('url ', u32s([1]))])));
    const stts = mp4Box('stts', concatBytes([u32s([0, sttsRuns.length]),
      u32s(sttsRuns.flat())]));
    const stsc = mp4Box('stsc', u32s([0, 1, 1, samples.length, 1]));
    const stsz = mp4Box('stsz', concatBytes([u32s([0, 0, samples.length]),
      u32s(samples.map((s) => s.size))]));
    const stco = mp4Box('stco', u32s([0, 1, chunkOffset]));
    let ctts = new Uint8Array(0);
    if (info.hasCtts) {
      const cttsRuns = runs(samples.map((s) => s.cto));
      ctts = mp4Box('ctts', concatBytes([u32s([0, cttsRuns.length]), u32s(cttsRuns.flat())]));
    }
    const stbl = mp4Box('stbl', concatBytes([info.stsd, stts, stsc, stsz, stco, ctts]));
    const minf = mp4Box('minf', concatBytes([smhd, dinf, stbl]));
    const mdia = mp4Box('mdia', concatBytes([mdhd, hdlr, minf]));
    const trak = mp4Box('trak', concatBytes([tkhd, edts, mdia]));
    return mp4Box('moov', concatBytes([mvhd, trak]));
  };
  const moovLen = buildMoov(0).length;
  const moov = buildMoov(ftyp.length + moovLen + 8);
  const mdatHeader = new Uint8Array(8);
  new DataView(mdatHeader.buffer).setUint32(0, 8 + audioBytes);
  mdatHeader.set(new TextEncoder().encode('mdat'), 4);
  return {
    header: concatBytes([ftyp, moov, mdatHeader]),
    durationSec: durUnits / info.timescale,
    audioBytes, samples,
  };
}
async function fetchRangeBytes(fetchImpl, target, start, end) {
  const res = await fetchImpl(target, {
    headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/', Range: 'bytes=' + start + '-' + end },
  });
  if (res.status !== 206) {
    try { if (res.body) await res.body.cancel(); } catch (e) { /* ignore */ }
    throw Object.assign(new Error('源站不支持 Range'), { code: 'audio_unsupported' });
  }
  const cr = res.headers.get('content-range') || '';
  const m = cr.match(/bytes (\d+)-(\d+)\/(\d+)/);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (!m || Number(m[1]) !== start || buf.length !== Number(m[2]) - Number(m[1]) + 1) {
    throw Object.assign(new Error('Range 响应不完整'), { code: 'audio_unsupported' });
  }
  return { buf, total: Number(m[3]) };
}
async function handleAudio(request, origin, fetchImpl = fetch) {
  const params = new URL(request.url).searchParams;
  const target = params.get('url') || '';
  if (!proxyAllowed(target)) return fail('代理只允许抖音媒体域名。', 403, origin, 'proxy_forbidden');
  const trim = Math.min(10, Math.max(0, Number(params.get('trim')) || 0));
  let info, totalSize;
  try {
    const head = await fetchRangeBytes(fetchImpl, target, 0, 1048575);
    totalSize = head.total;
    let buf = head.buf;
    const top = mp4Boxes(buf, 0, buf.length);
    const moov = top.find((b) => b.type === 'moov');
    const mdat = top.find((b) => b.type === 'mdat');
    if (!moov) return fail('视频不是 faststart 格式，无法只提取音频。', 422, origin, 'audio_unsupported');
    if (mdat && mdat.start < moov.start) return fail('视频不是 faststart 格式，无法只提取音频。', 422, origin, 'audio_unsupported');
    if (moov.end > buf.length) {
      const more = await fetchRangeBytes(fetchImpl, target, 0, moov.end - 1);
      buf = more.buf;
    }
    info = parseMp4AudioTrack(buf, 0, totalSize);
  } catch (e) {
    if (e && e.code === 'audio_unsupported') return fail(e.message, 422, origin, 'audio_unsupported');
    return fail('音频提取失败：' + String((e && e.message) || e), 502, origin, 'audio_failed');
  }
  let keep = info.samples.length;
  if (trim > 0 && info.durationSec > trim + 4) {
    const keepUnits = info.durationUnits - trim * info.timescale;
    let acc = 0;
    keep = 0;
    while (keep < info.samples.length && acc < keepUnits) { acc += info.samples[keep].dur; keep++; }
  }
  const built = buildM4aHeader(info, keep);
  const intervals = [];
  for (const s of built.samples) {
    const last = intervals[intervals.length - 1];
    if (last && s.offset <= last.end) last.end = Math.max(last.end, s.offset + s.size);
    else intervals.push({ start: s.offset, end: s.offset + s.size });
  }
  const upstream = await fetchImpl(target, {
    headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/' },
  });
  if (!upstream.ok || !upstream.body) {
    return fail('媒体下载失败（' + upstream.status + '），链接可能已过期，请重新解析。', 502, origin, 'proxy_upstream');
  }
  const stream = new ReadableStream({
    async start(controller) {
      try {
        controller.enqueue(built.header);
        const reader = upstream.body.getReader();
        let pos = 0, idx = 0, emitted = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunkStart = pos, chunkEnd = pos + value.length;
          pos = chunkEnd;
          while (idx < intervals.length && intervals[idx].end <= chunkStart) idx++;
          for (let i = idx; i < intervals.length && intervals[i].start < chunkEnd; i++) {
            const s = Math.max(intervals[i].start, chunkStart);
            const e = Math.min(intervals[i].end, chunkEnd);
            if (e > s) {
              controller.enqueue(value.subarray(s - chunkStart, e - chunkStart));
              emitted += e - s;
            }
          }
        }
        if (pos !== totalSize || emitted !== built.audioBytes) {
          controller.error(new Error('源文件下载不完整 ' + pos + '/' + totalSize));
          return;
        }
        controller.close();
      } catch (e) {
        try { controller.error(e); } catch (_) { /* already closed */ }
      }
    },
  });
  const headers = new Headers(corsHeaders(origin));
  headers.set('Content-Type', 'audio/mp4');
  headers.set('Content-Length', String(built.header.length + built.audioBytes));
  headers.set('X-Ano-Duration', built.durationSec.toFixed(3));
  headers.set('X-Ano-Source-Duration', info.durationSec.toFixed(3));
  headers.set('Cache-Control', 'no-store');
  return new Response(stream, { status: 200, headers });
}

async function handleProxy(request, origin, fetchImpl = fetch) {
  const target = new URL(request.url).searchParams.get('url') || '';
  if (!proxyAllowed(target)) return fail('代理只允许抖音媒体域名。', 403, origin, 'proxy_forbidden');
  const range = request.headers.get('range');
  const upstream = await fetchWithTimeout(fetchImpl, target, {
    headers: { 'User-Agent': UA, Referer: 'https://www.douyin.com/', ...(range ? { Range: range } : {}) },
  }, 30000);
  if (!upstream.ok) return fail('媒体下载失败（' + upstream.status + '），链接可能已过期，请重新解析。', 502, origin, 'proxy_upstream');
  const headers = new Headers(corsHeaders(origin));
  headers.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  const len = upstream.headers.get('content-length');
  if (len) headers.set('Content-Length', len);
  const cr = upstream.headers.get('content-range');
  if (cr) headers.set('Content-Range', cr);
  if (upstream.headers.get('accept-ranges')) headers.set('Accept-Ranges', upstream.headers.get('accept-ranges'));
  headers.set('Cache-Control', 'no-store');
  return new Response(upstream.body, { status: upstream.status === 206 ? 206 : 200, headers });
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
  if (url.pathname === '/audio' && request.method === 'GET') {
    try { return await handleAudio(request, origin, fetchImpl); }
    catch (e) { return fail('音频提取失败，请重新解析。', 502, origin, 'audio_failed'); }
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
