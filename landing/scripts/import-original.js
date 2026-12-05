#!/usr/bin/env node
/**
 * Rebuild content/sections.json data from a copy of the source landing page.
 *
 *   node scripts/import-original.js ../xin1_formatted.html
 *        -> writes content/sections.imported.json (review, then replace)
 *   node scripts/import-original.js ../xin1_formatted.html --apply
 *        -> writes content/sections.json directly
 *
 * For every section the source page renders static cards (encrypted cover + three
 * badges: resolution, duration, likes). Titles are not in the markup, they come
 * from the encrypted payload arrays, so titles and cards are paired by order
 * inside the same section.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(ROOT, 'xin1_formatted.html');
const APPLY = process.argv.includes('--apply');
const OUT = path.join(ROOT, 'content', APPLY ? 'sections.json' : 'sections.imported.json');
const SRC_KEY_B64 = 'kosshj0oZvZUuWRIdvUfcg2a1OIXl58VwOsZP5SHEUo=';

// section id in the source page -> our section title + payload key
const SECTIONS = [
  { title: '每日放送', id: 'meirifangsong', key: 'meirifangsong', type: 'scroll' },
  { title: '热播影视', id: 'hot-collection', key: 'reboyingshi', type: 'grid' },
  { title: '企业工坊', id: 'qygf', key: 'qygf', type: 'grid' },
  { title: '精选专区', id: 'jxzq', key: 'jxzq', type: 'grid' },
  { title: '精选短剧', id: 'jxzq-duanju', key: 'jxzq-duanju', type: 'grid' },
  { title: '最新', id: 'zuixin', key: 'zuixin', type: 'grid' },
  { title: '吃瓜', id: 'chigua', key: 'chigua', type: 'grid' },
  { title: '偷拍', id: 'toupai', key: 'toupai', type: 'grid' },
  { title: '传媒', id: 'chuanmei', key: 'chuanmei', type: 'grid' },
  { title: '日韩', id: 'rihan', key: 'rihan', type: 'grid' },
  { title: '欧美', id: 'oumei', key: 'oumei', type: 'grid' },
  { title: '社区', id: 'shequ', key: 'shequ', type: 'grid', multi: true },
];

function decrypt(enc) {
  if (!enc) return '';
  const [iv, ct] = String(enc).split(':');
  if (!ct) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-cbc', Buffer.from(SRC_KEY_B64, 'base64'), Buffer.from(iv, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8').trim();
  } catch (e) {
    return '';
  }
}

const isRes = (v) => /^\d{3,4}[PK]$/i.test(v);
const isDur = (v) => /^\d{1,3}:\d{2}(:\d{2})?$/.test(v);
const isLikes = (v) => /^\d+(\.\d+)?\s*[万wWkK]?$/.test(v);

function loadPayload(html) {
  const m = html.match(/var\s+i\s*=\s*(\{[\s\S]*?\});\s*\n/);
  if (!m) throw new Error('encrypted payload not found');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`var i = ${m[1]};`, ctx);
  return ctx.i;
}

function loadTextMap(html) {
  const m = html.match(/var t = \{([\s\S]*?)\n\s*\};/);
  if (!m) throw new Error('source text map not found');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`var t = {${m[1]}};`, ctx);
  return ctx.t;
}

/** cover + badges for one card chunk */
function readCard(chunk, map) {
  const cover = (chunk.match(/data-encrypted-src="([^"]+)"/) || [])[1] || '';
  const found = { resolution: '', duration: '', likes: '' };
  for (const m of chunk.matchAll(/data-txt="(t\d+)"/g)) {
    const v = decrypt(map[m[1]]);
    if (!v) continue;
    if (!found.resolution && isRes(v)) found.resolution = v;
    else if (!found.duration && isDur(v)) found.duration = v;
    else if (!found.likes && isLikes(v)) found.likes = v;
  }
  return { cover, ...found };
}

function segmentOf(html, sec) {
  let start;
  if (sec.id === 'hot-collection') {
    start = html.indexOf('hot-collection-container');
    if (start < 0) throw new Error('hot collection block not found');
    const end = html.indexOf('id="qygf"');
    return html.slice(start, end);
  }
  start = html.indexOf(`id="${sec.id}"`);
  if (start < 0) throw new Error(`section ${sec.id} not found`);
  if (sec.id === 'meirifangsong') {
    // the hot-collection block sits inside the main column but belongs to 热播影视
    return html.slice(start, html.indexOf('hot-collection-container'));
  }
  if (sec.id === 'qygf') return html.slice(start, html.indexOf('id="rqns"'));
  if (sec.id === 'jxzq') {
    // 精选专区 stops at 精选短剧; but 精选短剧 lives inside the same container,
    // so cut at its own anchor instead of the next id in document order.
    return html.slice(start, html.indexOf('id="jxzq-duanju"'));
  }
  const nextIds = ['zuixin', 'chigua', 'toupai', 'chuanmei', 'rihan', 'oumei', 'shequ'];
  const others = SECTIONS.map((s) => s.id).filter((id) => id !== sec.id);
  let end = html.length;
  for (const o of others) {
    const at = html.indexOf(`id="${o}"`, start + 10);
    if (at > start && at < end) end = at;
  }
  return html.slice(start, end);
}

function cardsOf(seg, sec) {
  if (sec.multi) {
    // 社区 posts are <li> blocks holding three photos: use the first photo each
    return seg
      .split('<li>')
      .slice(1)
      .map((li) => readCard(li.split('<div class="item">')[1] || li, sec.__map))
      .filter((c) => c.cover);
  }
  return seg
    .split('data-encrypted-src="')
    .slice(1)
    .map((chunk) => readCard('data-encrypted-src="' + chunk, sec.__map))
    .filter((c) => c.cover);
}

function main() {
  const html = fs.readFileSync(SRC, 'utf8');
  const payload = loadPayload(html);
  const map = loadTextMap(html);

  const sections = [];
  const report = [];

  for (const sec of SECTIONS) {
    sec.__map = map;
    const seg = segmentOf(html, sec);
    const cards = cardsOf(seg, sec);
    const titles = (payload[sec.key] || []).map(decrypt).filter(Boolean);
    // the featured card of 热播影视 repeats the first carousel cover
    const seen = new Set();
    const uniq = cards.filter((c) => (seen.has(c.cover) ? false : (seen.add(c.cover), true)));
    const n = Math.min(uniq.length, titles.length);
    if (!n) continue;

    const videos = [];
    for (let i = 0; i < n; i++) {
      videos.push({
        title: titles[i],
        cover: uniq[i].cover,
        resolution: uniq[i].resolution,
        duration: uniq[i].duration,
        likes: uniq[i].likes,
      });
    }
    sections.push({ title: sec.title, type: sec.type, videos });
    report.push(
      `${sec.title.padEnd(6)} cards ${String(uniq.length).padStart(2)} titles ${String(titles.length).padStart(2)} -> ${n}` +
        `  badges res ${videos.filter((v) => v.resolution).length}/dur ${videos.filter((v) => v.duration).length}/likes ${videos.filter((v) => v.likes).length}`
    );
  }

  const data = {
    updatedAt: new Date().toISOString().slice(0, 10),
    source: path.basename(SRC),
    sections,
  };
  fs.writeFileSync(OUT, JSON.stringify(data, null, 2), 'utf8');

  console.log(`source  : ${SRC}`);
  report.forEach((r) => console.log('  ' + r));
  console.log(`sections: ${sections.length}, videos: ${sections.reduce((n, s) => n + s.videos.length, 0)}`);
  console.log(`output  : ${OUT}`);
  if (!APPLY) console.log('\nReview it, then replace content/sections.json or rerun with --apply');
}

main();
