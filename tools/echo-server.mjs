import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';

const host = '127.0.0.1';
const port = 8787;
const etag = '"fixture-v1"';
const gzipBody = gzipSync('gzip fixture\n');

async function handle(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  switch (url.pathname) {
    case '/echo': {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        method: req.method, url: req.url, rawHeaders: req.rawHeaders,
        bodyBase64: Buffer.concat(chunks).toString('base64'),
      }));
      return;
    }
    case '/redirect':
      res.writeHead(302, { Location: '/echo', 'Set-Cookie': 'redirect=fixture; Path=/' });
      res.end('redirect fixture\n');
      return;
    case '/etag': {
      const tags = (req.headers['if-none-match'] ?? '').split(',').map(tag => tag.trim().replace(/^W\//, ''));
      const matched = tags.includes('*') || tags.includes(etag);
      const status = matched ? (['GET', 'HEAD'].includes(req.method) ? 304 : 412) : 200;
      res.writeHead(status, { ETag: etag });
      res.end(status === 200 ? 'etag fixture\n' : undefined);
      return;
    }
    case '/gzip':
      res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' });
      res.end(gzipBody);
      return;
    case '/set-cookie':
      res.writeHead(200, { 'Set-Cookie': ['first=fixture; Path=/', 'second=fixture; Path=/; HttpOnly'] });
      res.end('cookie fixture\n');
      return;
    case '/slow': {
      const ms = Number(url.searchParams.get('ms') ?? 1000);
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647) {
        res.writeHead(400).end('Invalid delay\n');
        return;
      }
      const timer = setTimeout(() => res.end('slow fixture\n'), ms);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    default:
      res.writeHead(404).end();
  }
}

createServer((req, res) => {
  handle(req, res).catch(() => res.destroy());
}).listen(port, host, () => console.info('Echo server listening on http://' + host + ':' + port));
