// Visual proof: boots the real app locally (dev-server + SAMPLE
// seed), drives headless Chrome over CDP (no npm deps), screenshots
// all four views into docs/screenshots/, and fails on console/CSP
// errors or missing SAMPLE content. Never fakes a screenshot: if no
// Chrome binary is found it exits non-zero saying so.
//
//   npm run screenshots
//   CHROME_BIN=/path/to/chrome npm run screenshots
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDevServer } from './dev-server.mjs';

const OUT_DIR = new URL('../docs/screenshots/', import.meta.url);

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  // Puppeteer-downloaded Chrome, if present on this machine.
  const cache = join(homedir(), '.cache', 'puppeteer');
  for (const [kind, exe] of [
    ['chrome-headless-shell', 'chrome-headless-shell-linux64/chrome-headless-shell'],
    ['chrome', 'chrome-linux64/chrome'],
  ]) {
    try {
      for (const version of readdirSync(join(cache, kind)).sort().reverse()) {
        const candidate = join(cache, kind, version, exe);
        if (existsSync(candidate)) return candidate;
      }
    } catch { /* not installed */ }
  }
  return 'google-chrome'; // PATH fallback; spawn error is reported honestly
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const chromeBin = findChrome();
  if (!chromeBin) throw new Error('No Chrome/Chromium binary found; set CHROME_BIN.');

  const server = await createDevServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const appUrl = `http://127.0.0.1:${server.address().port}/`;

  const profileDir = await mkdtemp(join(tmpdir(), 'kpi-chrome-'));
  const chrome = spawn(chromeBin, [
    '--headless=new', '--no-sandbox', '--disable-gpu',
    '--hide-scrollbars', '--force-device-scale-factor=1',
    '--window-size=1280,1000',
    '--remote-debugging-port=0', `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromeErr = '';
  chrome.stderr.on('data', (d) => { chromeErr += d; });

  try {
    // Chrome writes the chosen debugging port to DevToolsActivePort.
    let debugPort = null;
    for (let i = 0; i < 100 && !debugPort; i++) {
      try {
        const text = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
        debugPort = Number(text.split('\n')[0]);
      } catch { await sleep(100); }
    }
    if (!debugPort) throw new Error(`Chrome did not start. ${chromeErr.slice(0, 500)}`);

    const targets = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('No page target in headless Chrome.');

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    let nextId = 1;
    const pending = new Map();
    const consoleErrors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled'
          && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      } else if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(msg.params.exceptionDetails?.text ?? 'exception');
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        consoleErrors.push(msg.params.entry.text);
      }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) {
        throw new Error(`evaluate failed: ${expression} :: ${r.exceptionDetails.text}`);
      }
      return r.result.value;
    };
    const waitFor = async (expression, label, timeoutMs = 20_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (await evaluate(expression)) return;
        await sleep(200);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Emulation.setDeviceMetricsOverride',
      { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: appUrl });

    // Dashboard auto-computes the SAMPLE workspace on boot.
    await waitFor(
      `document.querySelectorAll('.kpi-card').length >= 6 && ` +
      `document.getElementById('dash-meta').textContent.includes('SAMPLE')`,
      'dashboard SAMPLE KPI cards');
    const dashText = await evaluate(`document.getElementById('dash-cards').innerText`);
    const healthText = await evaluate(`document.getElementById('health').textContent`);

    await mkdir(OUT_DIR, { recursive: true });
    const shots = [];
    const shoot = async (name) => {
      await sleep(350); // let layout settle
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      const path = new URL(`${name}.png`, OUT_DIR);
      await writeFile(path, Buffer.from(data, 'base64'));
      shots.push(path.pathname);
    };

    await shoot('dashboard');

    await evaluate(`document.querySelector('[data-view="datasets"]').click()`);
    await waitFor(`document.getElementById('dataset-list').innerText.includes('SAMPLE')`,
      'datasets list');
    // Open the SAMPLE column profile for the shot.
    await evaluate(`[...document.querySelectorAll('#dataset-list button')]
      .find(b => b.textContent === 'Profile')?.click()`);
    await waitFor(`!document.getElementById('profile-card').hidden && ` +
      `document.getElementById('profile-table').innerText.includes('revenue')`,
      'column profile');
    await shoot('datasets');

    await evaluate(`document.querySelector('[data-view="kpis"]').click()`);
    await waitFor(`document.getElementById('kpi-list').innerText.includes('Total Revenue')`,
      'KPI catalogue');
    await shoot('kpi-definitions');

    await evaluate(`document.querySelector('[data-view="history"]').click()`);
    await waitFor(`document.getElementById('run-list').innerText.includes('CSV')`,
      'history runs');
    await shoot('history');

    ws.close();
    if (consoleErrors.length) {
      throw new Error(`Console/CSP errors during proof:\n${consoleErrors.join('\n')}`);
    }
    console.log(JSON.stringify({
      appUrl, health: healthText, screenshots: shots,
      dashboardCards: dashText.split('\n').filter(Boolean).slice(0, 24),
      consoleErrors,
    }, null, 2));
  } finally {
    chrome.kill('SIGKILL');
    server.close();
  }
}

main().catch((err) => {
  console.error(`visual-proof failed: ${err.message}`);
  process.exit(1);
});
