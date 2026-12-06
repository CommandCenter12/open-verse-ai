// Every site page has a Content-Security-Policy whose hashes match its inline scripts,
// and every external script it loads is listed exactly (no whole-CDN allowances).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const PAGES = ['index.html', 'docs.html', 'portal.html', 'chat.html'];

for (const page of PAGES) {
  test(`CSP on site/${page}`, () => {
    const html = readFileSync(new URL(`../../site/${page}`, import.meta.url), 'utf8');
    const m = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    assert.ok(m, 'CSP meta tag missing');
    assert.ok(html.indexOf(m[0]) < html.indexOf('<script'), 'CSP must come before the first script');
    const csp = Object.fromEntries(m[1].split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v]));
    for (const src of [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1])) {
      const hash = `'sha256-${createHash('sha256').update(src).digest('base64')}'`;
      assert.ok(csp['script-src'].includes(hash), `inline script not allowed by CSP (update its hash): ${src.slice(0, 60)}`);
    }
    for (const src of [...html.matchAll(/<script src="(https:[^"]+)"/g)].map((x) => x[1])) {
      assert.ok(csp['script-src'].includes(src), `external script not in CSP: ${src}`);
    }
    assert.ok(!csp['script-src'].some((s) => s === 'https://cdn.jsdelivr.net' || s.includes('unsafe')), 'script-src too broad');
    assert.deepEqual(csp['img-src'], ["'self'", 'data:', 'blob:']);
    assert.deepEqual(csp['object-src'], ["'none'"]);
  });
}
