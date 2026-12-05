#!/usr/bin/env node
/**
 * Rebuild content/categories.json from the source landing page's tag grid.
 *
 *   node scripts/import-categories.js ../xin1_formatted.html
 *
 * The source page stores the whole tag block (#tagAd) as one AES-256-CBC
 * encrypted HTML string; this script decrypts it and keeps the tag order plus
 * the highlight level (class sc1…sc5) used by the original colors.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(ROOT, 'xin1_formatted.html');
const OUT = path.join(ROOT, 'content', 'categories.json');
const SRC_KEY_B64 = 'kosshj0oZvZUuWRIdvUfcg2a1OIXl58VwOsZP5SHEUo=';

function decrypt(enc) {
  const [ivB64, ctB64] = String(enc).split(':');
  const d = crypto.createDecipheriv('aes-256-cbc', Buffer.from(SRC_KEY_B64, 'base64'), Buffer.from(ivB64, 'base64'));
  return Buffer.concat([d.update(Buffer.from(ctB64, 'base64')), d.final()]).toString('utf8');
}

function main() {
  const html = fs.readFileSync(SRC, 'utf8');
  const m = html.match(/var\s+i\s*=\s*(\{[\s\S]*?\});\s*\n/);
  if (!m) throw new Error('encrypted payload not found');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(`var i = ${m[1]};`, ctx);
  if (!ctx.i.tagAd) throw new Error('tagAd missing in payload');

  const block = decrypt(ctx.i.tagAd);
  const items = [];
  const re = /<span([^>]*)>([\s\S]*?)<\/span>/g;
  let x;
  while ((x = re.exec(block)) !== null) {
    const cls = (x[1].match(/class="([^"]*)"/) || [, ''])[1];
    const name = x[2].replace(/<[^>]+>/g, '').trim();
    if (!name) continue;
    const accent = (cls.match(/\bsc([1-5])\b/) || [, ''])[1];
    items.push(accent ? { name, accent: Number(accent) } : { name });
  }
  if (!items.length) throw new Error('no tags parsed');

  const out = {
    updatedAt: new Date().toISOString().slice(0, 10),
    source: `${path.basename(SRC)}#tagAd`,
    categories: items,
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

  console.log(`source     : ${SRC} (#tagAd)`);
  console.log(`categories : ${items.length}`);
  console.log(items.map((i) => (i.accent ? `${i.name}[sc${i.accent}]` : i.name)).join(' / '));
  console.log(`output     : ${OUT}`);
}

main();
