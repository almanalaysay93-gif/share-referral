// Donor alert pages against a loopback stub. Every other host is blocked. js/config.js on disk is not used.
// Run: node tests/browser/donor-alert.mjs   (PLAYWRIGHT_DIR = a node_modules folder with playwright, SHOTS = folder)
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const DIR = process.env.PLAYWRIGHT_DIR || path.join(homedir(), '.agents/skills/claude-motion/node_modules');
const { chromium } = createRequire(path.join(DIR, 'x.js'))('playwright');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.svg': 'image/svg+xml' };
const TEXT = 'Possible donor. Call SHARE to confirm. Not yet confirmed by SHARE.';

let mode = true;
const posts = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/stub') {
    let body = '';
    for await (const chunk of req) body += chunk;
    body = JSON.parse(body);
    posts.push(body);
    const out = mode === 'error' ? { ok: false, error: 'Stub error.' }
      : { ok: true, reference: 'SHR-TEST22', status: 'Received', submittedAt: 'x', updatedAt: 'x' };
    if (mode !== 'error' && mode !== 'absent') out.donorAlert = mode;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify(out));
  }
  if (url.pathname === '/js/config.js') {
    res.setHeader('Content-Type', 'text/javascript');
    return res.end("window.SHARE_CONFIG = { ENDPOINT: '/stub', PYODIDE_URL: '/none/', PARSER_URL: '/none' };");
  }
  const file = path.resolve(ROOT, '.' + decodeURIComponent(url.pathname));
  if (!file.startsWith(ROOT + path.sep)) { res.statusCode = 403; return res.end(); }
  try {
    const data = await readFile(file);
    res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream');
    res.end(data);
  } catch { res.statusCode = 404; res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch({ args: ['--no-sandbox'] });
let live = 0;
let checks = 0;
const ok = (v, m) => { assert.ok(v, m); checks++; };

async function open(width, reducedMotion = 'no-preference') {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: 'block', reducedMotion });
  await ctx.route('**/*', (route) => {
    const host = new URL(route.request().url()).hostname;
    if (host === '127.0.0.1') return route.continue();
    if (/script\.google|googleusercontent/.test(host)) live++;
    return route.abort();
  });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  return { ctx, page };
}

async function fill(page, sex = 'Male') {
  await page.goto(base + 'form.html', { waitUntil: 'domcontentloaded' });
  await page.fill('#f-patient_name', 'TEST PATIENT');
  await page.fill('#f-hospital', 'TEST HOSPITAL');
  await page.fill('#f-doctor_name', 'TEST DOCTOR');
  if (sex) await page.selectOption('#f-sex', sex);
}
const submit = (page) => page.evaluate(() => document.getElementById('submit-btn').click());
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const contrast = (page, sel) => page.$eval(sel, (n) => {
  const lum = (c) => { const [r, g, b] = c.match(/[\d.]+/g).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const s = getComputedStyle(n);
  const a = lum(s.color), b = lum(s.backgroundColor);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
});

try {
  for (const width of [320, 390, 1440]) {
    for (const value of [true, false, 'true', 'absent']) {
      mode = value;
      const { ctx, page } = await open(width);
      await fill(page);
      await submit(page);
      await page.waitForSelector('#success:not([hidden])');
      ok(await page.isVisible('#donor-alert') === (value === true), `form ${value} at ${width}`);
      if (value === true) {
        ok(await page.textContent('#donor-alert') === TEXT, 'form text');
        ok(await page.evaluate(() => document.activeElement.id) === 'success', 'focus');
        ok(await page.getAttribute('#success', 'aria-describedby') === 'donor-alert', 'described');
        ok(await page.locator('#success [aria-live], #success [role=status], #success [role=alert]').count() === 0, 'one announcement');
        ok(await page.$eval('#donor-alert', (n) => getComputedStyle(n).animationIterationCount) === '3', 'three pulses');
        ok(await page.$eval('#donor-alert', (n) => getComputedStyle(n).animationName) === 'donor-pulse', 'pulse');
        ok(await contrast(page, '#donor-alert') >= 4.5, 'contrast');
        if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `form-${width}.png`) });
      }
      ok(await noOverflow(page), `form overflow ${width}`);
      await page.goto(base + 'status.html?ref=SHR-TEST22', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.status-card');
      ok(await page.locator('.status-card .donor-alert').count() === (value === true ? 1 : 0), `status ${value} at ${width}`);
      if (value === true) {
        ok(await page.textContent('.status-card .donor-alert') === TEXT, 'status text');
        ok(await page.locator('#status-result [aria-live], #status-result [role=status], #status-result [role=alert]').count() === 0, 'one announcement');
        if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `status-${width}.png`) });
      }
      ok(await noOverflow(page), `status overflow ${width}`);
      ok(page.errors.length === 0, page.errors.join());
      await ctx.close();
    }
    mode = true;
    const { ctx, page } = await open(width, 'reduce');
    const before = posts.length;
    await fill(page, '');
    await submit(page);
    await page.waitForTimeout(200);
    ok(posts.length === before, 'empty sex is not sent');
    await page.evaluate(() => { document.getElementById('referral-form').noValidate = true; });
    await submit(page);
    ok(await page.isVisible('#e-sex'), 'sex error shows');
    ok(!(await page.isVisible('#e-age')), 'age error stays hidden');
    ok(await page.isVisible('#h-age'), 'hint');
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `sex-${width}.png`) });
    ok(posts.length === before, 'script refuses empty sex');
    await page.selectOption('#f-sex', 'Unknown');
    await submit(page);
    await page.waitForSelector('#success:not([hidden])');
    ok(posts.at(-1).referral.sex === 'Unknown', 'Unknown is sent');
    ok(await page.$eval('#donor-alert', (n) => getComputedStyle(n).animationName) === 'none', 'reduced motion');
    mode = 'error';
    await fill(page);
    await submit(page);
    await page.waitForFunction(() => document.getElementById('form-msg').textContent === 'Stub error.');
    ok(!(await page.isVisible('#donor-alert')), 'no banner on error');
    await ctx.close();
  }
  ok(live === 0, 'zero requests to the live host');
  console.log(`PASS ${checks} checks, ${posts.length} stub posts, ${live} requests to the live host`);
} catch (err) {
  console.error('FAIL', err.message, `(${checks} checks passed, ${live} live requests)`);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
}
