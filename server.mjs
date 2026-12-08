/**
 * 瞬乐 Web —— 单文件 Node 服务（替代 Cloudflare Pages 的静态托管 + functions/ 代理）
 *
 * 运行：node server.mjs          （默认 8080 端口，可用 PORT 环境变量覆盖）
 * 依赖：仅 Node 18+ 内置模块（http / fs / path / crypto / stream）
 *
 * 职责：
 *   1. 静态托管：根 index.html（落地页） + /open/ Vue 应用（子路由回退到 open/index.html）
 *   2. 反向代理：等价复刻原 functions/ 下 13 个 Cloudflare Pages Functions
 *   3. 通用 CORS / 缓存头 / Range / HEAD 支持
 *   4. /ping 健康探针，供客户端做多线路测速择优
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || process.env.SERVER_PORT || 27111);
const HOST = process.env.HOST || '0.0.0.0';
const EDGE_TAG = process.env.EDGE_TAG || 'altare';

const UA_MOBILE =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Mobile Safari/537.36';

// 改成：平台已自带 CORS 时，设环境变量 DISABLE_APP_CORS=1 关闭应用层
const CORS = process.env.DISABLE_APP_CORS === '1' ? {} : {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
  'access-control-allow-headers': '*',
  'access-control-max-age': '86400',
};

/* ------------------------------------------------------------------ *
 * 工具函数
 * ------------------------------------------------------------------ */

const isHttpUrl = (s) => /^https?:\/\//i.test(s);

function safeUrl(input) {
  try {
    return new URL(input);
  } catch {
    return null;
  }
}

/** 上游域名与当前主机相同则拒绝，避免自环 */
function loopBlocked(url, upstream, res) {
  const up = safeUrl(upstream);
  if (!up) return sendText(res, 500, `Invalid upstream URL: ${upstream}`);
  if (up.host === url.host) return sendText(res, 508, 'Loop blocked: upstream equals current host');
  return null;
}

function allowedHost(hostname, patterns) {
  return patterns.some((re) => re.test(hostname));
}

function sendText(res, status, text, extra = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    ...CORS,
    ...extra,
  });
  res.end(text);
}

function sendJson(res, status, obj, extra = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...CORS,
    ...extra,
  });
  res.end(JSON.stringify(obj));
}

/** 只保留可安全透传的上游响应头 */
function pickResponseHeaders(upstreamRes, overrides = {}) {
  const h = {};
  for (const name of [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'etag',
    'last-modified',
    'content-disposition',
  ]) {
    const v = upstreamRes.headers.get(name);
    if (v) h[name] = v;
  }
  // 上游若返回压缩内容，resp.body 已被 fetch 解码，此时透传的 content-length
  // 是压缩后长度，会导致客户端收到「声明长度 > 实际字节」而断流（HTTP/2 报
  // ERR_HTTP2_PROTOCOL_ERROR）。丢掉长度，交给 chunked 输出。
  const enc = (upstreamRes.headers.get('content-encoding') || '').toLowerCase();
  if (enc && enc !== 'identity') delete h['content-length'];
  return Object.assign(h, CORS, overrides);
}

/** 把 Node 请求体转成 fetch 可用的流 */
function requestBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  return Readable.toWeb(req);
}

async function streamToNode(webStream, res) {
  if (!webStream) return res.end();
  for await (const chunk of webStream) res.write(chunk);
  res.end();
}

/** 读取请求体为 Buffer（用于需要重复发送的 POST 重试） */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 30000);

/** 带超时的 fetch：上游卡住时快速失败，不拖住连接。
 *  统一要求 identity，避免上游 gzip 后与 content-length 对不上。 */
const fetchT = (url, init = {}) => {
  const headers = { ...(init.headers || {}) };
  if (!headers['accept-encoding']) headers['accept-encoding'] = 'identity';
  return fetch(url, { ...init, headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
};

/* ------------------------------------------------------------------ *
 * 代理实现（逐个对应原 functions 文件）
 * ------------------------------------------------------------------ */

/** /boluo-api  —— 等价 functions/boluo-api/[[path]].js */
async function proxyBoluoApi(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /boluo-api/');

  const rawUpstream =
    req.headers['x-upstream-origin'] ||
    process.env.BOLUO_API_UPSTREAM_ORIGIN ||
    'https://g5vhof2p7u1k.srrapocybl.cc';
  let base = rawUpstream.replace(/\/$/, '');

  const aliases = { '4optqx5wc17g.swizmpfobl.cc': 'g5vhof2p7u1k.srrapocybl.cc' };
  const parsed = safeUrl(base);
  if (!parsed) return sendText(res, 500, `Invalid upstream URL: ${base}`);
  if (aliases[parsed.host]) base = `https://${aliases[parsed.host]}`;

  const blocked = loopBlocked(url, base, res);
  if (blocked) return blocked;

  const upstreamUrl = `${base}/${parts.join('/')}${url.search}`;
  const headers = {
    accept: req.headers.accept || 'application/json, text/plain, */*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${base}/`,
    origin: base,
    'user-agent': UA_MOBILE,
  };
  for (const name of ['content-type', 'uuid', 'channel-code', 'platform']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }

  try {
    const upstreamRes = await fetchT(upstreamUrl, {
      method: req.method,
      headers,
      body: requestBody(req),
      duplex: 'half',
    });
    res.writeHead(upstreamRes.status, pickResponseHeaders(upstreamRes, { 'cache-control': 'no-store' }));
    await streamToNode(upstreamRes.body, res);
  } catch (err) {
    sendText(res, 502, `Upstream request failed: ${err.message}`);
  }
}

/** 通用「图片 / 播放」动态上游代理：/boluo-img、/boluo-static、/xj-play */
async function proxySimple(req, res, url, parts, route) {
  const { prefix, defaultUpstream, defaultReferer, allowPatterns, fallbacks, passthrough } = route;
  if (!parts.length) return sendText(res, 400, `Missing path after ${prefix}/`);

  const queryUpstream = url.searchParams.get('x-upstream-origin');
  const queryReferer = url.searchParams.get('x-referer-domain');
  const upstream =
    queryUpstream ||
    req.headers['x-upstream-origin'] ||
    process.env[route.envUpstream] ||
    defaultUpstream;
  const base = String(upstream).replace(/\/$/, '');

  const blocked = loopBlocked(url, base, res);
  if (blocked) return blocked;

  if (allowPatterns && !allowedHost(safeUrl(base)?.hostname || '', allowPatterns)) {
    return sendText(res, 403, 'Upstream not allowed', { 'access-control-allow-origin': '*' });
  }

  const refererDomain =
    queryReferer || req.headers['x-referer-domain'] || process.env[route.envReferer] || defaultReferer;

  // 控制参数不下发上游
  url.searchParams.delete('x-upstream-origin');
  url.searchParams.delete('x-referer-domain');

  const upstreamUrl = `${base}/${parts.join('/')}${url.search}`;

  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${refererDomain}/`,
    origin: refererDomain,
    'user-agent': req.headers['user-agent'] || UA_MOBILE,
  };
  for (const name of ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  for (const name of passthrough || []) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  if (req.headers.range) headers.range = req.headers.range;
  if (req.headers['if-range']) headers['if-range'] = req.headers['if-range'];

  const candidates = [...new Set([base, ...(fallbacks || [])])];
  let upstreamRes = null;
  for (const candidate of candidates) {
    try {
      const r = await fetchT(`${candidate}/${parts.join('/')}${url.search}`, { method: 'GET', headers });
      upstreamRes = r;
      const needFallback = r.status === 423 || r.status === 403 || r.status >= 500;
      if (!needFallback || candidate === candidates.at(-1)) break;
      console.warn(`[${prefix}] upstream ${candidate} -> ${r.status}, trying fallback`);
    } catch (err) {
      console.warn(`[${prefix}] upstream ${candidate} error:`, err.message);
      if (candidate === candidates.at(-1)) return sendText(res, 502, `Upstream error: ${err.message}`);
    }
  }

  const ok = upstreamRes.status >= 200 && upstreamRes.status < 300;
  res.writeHead(
    upstreamRes.status,
    pickResponseHeaders(upstreamRes, ok ? { 'cache-control': 'public, max-age=86400' } : {}),
  );
  await streamToNode(upstreamRes.body, res);
}

/** /boluo-play —— HLS 播放列表改写 */
async function proxyBoluoPlay(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /boluo-play/');

  const base = (
    url.searchParams.get('x-upstream-origin') ||
    req.headers['x-upstream-origin'] ||
    process.env.UPSTREAM_ORIGIN ||
    'https://bltenvpic.bfjfwj.cn'
  ).replace(/\/$/, '');
  const blocked = loopBlocked(url, base, res);
  if (blocked) return blocked;

  const refererDomain =
    url.searchParams.get('x-referer-domain') ||
    req.headers['x-referer-domain'] ||
    process.env.REFERER_DOMAIN ||
    'https://4optqx5wc17g.swizmpfobl.cc';

  url.searchParams.delete('x-upstream-origin');
  url.searchParams.delete('x-referer-domain');
  const upstreamUrl = `${base}/${parts.join('/')}${url.search}`;

  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${refererDomain}/`,
    origin: refererDomain,
    'user-agent': req.headers['user-agent'] || UA_MOBILE,
    uuid: 'baef75165e1d41b190d379e1533ef699',
    platform: '3',
  };
  for (const name of ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  if (req.headers.range) headers.range = req.headers.range;
  if (req.headers['if-range']) headers['if-range'] = req.headers['if-range'];

  const upstreamRes = await fetchT(upstreamUrl, { method: 'GET', headers });
  const ct = upstreamRes.headers.get('content-type') || '';
  const isPlaylist = ct.includes('mpegurl') || upstreamUrl.split('?')[0].endsWith('.m3u8');

  if (isPlaylist && upstreamRes.ok) {
    const control = new URLSearchParams({
      'x-upstream-origin': base,
      'x-referer-domain': refererDomain,
    }).toString();
    const text = await upstreamRes.text();
    const rewritten = text
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          if (trimmed.startsWith('#EXT-X-KEY') && trimmed.includes('URI="')) {
            return trimmed.replace(/URI="([^"]+)"/, (_m, uri) => {
              if (isHttpUrl(uri)) return `URI="${uri}"`;
              return `URI="${uri}${uri.includes('?') ? '&' : '?'}${control}"`;
            });
          }
          return line;
        }
        if (isHttpUrl(trimmed)) return line;
        return `${line}${trimmed.includes('?') ? '&' : '?'}${control}`;
      })
      .join('\n');

    const outHeaders = pickResponseHeaders(upstreamRes, { 'content-type': 'application/vnd.apple.mpegurl' });
    delete outHeaders['content-length'];
    outHeaders['content-length'] = Buffer.byteLength(rewritten);
    res.writeHead(upstreamRes.status, outHeaders);
    res.end(rewritten);
    return;
  }

  res.writeHead(upstreamRes.status, pickResponseHeaders(upstreamRes));
  await streamToNode(upstreamRes.body, res);
}

/** /caoliu-api —— 允许 POST、403 时换上游 referer 重试 */
async function proxyCaoliuApi(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /caoliu-api/');

  const upstream = (
    url.searchParams.get('x-upstream-origin') ||
    req.headers['x-upstream-origin'] ||
    process.env.CAOLIU_API_UPSTREAM ||
    'https://jsonbfq5.alwaifu.com'
  ).replace(/\/$/, '');
  const referer =
    url.searchParams.get('x-referer-domain') ||
    req.headers['x-referer-domain'] ||
    process.env.CAOLIU_REFERER ||
    'https://cqihhj842.938674.online';

  const blocked = loopBlocked(url, upstream, res);
  if (blocked) return blocked;

  const upHost = safeUrl(upstream)?.hostname || '';
  const allowEnv = (process.env.CAOLIU_API_ALLOWED || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const ok = allowEnv.length
    ? allowEnv.includes(upHost)
    : /^(.+\.)?alwaifu\.com$/i.test(upHost) || /^search\d*\.sebxz\.com$/i.test(upHost);
  if (!ok) return sendText(res, 403, 'Upstream not allowed', { 'access-control-allow-origin': '*' });

  url.searchParams.delete('x-upstream-origin');
  url.searchParams.delete('x-referer-domain');
  const upstreamUrl = `${upstream}/${parts.join('/')}${url.search}`;

  const headers = {
    accept: req.headers.accept || 'application/json, text/plain, */*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${referer}/`,
    origin: referer,
    'user-agent': req.headers['user-agent'] || UA_MOBILE,
  };
  if (req.headers.trackid) headers.trackid = req.headers.trackid;
  if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];

  const method = req.method === 'POST' ? 'POST' : 'GET';
  const body = method === 'POST' ? await readBody(req) : undefined;

  let upstreamRes = await fetchT(upstreamUrl, { method, headers, body });
  if (upstreamRes.status === 403 && referer !== upstream) {
    const retryHeaders = { ...headers, referer: `${upstream}/`, origin: upstream };
    upstreamRes = await fetchT(upstreamUrl, { method, headers: retryHeaders, body });
  }

  const okRes = upstreamRes.ok;
  res.writeHead(upstreamRes.status, pickResponseHeaders(upstreamRes, okRes ? { 'cache-control': 'public, max-age=60' } : {}));
  await streamToNode(upstreamRes.body, res);
}

/** /caoliu-img —— 支持 merge=1 合并三段 Base64 分片 */
async function proxyCaoliuImg(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /caoliu-img/');

  const upstream = (
    url.searchParams.get('x-upstream-origin') ||
    req.headers['x-upstream-origin'] ||
    process.env.CAOLIU_IMG_UPSTREAM ||
    'https://mstatic2.alwaifu.com'
  ).replace(/\/$/, '');
  const referer =
    url.searchParams.get('x-referer-domain') ||
    req.headers['x-referer-domain'] ||
    process.env.CAOLIU_REFERER ||
    'https://cqihhj842.938674.online';

  const blocked = loopBlocked(url, upstream, res);
  if (blocked) return blocked;

  const upHost = safeUrl(upstream)?.hostname || '';
  const allowEnv = (process.env.CAOLIU_IMG_ALLOWED || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = allowEnv.length ? allowEnv.includes(upHost) : /^(.+\.)?alwaifu\.com$/i.test(upHost);
  if (!ok) return sendText(res, 403, 'Upstream not allowed');

  const merge = url.searchParams.get('merge') === '1';
  url.searchParams.delete('x-upstream-origin');
  url.searchParams.delete('x-referer-domain');
  url.searchParams.delete('merge');

  const headers = {
    accept: req.headers.accept || '*/*',
    referer: `${referer}/`,
    origin: referer,
    'user-agent': req.headers['user-agent'] || UA_MOBILE,
  };

  if (merge) {
    const noQuery = parts.join('/').split('?')[0];
    const dot = noQuery.lastIndexOf('.');
    const base = dot === -1 ? noQuery : noQuery.slice(0, dot);
    try {
      const chunks = await Promise.all(
        ['13', '23', '33'].map(async (part) => {
          const r = await fetchT(`${upstream}/${base}_${part}.txt`, { headers });
          if (!r.ok) throw new Error(`part ${part}: ${r.status}`);
          return (await r.text()).slice(2);
        }),
      );
      const cleaned = chunks.join('').replace(/[^A-Za-z0-9+/=]/g, '');
      const bytes = Buffer.from(cleaned, 'base64');
      const type =
        bytes[0] === 0x89 && bytes[1] === 0x50 ? 'image/png'
        : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg'
        : bytes[0] === 0x47 && bytes[1] === 0x49 ? 'image/gif'
        : 'image/jpeg';
      res.writeHead(200, {
        'content-type': type,
        'cache-control': 'public, max-age=86400',
        ...CORS,
      });
      return res.end(bytes);
    } catch (err) {
      return sendText(res, 502, `Merge failed: ${err.message}`);
    }
  }

  const upstreamRes = await fetchT(`${upstream}/${parts.join('/')}${url.search}`, { headers });
  const okRes = upstreamRes.ok;
  res.writeHead(upstreamRes.status, pickResponseHeaders(upstreamRes, okRes ? { 'cache-control': 'public, max-age=86400' } : {}));
  await streamToNode(upstreamRes.body, res);
}

/** /caoliu-play —— CDN 签名 + m3u8 全量改写 */
async function proxyCaoliuPlay(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /caoliu-play/');

  const base = (
    url.searchParams.get('x-upstream-origin') ||
    req.headers['x-upstream-origin'] ||
    process.env.CAOLIU_UPSTREAM_ORIGIN ||
    'https://videos.yngte.com:65443'
  ).replace(/\/$/, '');
  const blocked = loopBlocked(url, base, res);
  if (blocked) return blocked;

  const upHost = safeUrl(base)?.hostname || '';
  const allowEnv = (process.env.CAOLIU_PLAY_ALLOWED || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = allowEnv.length ? allowEnv.includes(upHost) : /^(.+\.)?yngte\.com$/i.test(upHost);
  if (!ok) return sendText(res, 403, 'Upstream not allowed', { 'access-control-allow-origin': '*' });

  const refererDomain =
    url.searchParams.get('x-referer-domain') ||
    req.headers['x-referer-domain'] ||
    process.env.REFERER_DOMAIN ||
    'https://cqihhj842.938674.online';

  const privateKey =
    url.searchParams.get('x-private-key') ||
    req.headers['x-private-key'] ||
    'zH3JDuCRXVGa3na7xbOqpx1bw6DAkbTP';

  url.searchParams.delete('x-upstream-origin');
  url.searchParams.delete('x-referer-domain');
  url.searchParams.delete('x-private-key');

  const upstreamUrlObj = new URL(`${base}/${parts.join('/')}${url.search}`);
  const ts = Math.floor(Date.now() / 1000);
  const rand = crypto.randomBytes(16).toString('hex'); // 32 位十六进制
  const uid = '0';
  const sign = `${ts}-${rand}-${uid}-${sha256(`${upstreamUrlObj.pathname}-${ts}-${rand}-${uid}-${privateKey}`)}`;
  upstreamUrlObj.searchParams.set('auth_key_sigh', sign);
  const upstreamUrl = upstreamUrlObj.toString();

  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${refererDomain}/`,
    origin: refererDomain,
    'user-agent': req.headers['user-agent'] || UA_MOBILE,
  };
  for (const name of ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  if (req.headers.range) headers.range = req.headers.range;
  if (req.headers['if-range']) headers['if-range'] = req.headers['if-range'];

  const isM3u8 = url.pathname.toLowerCase().endsWith('.m3u8');
  const upstreamRes = await fetchT(upstreamUrl, { method: 'GET', headers });

  if (isM3u8 && upstreamRes.ok) {
    let content = await upstreamRes.text();
    const currentPath = `/${parts.join('/')}`;
    const dirPath = currentPath.substring(0, currentPath.lastIndexOf('/') + 1);
    const control = new URLSearchParams({
      'x-upstream-origin': base,
      'x-referer-domain': refererDomain,
      'x-private-key': privateKey,
    }).toString();

    const proxyUri = (uri) => {
      if (isHttpUrl(uri)) return uri;
      const fullPath = uri.startsWith('/') ? uri : dirPath + uri;
      return `/caoliu-play${fullPath}${fullPath.includes('?') ? '&' : '?'}${control}`;
    };

    content = content
      .split('\n')
      .map((line) => {
        const trimmed = line.trim();
        if (!trimmed) return line;
        if (trimmed.startsWith('#')) {
          if (trimmed.includes('URI="')) {
            return trimmed.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${proxyUri(uri)}"`);
          }
          return line;
        }
        return proxyUri(trimmed);
      })
      .join('\n');

    const outHeaders = pickResponseHeaders(upstreamRes, {
      'content-type': 'application/vnd.apple.mpegurl',
      'access-control-allow-headers': '*',
    });
    delete outHeaders['content-length'];
    outHeaders['content-length'] = Buffer.byteLength(content);
    res.writeHead(200, outHeaders);
    return res.end(content);
  }

  res.writeHead(upstreamRes.status, {
    ...pickResponseHeaders(upstreamRes),
    'access-control-allow-headers': '*',
  });
  await streamToNode(upstreamRes.body, res);
}

/** /free-api —— POST 透传 */
async function proxyFreeApi(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /free-api/');

  const base = (
    req.headers['x-upstream-origin'] ||
    process.env.FREE_API_UPSTREAM_ORIGIN ||
    'https://a64d.vd9h4.com'
  ).replace(/\/$/, '');
  const blocked = loopBlocked(url, base, res);
  if (blocked) return blocked;

  const upstreamUrl = `${base}/${parts.join('/')}${url.search}`;
  const refererDomain = req.headers['x-referer-domain'] || 'https://www.1tow2.com';

  const headers = {
    accept: req.headers.accept || 'application/json, text/plain, */*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${refererDomain}/`,
    origin: refererDomain,
    'user-agent': UA_MOBILE,
  };
  for (const name of ['content-type', 'source', 'did', 'range']) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }

  const upstreamRes = await fetchT(upstreamUrl, {
    method: req.method,
    headers,
    body: requestBody(req),
    duplex: 'half',
  });
  res.writeHead(upstreamRes.status, pickResponseHeaders(upstreamRes));
  await streamToNode(upstreamRes.body, res);
}

/** /free-play —— HLS 改写，绝对地址也换成同源代理 */
async function proxyFreePlay(req, res, url, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing path after /free-play/');

  const base = (
    url.searchParams.get('x-upstream-origin') ||
    req.headers['x-upstream-origin'] ||
    process.env.FREE_UPSTREAM_ORIGIN ||
    'https://t04c.beikept.com'
  ).replace(/\/$/, '');
  const blocked = loopBlocked(url, base, res);
  if (blocked) return blocked;

  const upHost = safeUrl(base)?.hostname || '';
  if (!/^(.+\.)?beikept\.com$/i.test(upHost)) {
    return sendText(res, 403, 'Upstream not allowed', { 'access-control-allow-origin': '*' });
  }

  const refererDomain =
    url.searchParams.get('x-referer-domain') ||
    req.headers['x-referer-domain'] ||
    process.env.FREE_REFERER_DOMAIN ||
    'https://www.1tow2.com';

  url.searchParams.delete('x-upstream-origin');
  url.searchParams.delete('x-referer-domain');
  const upstreamUrl = `${base}/${parts.join('/')}${url.search}`;

  const headers = {
    accept: req.headers.accept || '*/*',
    'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
    referer: `${refererDomain}/`,
    origin: refererDomain,
    'user-agent': req.headers['user-agent'] || UA_MOBILE,
  };
  const isTsFile = url.pathname.toLowerCase().endsWith('.ts');
  if (isTsFile && req.headers.range) headers.range = req.headers.range;
  if (isTsFile && req.headers['if-range']) headers['if-range'] = req.headers['if-range'];

  const upstreamRes = await fetchT(upstreamUrl, { method: 'GET', headers });
  const ct = upstreamRes.headers.get('content-type') || '';
  const isPlaylist = ct.includes('mpegurl') || url.pathname.toLowerCase().endsWith('.m3u8');

  if (isPlaylist && upstreamRes.ok) {
    const text = await upstreamRes.text();
    const basePath = `/${parts.slice(0, -1).join('/')}${parts.length > 1 ? '/' : ''}`;

    const control = (upstreamOrigin) =>
      new URLSearchParams({
        'x-upstream-origin': upstreamOrigin,
        'x-referer-domain': refererDomain,
      }).toString();

    const targetOrigin = (raw) => (isHttpUrl(raw) ? safeUrl(raw)?.origin || base : base);

    const rewriteTarget = (raw) => {
      if (isHttpUrl(raw)) {
        const p = safeUrl(raw);
        return p ? `/free-play/${p.pathname.replace(/^\/+/, '')}${p.search}` : raw;
      }
      const p = raw.startsWith('/') ? raw : `${basePath}${raw}`;
      return `/free-play/${p.replace(/^\/+/, '')}`;
    };

    const withControl = (target, origin) =>
      `${target}${target.includes('?') ? '&' : '?'}${control(origin)}`;

    const rewritten = text
      .split('\n')
      .map((rawLine) => {
        const line = rawLine.trim();
        if (!line) return rawLine;
        if (line.startsWith('#')) {
          if (!line.includes('URI="')) return rawLine;
          return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
            const target = rewriteTarget(uri);
            return `URI="${withControl(target, targetOrigin(uri))}"`;
          });
        }
        const target = rewriteTarget(line);
        return withControl(target, targetOrigin(line));
      })
      .join('\n');

    const outHeaders = pickResponseHeaders(upstreamRes, { 'content-type': 'application/vnd.apple.mpegurl' });
    delete outHeaders['content-length'];
    outHeaders['content-length'] = Buffer.byteLength(rewritten);
    res.writeHead(200, outHeaders);
    return res.end(rewritten);
  }

  res.writeHead(upstreamRes.status, pickResponseHeaders(upstreamRes));
  await streamToNode(upstreamRes.body, res);
}

/** /open/config/configs.json —— 启动配置代理 */
async function proxyOpenConfig(req, res, url) {
  if (req.method !== 'GET') return sendText(res, 404, 'Not found');
  const upstream = `${process.env.CONFIG_UPSTREAM || 'https://apks.slkk.dpdns.org/config'}/configs.json`;
  try {
    const r = await fetchT(upstream, {
      headers: {
        accept: 'application/json,*/*',
        'user-agent': req.headers['user-agent'] || 'shunle-web',
      },
    });
    if (!r.ok) return sendText(res, 502, 'Config upstream error');
    const body = await r.text();
    res.writeHead(r.status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=300',
      ...CORS,
      'x-proxy-source': EDGE_TAG,
    });
    res.end(body);
  } catch (err) {
    sendText(res, 502, `Config upstream error: ${err.message}`);
  }
}

/** /open/fonts/* —— 字体 CDN 代理 */
async function proxyOpenFonts(req, res, parts) {
  if (!parts.length) return sendText(res, 400, 'Missing font path');
  const upstream = `${process.env.FONT_UPSTREAM || 'https://gstatic.loli.net/s'}/${parts.join('/')}`;
  const r = await fetchT(upstream, {
    method: req.method,
    headers: {
      accept: req.headers.accept || '*/*',
      'accept-language': req.headers['accept-language'] || 'zh-CN,zh;q=0.9',
      'user-agent': req.headers['user-agent'] || UA_MOBILE,
    },
  });
  res.writeHead(r.status, pickResponseHeaders(r, {
    'cache-control': 'public, max-age=31536000, immutable',
  }));
  await streamToNode(r.body, res);
}

/* ------------------------------------------------------------------ *
 * 静态文件
 * ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

function cachePolicyFor(p) {
  if (p.startsWith('/open/assets/')) return 'public, max-age=31536000, immutable';
  if (p.startsWith('/open/icons/') || p === '/open/manifest.json' || p === '/open/favicon.png') {
    return 'public, max-age=604800';
  }
  return 'public, max-age=0, must-revalidate';
}

/** 解析并校验路径，禁止越出 ROOT */
function resolveStatic(relPath) {
  const clean = decodeURIComponent(relPath).replace(/\\/g, '/');
  if (clean.includes('\0')) return null;
  const full = path.join(ROOT, clean);
  const normalized = path.resolve(full);
  if (!normalized.startsWith(path.resolve(ROOT))) return null;
  return normalized;
}

/** 可压缩的文本类资源；图片/字体/视频不压 */
const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg', '.txt']);

/** 压缩结果缓存：key=文件路径+大小+修改时间，避免每次请求重复压缩 */
const compressedCache = new Map();

function pickContentEncoding(acceptEncoding) {
  const a = (acceptEncoding || '').toLowerCase();
  if (a.includes('br')) return 'br';
  if (a.includes('gzip')) return 'gzip';
  return null;
}

function compressBuffer(buf, encoding) {
  if (encoding === 'br') {
    return zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  }
  return zlib.gzipSync(buf, { level: 6 });
}

async function serveFile(req, res, filePath, publicPath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
  } catch {
    return false;
  }

  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const baseHeaders = {
    'content-type': type,
    'cache-control': cachePolicyFor(publicPath),
    'accept-ranges': 'bytes',
    ...CORS,
  };

  if (req.method === 'HEAD') {
    res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
    res.end();
    return true;
  }

  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m) {
      let start = m[1] === '' ? stat.size - Number(m[2]) : Number(m[1]);
      let end = m[1] === '' || m[2] === '' ? stat.size - 1 : Number(m[2]);
      if (m[1] !== '' && m[2] !== '') end = Number(m[2]);
      if (start < 0) start = 0;
      if (end >= stat.size) end = stat.size - 1;
      if (start > end) {
        res.writeHead(416, { ...baseHeaders, 'content-range': `bytes */${stat.size}` });
        res.end();
        return true;
      }
      res.writeHead(206, {
        ...baseHeaders,
        'content-range': `bytes ${start}-${end}/${stat.size}`,
        'content-length': end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return true;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const encoding = COMPRESSIBLE_EXT.has(ext) ? pickContentEncoding(req.headers['accept-encoding']) : null;

  if (encoding) {
    const cacheKey = `${filePath}:${stat.size}:${stat.mtimeMs}:${encoding}`;
    let entry = compressedCache.get(cacheKey);
    if (!entry) {
      const raw = await fsp.readFile(filePath);
      entry = { encoding, body: compressBuffer(raw, encoding) };
      compressedCache.set(cacheKey, entry);
      if (compressedCache.size > 300) compressedCache.delete(compressedCache.keys().next().value);
    }
    res.writeHead(200, {
      ...baseHeaders,
      'content-encoding': entry.encoding,
      'content-length': entry.body.length,
    });
    res.end(entry.body);
    return true;
  }

  res.writeHead(200, { ...baseHeaders, 'content-length': stat.size });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

/* ------------------------------------------------------------------ *
 * 路由表
 * ------------------------------------------------------------------ */

const ROUTES = [
  { prefix: '/boluo-api', handler: proxyBoluoApi },
  { prefix: '/caoliu-api', handler: proxyCaoliuApi },
  { prefix: '/caoliu-img', handler: proxyCaoliuImg },
  { prefix: '/caoliu-play', handler: proxyCaoliuPlay },
  { prefix: '/free-api', handler: proxyFreeApi },
  { prefix: '/free-play', handler: proxyFreePlay },
  { prefix: '/boluo-play', handler: proxyBoluoPlay },
  {
    prefix: '/boluo-img',
    handler: (req, res, url, parts) =>
      proxySimple(req, res, url, parts, {
        prefix: '/boluo-img',
        envUpstream: 'UPSTREAM_ORIGIN',
        envReferer: 'REFERER_DOMAIN',
        defaultUpstream: 'https://bltenvpic.0852w.com',
        defaultReferer: 'https://g5vhof2p7u1k.s0l1gkhpbl.cc',
        allowPatterns: null,
        passthrough: ['uuid', 'channel-code', 'platform'],
      }),
  },
  {
    prefix: '/boluo-static',
    handler: (req, res, url, parts) =>
      proxySimple(req, res, url, parts, {
        prefix: '/boluo-static',
        envUpstream: 'UPSTREAM_ORIGIN',
        envReferer: 'REFERER_DOMAIN',
        defaultUpstream: 'https://bltsta.bfjfwj.cn',
        defaultReferer: 'https://g5vhof2p7u1k.s0l1gkhpbl.cc',
        allowPatterns: null,
        fallbacks: ['https://bltsta.bfjfwj.cn'],
        passthrough: ['uuid', 'channel-code', 'platform', 'content-type'],
      }),
  },
  {
    prefix: '/xj-play',
    handler: (req, res, url, parts) =>
      proxySimple(req, res, url, parts, {
        prefix: '/xj-play',
        envUpstream: 'UPSTREAM_ORIGIN',
        envReferer: 'REFERER_DOMAIN',
        defaultUpstream: 'https://reajhmctno1.nbzkyi.com',
        defaultReferer: 'https://hg0018iejf.xj56d4395w.cc',
        allowPatterns: null,
        passthrough: ['uuid', 'channel-code', 'platform'],
      }),
  },
  { prefix: '/ip-api', handler: (req, res, url, parts) => proxyIpApi(req, res, url, parts) },
];

/** /ip-api -- 取真实客户端 IP 后转发查询 */
async function proxyIpApi(req, res, url, parts) {
  const pathname = parts.join('/');
  if (req.method !== 'GET') return sendText(res, 405, 'Method not allowed');
  if (!pathname) return sendText(res, 400, 'Missing path after /ip-api/');

  const ip = String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '')
    .split(',')[0]
    .trim();

  const upstreamBase = (process.env.IP_API_UPSTREAM_ORIGIN || 'https://ip9.com.cn').replace(/\/$/, '');
  const selfHost = url.host;
  if (safeUrl(upstreamBase)?.host === selfHost) return sendText(res, 500, 'Loop blocked');

  if (pathname === 'get' && ip) {
    const target = `${upstreamBase}/get?ip=${encodeURIComponent(ip)}${url.searchParams.get('lang') ? `&lang=${encodeURIComponent(url.searchParams.get('lang'))}` : ''}`;
    try {
      const r = await fetchT(target, { headers: { accept: 'application/json', 'user-agent': UA_MOBILE } });
      const body = await r.text();
      res.writeHead(r.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'public, max-age=60',
        ...CORS,
      });
      return res.end(body);
    } catch (err) {
      return sendText(res, 502, `IP upstream error: ${err.message}`);
    }
  }

  // 其余路径透传查询参数
  try {
    const r = await fetchT(`${upstreamBase}/${pathname}${url.search}`, {
      headers: { accept: 'application/json', 'user-agent': UA_MOBILE },
    });
    res.writeHead(r.status, pickResponseHeaders(r, { 'cache-control': 'public, max-age=60' }));
    return streamToNode(r.body, res);
  } catch (err) {
    sendText(res, 502, `IP upstream error: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ *
 * 主服务
 * ------------------------------------------------------------------ */

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  const p = url.pathname;

  try {
    // CORS 预检
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }

    // 健康探针（客户端测速用）
    if (p === '/ping') {
      return sendJson(res, 200, { ok: true, edge: EDGE_TAG, t: Date.now() }, { 'cache-control': 'no-store' });
    }

    // /open/ 下的两个函数，先于静态匹配
    if (p === '/open/config/configs.json') return await proxyOpenConfig(req, res, url);
    if (p.startsWith('/open/fonts/')) {
      return await proxyOpenFonts(req, res, p.slice('/open/fonts/'.length).split('/'));
    }

    // 代理路由（必须 await，否则上游异常会变成未捕获的 rejection 直接把进程拖死）
    for (const route of ROUTES) {
      if (p === route.prefix || p.startsWith(`${route.prefix}/`)) {
        const parts = p.slice(route.prefix.length).split('/').filter(Boolean);
        try {
          return await route.handler(req, res, url, parts);
        } catch (err) {
          console.error('[proxy] handler failed', route.prefix, err.message);
          if (!res.headersSent) return sendText(res, 502, `Upstream error: ${err.message}`);
          return res.end();
        }
      }
    }

    // 根落地页
    if (p === '/' || p === '/index.html') {
      const file = path.join(ROOT, 'index.html');
      if (await serveFile(req, res, file, '/')) return;
      return sendText(res, 404, 'Not found');
    }

    // /open 应用：实体文件优先，否则回退 open/index.html
    if (p === '/open' || p === '/open/') {
      if (await serveFile(req, res, path.join(ROOT, 'open/index.html'), '/open/')) return;
      return sendText(res, 404, 'open/index.html not found');
    }

    if (p.startsWith('/open/')) {
      const file = resolveStatic(p.slice(1));
      if (file) {
        if (await serveFile(req, res, file, p)) return;
        // 目录索引
        if (await serveFile(req, res, path.join(file, 'index.html'), `${p}/`)) return;
      }
      if (await serveFile(req, res, path.join(ROOT, 'open/index.html'), '/open/')) return;
      return sendText(res, 404, 'Not found');
    }

    // 其余根路径静态文件（favicon 等）
    const file = resolveStatic(p.slice(1));
    if (file && (await serveFile(req, res, file, p))) return;

    sendText(res, 404, 'Not found');
  } catch (err) {
    console.error('[server] error', req.method, p, err);
    if (!res.headersSent) sendText(res, 500, `Internal error: ${err.message}`);
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[server] listening on http://${HOST}:${PORT}  root=${ROOT}  edge=${EDGE_TAG}`);
  console.log(`[server] env: PORT=${process.env.PORT} SERVER_PORT=${process.env.SERVER_PORT}`);
});

// 任何一个上游异常都不允许拖死整个服务
process.on('unhandledRejection', (reason) => {
  console.error('[server] unhandledRejection:', reason && reason.message ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[server] uncaughtException:', err && err.message ? err.message : err);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[server] ${sig} received, closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
