import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://inventory');
  if (url.pathname !== '/availability') {
    res.writeHead(404).end();
    return;
  }
  await delay(Number(url.searchParams.get('ms') ?? 0));
  const ids = (url.searchParams.get('ids') ?? '').split(',').map(Number);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(Object.fromEntries(ids.map(id => [id, id % 7 !== 0]))));
}).listen(3001);
