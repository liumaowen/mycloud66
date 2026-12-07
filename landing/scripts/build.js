#!/usr/bin/env node
/**
 * Build the encrypted landing page.
 *
 * Reads: content/texts.json, content/sections.json, content/categories.json, content/site.json,
 *        favicon.png, covers/ (optional local images), template/index.html
 * Writes: dist/index.html + dist/favicon.png + dist/covers/*.js
 *         and a convenience copy at ../shunle_landing_encrypted.html
 *
 * Every string is AES-256-CBC encrypted at build time; the shipped HTML contains
 * no readable copy, no titles and no per-item text.
 *
 * Usage: node scripts/build.js [--no-root-copy]
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { minify } = require('html-minifier-terser');

const ROOT = path.join(__dirname, '..');
const CONTENT = path.join(ROOT, 'content');
const LOGO = path.join(ROOT, 'favicon.png');
const COVERS_SRC = path.join(ROOT, 'covers');
const DIST = path.join(ROOT, 'dist');
const TEMPLATE = path.join(ROOT, 'template', 'index.html');
const ROOT_COPY = path.join(ROOT, '..', 'shunle_landing_encrypted.html');

// AES-256 key for text (same as the original site)
const TEXT_KEY_B64 = 'aVbmFpfkm1PQLE3S9YL6zHgZZuIA2y9OacV6q3phjYw=';
// AES-128 key/iv for cover images
const IMG_KEY = 'gFzviOY0zOxVq1cu';
const IMG_IV = 'ZmA0Osl677UdSrl0';
// Stable salt so token names stay identical between builds
const TOKEN_SALT = 'sl-landing-v2';

const read = (p) => fs.readFileSync(p, 'utf8');
const readJson = (p) => JSON.parse(read(p));

function encryptText(plain) {
  const key = Buffer.from(TEXT_KEY_B64, 'base64');
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  return `${iv.toString('base64')}:${ct.toString('base64')}`;
}

function tokenOf(plain) {
  return 't' + crypto.createHash('sha1').update(TOKEN_SALT + '|' + plain).digest('hex').slice(0, 6);
}

function encryptImage(buf) {
  const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(IMG_KEY, 'utf8'), Buffer.from(IMG_IV, 'utf8'));
  return Buffer.concat([cipher.update(buf), cipher.final()]);
}

async function main() {
  const noRootCopy = process.argv.includes('--no-root-copy');
  const texts = readJson(path.join(CONTENT, 'texts.json'));
  const site = readJson(path.join(CONTENT, 'site.json'));
  const data = readJson(path.join(CONTENT, 'sections.json'));
  const cats = readJson(path.join(CONTENT, 'categories.json'));
  const template = read(TEMPLATE);

  fs.mkdirSync(DIST, { recursive: true });
  fs.mkdirSync(path.join(DIST, 'covers'), { recursive: true });

  // ---------- text map ----------
  const map = {};            // token -> ciphertext
  const put = (plain) => {
    if (!plain) return '';
    const tok = tokenOf(plain);
    if (!(tok in map)) map[tok] = encryptText(plain);
    return tok;
  };

  for (const v of Object.values(texts)) put(v);

  // ---------- covers ----------
  let localCovers = 0;
  let remoteCovers = 0;
  const usedLocal = new Set();

  function resolveCover(cover) {
    if (!cover) return '';
    if (/^https?:\/\//i.test(cover)) { remoteCovers++; return cover; }
    const base = path.basename(cover);
    const candidate = path.join(COVERS_SRC, base);
    if (!fs.existsSync(candidate)) {
      throw new Error(`cover not found: ${cover} (expected ${candidate})`);
    }
    const buf = fs.readFileSync(candidate);
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
    const outName = `${hash}.js`;
    const outPath = path.join(DIST, 'covers', outName);
    if (!usedLocal.has(outName)) {
      fs.writeFileSync(outPath, encryptImage(buf));
      usedLocal.add(outName);
      localCovers++;
    }
    return `covers/${outName}`;
  }

  // ---------- payload ----------
  const outData = {
    sections: (data.sections || []).map((s) => ({
      title: put(s.title),
      videos: (s.videos || []).map((v) => ({
        title: put(v.title),
        cover: resolveCover(v.cover),
        r: put(v.resolution || ''),
        d: put(v.duration || ''),
        l: put(v.likes || ''),
        c: put(v.category || ''),
      })),
    })),
  };

  const outCats = (cats.categories || []).map((c) => {
    const name = typeof c === 'string' ? c : c.name;
    const item = { t: put(name) };
    const accent = typeof c === 'object' && c.accent ? Number(c.accent) : 0;
    if (accent >= 1 && accent <= 5) item.a = accent;
    return item;
  });
  const config = {
    h5Url: site.h5Url || '',
    versionApi: site.versionApi || '',
    androidUrl: site.androidUrl || '',
    analyticsApi: site.analyticsApi || '',
    ipApi: site.ipApi || '',
  };

  // ---------- render ----------
  const put$ = (s) => () => s; // avoid $-pattern interpretation in replacement
  let html = template;

  // 1) fill {{key}} placeholders
  html = html.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (m, key) => {
    if (!(key in texts)) throw new Error(`template placeholder without text: {{${key}}}`);
    return put(texts[key]);
  });

  // 2) inject blobs
  const injections = [
    ['/*__MAP__*/{}', JSON.stringify(map)],
    ['/*__D__*/{}', JSON.stringify(outData)],
    ['/*__C__*/[]', JSON.stringify(outCats)],
    ['/*__TEXT_KEY__*/', TEXT_KEY_B64],
    ['/*__CONFIG__*/{}', JSON.stringify(config)],
    ["'/*__K_MORE__*/'", `'${put(texts.more)}'`],
    ["'/*__K_TITLE__*/'", `'${put(texts.page_title)}'`],
  ];
  for (const [marker, value] of injections) {
    if (!html.includes(marker)) throw new Error(`template marker missing: ${marker}`);
    html = html.replace(marker, put$(value));
  }

  // ---------- minify ----------
  html = await minify(html, {
    collapseWhitespace: true,
    removeComments: true,
    minifyCSS: true,
    minifyJS: {
      compress: { drop_console: true, passes: 3, pure_getters: true, unsafe: true },
      // NOTE: toplevel must stay false. html-minifier-terser minifies each
      // <script> block independently, so top-level mangling renames the
      // cross-script payload globals (__MAP__/__D__/__C__) in the first block
      // while the second block still references them by name — which also
      // collides with its own `const t` and throws
      // "Identifier 't' has already been declared", leaving the page blank.
      mangle: { toplevel: false, properties: false },
      ecma: 2020,
    },
    removeEmptyAttributes: true,
    removeRedundantAttributes: true,
    collapseBooleanAttributes: true,
    sortAttributes: true,
    sortClassName: true,
  });

  // ---------- assets ----------
  fs.copyFileSync(LOGO, path.join(DIST, 'favicon.png'));

  // ---------- write ----------
  const outFile = path.join(DIST, 'index.html');
  fs.writeFileSync(outFile, html, 'utf8');
  if (!noRootCopy) fs.writeFileSync(ROOT_COPY, html, 'utf8');

  // pre-compressed copies for servers that can serve them as-is
  const buf = Buffer.from(html, 'utf8');
  const gz = zlib.gzipSync(buf, { level: 9 });
  const br = zlib.brotliCompressSync(buf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
    },
  });
  fs.writeFileSync(outFile + '.gz', gz);
  fs.writeFileSync(outFile + '.br', br);

  // ---------- self check ----------
  const cjk = html.match(/[\u3400-\u4DBF\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]+/g) || [];
  const leftovers = html.match(/\{\{[^}]+\}\}/g) || [];
  const declared = new Set(
    [...html.matchAll(/data-txt="(t[0-9a-f]{6})"/g)].map((m) => m[1])
  );
  const unresolved = [...declared].filter((k) => !(k in map));

  const videos = outData.sections.reduce((n, s) => n + s.videos.length, 0);
  console.log('=== build ===');
  console.log(`sections     : ${outData.sections.length}`);
  console.log(`videos       : ${videos}`);
  console.log(`categories   : ${outCats.length}`);
  console.log(`text tokens  : ${Object.keys(map).length}`);
  console.log(`covers       : ${localCovers} local / ${remoteCovers} remote`);
  console.log(`size         : ${(html.length / 1024).toFixed(1)} KB (gzip ${(gz.length / 1024).toFixed(1)} KB / brotli ${(br.length / 1024).toFixed(1)} KB)`);
  console.log(`output       : ${outFile}${noRootCopy ? '' : ` + ${ROOT_COPY}`}`);

  let failed = false;
  if (cjk.length) {
    failed = true;
    console.error(`FAIL plaintext CJK left: ${[...new Set(cjk)].slice(0, 10).join(' / ')}`);
  }
  if (leftovers.length) {
    failed = true;
    console.error(`FAIL unfilled placeholders: ${leftovers.slice(0, 5).join(' ')}`);
  }
  if (unresolved.length) {
    failed = true;
    console.error(`FAIL data-txt without ciphertext: ${unresolved.slice(0, 5).join(' ')}`);
  }
  if (failed) process.exit(1);
  console.log('check        : no plaintext, all tokens resolved');
}

main();
