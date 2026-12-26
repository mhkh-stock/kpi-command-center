// Local dev/preview server — mirrors the Vercel shape without Vercel:
// static public/ + the real api/index.mjs handler (which seeds the
// SAMPLE workspace; in-memory unless DATABASE_URL is set), with the
// same security headers vercel.json applies in production, so CSP or
// header breakage shows up locally before deploy.
//
//   npm run dev            -> http://127.0.0.1:4173
//   PORT=8080 npm run dev
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import apiHandler from '../api/index.mjs';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/svg+xml',
  '.png': 'image/png',
};

async function securityHeaders() {
  try {
    const cfg = JSON.parse(
      await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
    return cfg.headers?.[0]?.headers ?? [];
  } catch {
    return [];
  }
}

export async function createDevServer() {
  const headers = await securityHeaders();
  return createServer(async (req, res) => {
    for (const h of headers) res.setHeader(h.key, h.value);
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/health' || url.pathname.startsWith('/api/')) {
      await apiHandler(req, res);
      return;
    }
    // Static file, SPA fallback to index.html (vercel.json rewrite).
    const rel = url.pathname === '/' ? 'index.html'
      : url.pathname === '/favicon.ico' ? 'favicon.svg'
        : normalize(url.pathname).replace(/^[/\\]+/, '');
    const filePath = join(PUBLIC_DIR, rel);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.statusCode = 403; res.end('Forbidden'); return;
    }
    try {
      const body = await readFile(filePath);
      res.setHeader('Content-Type', MIME[extname(filePath)] ?? 'application/octet-stream');
      res.end(body);
    } catch {
      const body = await readFile(join(PUBLIC_DIR, 'index.html'));
      res.setHeader('Content-Type', MIME['.html']);
      res.end(body);
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4173);
  const server = await createDevServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`KPI Command Center dev server: http://127.0.0.1:${port}`);
    console.log(process.env.DATABASE_URL
      ? 'Database: Postgres (DATABASE_URL set)'
      : 'Database: in-memory SAMPLE mode (DATABASE_URL unset)');
  });
}
