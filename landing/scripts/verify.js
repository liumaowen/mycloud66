#!/usr/bin/env node
/**
 * Post-build verification.
 *
 * 1. dist/index.html contains no readable CJK text and no unfilled placeholders
 * 2. every ciphertext in __MAP__ decrypts back to a valid UTF-8 string
 * 3. every data-txt token used by the page exists in __MAP__
 * 4. every cover (local or remote) decrypts to a real image
 *
 * Usage: node scripts/verify.js [--no-net]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const HTML = path.join(DIST, 'index.html');

const TEXT_KEY_B64 = 'aVbmFpfkm1PQLE3S9YL6zHgZZuIA2y9OacV6q3phjYw=';
const IMG_KEY_UTF8 = 'gFzviOY0zOxVq1cu';
const IMG_IV_UTF8 = 'ZmA0Osl677UdSrl0';

const noNet = process.argv.includes('--no-net');

function decryptText(enc) {
  const [ivB64, ctB64] = enc.split(':');
  const d = crypto.createDecipheriv(
    'aes-256-cbc',
    Buffer.from(TEXT_KEY_B64, 'base64'),
    Buffer.from(ivB64, 'base64')
  );
  return Buffer.concat([d.update(Buffer.from(ctB64, 'base64')), d.final()]).toString('utf8');
}

function decryptImage(buf) {
  const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(IMG_KEY_UTF8, 'utf8'), Buffer.from(IMG_IV_UTF8, 'utf8'));
  return Buffer.concat([d.update(buf), d.final()]);
}

function sniff(b) {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50) return 'png';
  if (b.length > 12 && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.length > 3 && b.toString('latin1', 0, 3) === 'GIF') return 'gif';
  return '';
}

(async () => {
  const problems = [];
  const html = fs.readFileSync(HTML, 'utf8');

  // 1) plaintext leak
  const cjk = html.match(/[\u3400-\u4DBF\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]+/g) || [];
  if (cjk.length) problems.push(`plaintext CJK: ${[...new Set(cjk)].slice(0, 8).join(' / ')}`);
  if (/\{\{[^}]+\}\}/.test(html)) problems.push('unfilled {{placeholder}}');

  // 2) map
  const mp = html.match(/var __MAP__=(\{[\s\S]*?\});\nvar __D__=/);
  const dp = html.match(/var __D__=(\{[\s\S]*?\});\nvar __C__=/);
  if (!mp || !dp) {
    console.error('cannot locate payload');
    process.exit(1);
  }
  const map = JSON.parse(mp[1]);
  const data = JSON.parse(dp[1]);
  const cp = html.match(/var __C__=(\[[\s\S]*?\]);/);
  const cats = cp ? JSON.parse(cp[1]) : [];

  let bad = 0;
  for (const [tok, enc] of Object.entries(map)) {
    try {
      const plain = decryptText(enc);
      if (!plain) throw new Error('empty');
      if (!/^t[0-9a-f]{6}$/.test(tok)) throw new Error('token shape');
    } catch (e) {
      bad++;
      if (bad <= 3) problems.push(`token ${tok} cannot decrypt (${e.message})`);
    }
  }

  // 3) token coverage
  const used = new Set([...html.matchAll(/data-txt="(t[0-9a-f]{6})"/g)].map((m) => m[1]));
  for (const c of cats) if (c && c.t) used.add(c.t);
  for (const s of data.sections) {
    used.add(s.title);
    for (const v of s.videos) [v.title, v.r, v.d, v.c].filter(Boolean).forEach((t) => used.add(t));
  }
  const missing = [...used].filter((t) => !(t in map));
  if (missing.length) problems.push(`data-txt without ciphertext: ${missing.slice(0, 5).join(', ')}`);

  // 4) covers
  const covers = data.sections.flatMap((s) => s.videos.map((v) => v.cover)).filter(Boolean);
  const local = covers.filter((c) => !/^https?:/i.test(c));
  const remote = covers.filter((c) => /^https?:/i.test(c));
  const kinds = {};
  let brokenCovers = 0;

  for (const c of local) {
    try {
      const buf = decryptImage(fs.readFileSync(path.join(DIST, c)));
      const k = sniff(buf);
      if (!k) throw new Error('not an image');
      kinds['local:' + k] = (kinds['local:' + k] || 0) + 1;
    } catch (e) {
      brokenCovers++;
      if (brokenCovers <= 3) problems.push(`local cover ${c}: ${e.message}`);
    }
  }

  if (!noNet) {
    for (const url of [...new Set(remote)]) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const buf = decryptImage(Buffer.from(await r.arrayBuffer()));
        const k = sniff(buf);
        if (!k) throw new Error('not an image');
        kinds['remote:' + k] = (kinds['remote:' + k] || 0) + 1;
      } catch (e) {
        brokenCovers++;
        if (brokenCovers <= 5) problems.push(`remote cover ${url.split('/').pop()}: ${e.message}`);
      }
    }
  }

  console.log('=== verify ===');
  console.log(`html         : ${(html.length / 1024).toFixed(1)} KB`);
  console.log(`text tokens  : ${Object.keys(map).length}`);
  console.log(`categories   : ${cats.length}`);
  console.log(`sections     : ${data.sections.length}`);
  console.log(`videos       : ${covers.length}`);
  console.log(`covers       : ${local.length} local / ${remote.length} remote${noNet ? ' (net skipped)' : ''}`);
  console.log(`image kinds  : ${Object.entries(kinds).map(([k, v]) => `${k}=${v}`).join(' ')}`);

  if (problems.length) {
    console.error('\nFAIL');
    problems.forEach((p) => console.error(' - ' + p));
    process.exit(1);
  }
  console.log('\nOK: no plaintext, all ciphertext decrypts, all covers are valid images');
})();
