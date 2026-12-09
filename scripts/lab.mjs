import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const base = 'http://127.0.0.1:3000';

async function request(path, method = 'GET') {
  const start = performance.now();
  const response = await fetch(base + path, { method, signal: AbortSignal.timeout(15000) });
  const body = await response.json();
  return { status: response.status, body, clientMs: performance.now() - start };
}

async function ok(path, method) {
  const result = await request(path, method);
  assert.ok(result.status < 300, JSON.stringify(result.body));
  return result;
}

function percentile(values, percent) {
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.ceil(sorted.length * percent / 100) - 1]);
}

function summarize(label, results) {
  const timings = results.map(row => row.body.timing);
  return {
    experiment: label,
    samples: results.length,
    clientP50ms: percentile(results.map(row => row.clientMs), 50),
    clientP95ms: percentile(results.map(row => row.clientMs), 95),
    sqlP50ms: percentile(timings.map(row => row.sqlMs), 50),
    poolP95ms: percentile(timings.map(row => row.poolMs), 95),
    inventoryP50ms: percentile(timings.map(row => row.inventoryMs), 50),
    sqlReads: timings.reduce((sum, row) => sum + row.queries, 0),
    downstreamCalls: timings.reduce((sum, row) => sum + row.downstreamCalls, 0),
    hits: timings.filter(row => row.cache === 'hit').length,
    joined: timings.filter(row => row.cache === 'joined').length,
  };
}

async function listing() {
  const rows = [];
  for (const [label, path] of [
    ['scan', '/products?plan=scan'],
    ['index', '/products'],
    ['deep offset', '/products?page=400'],
    ['serial inventory', '/products?downstream=serial'],
    ['batch inventory', '/products?downstream=batch'],
  ]) {
    await ok(path);
    const samples = [];
    for (let i = 0; i < 8; i++) samples.push(await ok(path));
    rows.push(summarize(label, samples));
  }
  const scan = await ok('/products?plan=scan');
  const indexed = await ok('/products');
  assert.deepEqual(scan.body.items, indexed.body.items);
  const preceding = await ok('/products?page=399');
  const cursor = encodeURIComponent(preceding.body.nextCursor);
  const path = '/products?after=' + cursor;
  assert.deepEqual((await ok(path)).body.items, (await ok('/products?page=400')).body.items);
  const cursorSamples = [];
  for (let i = 0; i < 8; i++) cursorSamples.push(await ok(path));
  rows.push(summarize('cursor at page 400', cursorSamples));
  console.table(rows);
  for (const path of ['?plan=scan', '', '?page=400', '?after=' + cursor]) {
    console.log('EXPLAIN ANALYZE', path || 'indexed page 1');
    for (const entry of (await ok('/lab/explain' + path)).body.plan) {
      console.log(Object.values(entry).join(' '));
    }
  }
}

async function cache() {
  // Allow any prior cache entry for this experiment to expire.
  const path = '/products?category=8&page=2&cache=';
  await ok(path + 'naive');
  const warm = await ok(path + 'naive');
  assert.equal(warm.body.timing.cache, 'hit');
  const rows = [summarize('warm Redis', [warm])];
  for (const mode of ['naive', 'coalesced']) {
    await delay(8500);
    const burst = await Promise.all(Array.from({ length: 40 }, () => ok(path + mode)));
    rows.push(summarize(mode, burst));
  }
  assert.ok(rows[1].sqlReads > 1);
  assert.equal(rows[2].sqlReads, 1);
  console.table(rows);
}

async function sale() {
  const rows = [];
  for (const mode of ['race', 'safe']) {
    await ok('/lab/reset-sale?stock=5', 'POST');
    const results = await Promise.all(Array.from({ length: 30 }, (_, id) =>
      request(`/buy?mode=${mode}&buyer=buyer-${id}&key=order-1`, 'POST')));
    assert.ok(results.every(row => row.status === 201 || row.status === 409));
    const { stock, orders } = (await ok('/lab/sale')).body;
    rows.push({ mode, orders, stock, soldOut: results.filter(row => row.status === 409).length });
    if (mode === 'race') assert.ok(orders > 5);
    else {
      assert.equal(stock, 0);
      assert.equal(orders, 5);
    }
  }
  console.table(rows);
  await ok('/lab/reset-sale?stock=1', 'POST');
  const path = '/buy?buyer=retry-buyer&key=same-key';
  const retries = await Promise.all(Array.from({ length: 8 }, () => ok(path, 'POST')));
  assert.equal(new Set(retries.map(row => row.body.orderId)).size, 1);
  assert.equal(retries.filter(row => !row.body.replay).length, 1);
  assert.deepEqual((await ok('/lab/sale')).body, { stock: 0, orders: 1 });
  console.log('Idempotency passed: eight requests, one order, one unit sold.');
}

async function checkout() {
  const buyers = 20;
  const seededStock = 1;
  const reset = await ok(`/lab/reset-sale?stock=${seededStock}`, 'POST');
  assert.equal(reset.body.stock, seededStock);
  assert.deepEqual((await ok('/lab/sale')).body, { stock: seededStock, orders: 0 });

  const results = await Promise.all(Array.from({ length: buyers }, (_, id) =>
    request(`/buy?mode=safe&buyer=buyer-${id}&key=checkout-${id}`, 'POST')));
  const accepted = results.filter(result => result.status === 201);
  const soldOut = results.filter(result => result.status === 409 && result.body.message === 'Sold out');
  const unexpected = results.filter(result => !accepted.includes(result) && !soldOut.includes(result));
  const { stock, orders } = (await ok('/lab/sale')).body;

  console.table([{ buyers, seededStock, accepted: accepted.length, soldOut: soldOut.length,
    unexpected: unexpected.length, stock, orders }]);
  assert.deepEqual(unexpected.map(({ status, body }) => ({ status, body })), []);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].body.replay, false);
  assert.ok(Number.isSafeInteger(accepted[0].body.orderId) && accepted[0].body.orderId > 0);
  assert.equal(soldOut.length, 19);
  assert.equal(stock, 0);
  assert.equal(orders, 1);
  console.log('Checkout passed: one unit sold, one order committed.');
}

const scenarios = { listing, cache, sale, checkout };
const chosen = process.argv[2];
try {
  await ok('/health');
  if (chosen === 'all') {
    for (const run of Object.values(scenarios)) await run();
  } else if (Object.hasOwn(scenarios, chosen)) {
    await scenarios[chosen]();
  } else {
    throw new Error('Usage: npm run lab -- listing|cache|sale|checkout|all');
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
