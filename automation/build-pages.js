'use strict';

/**
 * Builds the Cloudflare Pages upload directory.
 * Run: node automation/build-pages.js
 *
 * form.html is the only copy of the form. This script copies it into
 * pages/public as index.html so the local server and the deployed site can
 * never drift apart.
 */

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = path.join(__dirname, 'form.html');
const outDir = path.join(root, 'pages', 'public');
const out = path.join(outDir, 'index.html');

const html = fs.readFileSync(src, 'utf8');
if (!html.includes("fetch(MODE.endpoint")) {
  throw new Error('form.html no longer posts to MODE.endpoint - check the build before deploying');
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(out, html);
console.log(`wrote ${path.relative(root, out)} (${Buffer.byteLength(html)} bytes)`);
