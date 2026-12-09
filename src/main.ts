import 'reflect-metadata';
import { BadRequestException, ConflictException, Controller, Get, Module, Post, Query, ServiceUnavailableException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createPool, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { createClient } from 'redis';
import { setTimeout as delay } from 'node:timers/promises';

const db = createPool({
  host: process.env.DB_HOST ?? '127.0.0.1', database: 'shop', user: 'shop',
  password: 'lab-shop', dateStrings: true, connectionLimit: 12,
});
const redis = createClient({ url: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379' });
redis.on('error', error => console.error('Redis:', error.message));
const inventoryUrl = process.env.INVENTORY_URL ?? 'http://127.0.0.1:3001';
const pageSize = 20;
const saleId = 1;

interface Product extends RowDataPacket {
  id: number;
  name: string;
  price_paise: number;
  created_at: string;
}

function integer(input: string | undefined, fallback: number, max: number, min = 0) {
  if (input === undefined) return fallback;
  const value = Number(input);
  if (!/^\d+$/.test(input) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BadRequestException('Invalid numeric parameter');
  }
  return value;
}

function choice(input: string | undefined, choices: string[]) {
  if (input === undefined) return choices[0];
  if (!choices.includes(input)) throw new BadRequestException('Invalid mode');
  return input;
}

function identifier(value: string | undefined) {
  if (!value || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
    throw new BadRequestException('Use a 1–64 character buyer or key');
  }
  return value;
}

function listingQuery(query: Record<string, string>) {
  const category = integer(query.category, 1, 10, 1);
  const page = integer(query.page, 1, 450, 1);
  const plan = choice(query.plan, ['indexed', 'scan']);
  const params: (number | string)[] = [category];
  let predicate = '';
  if (query.after !== undefined) {
    if (page !== 1 || typeof query.after !== 'string') throw new BadRequestException('Invalid cursor');
    const cursor = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|(\d{1,6})$/.exec(query.after);
    if (!cursor) throw new BadRequestException('Invalid cursor');
    predicate = ' AND (created_at < ? OR (created_at = ? AND id < ?))';
    params.push(cursor[1], cursor[1], Number(cursor[2]));
  }
  params.push(pageSize, (page - 1) * pageSize);
  const indexHint = plan === 'scan' ? 'IGNORE INDEX (listing_idx)' : '';
  const sql = `SELECT id, name, price_paise, created_at FROM products ${indexHint}
    WHERE category_id = ? AND active = 1 ${predicate}
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`;
  return { sql, params };
}

class Timings {
  poolMs = 0;
  sqlMs = 0;
  redisMs = 0;
  inventoryMs = 0;
  cache = 'off';
  queries = 0;
  downstreamCalls = 0;
}

async function readProducts(query: ReturnType<typeof listingQuery>, t: Timings) {
  const start = performance.now();
  const connection = await db.getConnection();
  t.poolMs += performance.now() - start;
  const beforeQuery = performance.now();
  t.queries++;
  try {
    const [rows] = await connection.query<Product[]>(query.sql, query.params);
    return rows;
  } finally {
    t.sqlMs += performance.now() - beforeQuery;
    connection.release();
  }
}

const refreshes = new Map<string, Promise<Product[]>>();

async function cachedProducts(query: ReturnType<typeof listingQuery>, mode: string, t: Timings) {
  if (mode === 'off') return readProducts(query, t);
  const key = 'catalog:' + JSON.stringify(query);
  let start = performance.now();
  const raw = await redis.get(key);
  t.redisMs += performance.now() - start;
  if (raw !== null) {
    t.cache = 'hit';
    return JSON.parse(raw) as Product[];
  }
  t.cache = 'miss';
  async function refresh() {
    // Simulate a slow refresh so a burst reliably overlaps the miss window.
    await delay(180);
    const rows = await readProducts(query, t);
    start = performance.now();
    await redis.set(key, JSON.stringify(rows), { EX: 8 });
    t.redisMs += performance.now() - start;
    return rows;
  }
  if (mode === 'naive') return refresh();
  const pending = refreshes.get(key);
  if (pending) {
    t.cache = 'joined';
    return pending;
  }
  const running = refresh();
  refreshes.set(key, running);
  try {
    return await running;
  } finally {
    refreshes.delete(key);
  }
}

async function enrich(rows: Product[], mode: string, ms: number, t: Timings) {
  const start = performance.now();
  async function lookup(ids: number[]): Promise<Record<number, boolean>> {
    t.downstreamCalls++;
    const response = await fetch(`${inventoryUrl}/availability?ids=${ids.join(',')}&ms=${ms}`,
      { signal: AbortSignal.timeout(1500) });
    if (!response.ok) throw new Error('Inventory response failed');
    return response.json();
  }
  try {
    if (mode === 'batch' && rows.length) {
      const availability = await lookup(rows.map(row => row.id));
      return rows.map(row => ({ ...row, available: availability[row.id] }));
    }
    const result = [];
    for (const row of rows) {
      const availability = await lookup([row.id]);
      result.push({ ...row, available: availability[row.id] });
    }
    return result;
  } catch {
    throw new ServiceUnavailableException('Inventory unavailable');
  } finally {
    t.inventoryMs = performance.now() - start;
  }
}

async function buySafely(buyer: string, key: string) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [order] = await connection.execute<ResultSetHeader>(
      'INSERT INTO orders (product_id,buyer,request_key) VALUES (?,?,?)', [saleId, buyer, key]);
    const [updated] = await connection.execute<ResultSetHeader>(
      'UPDATE inventory SET stock=stock-1 WHERE product_id=? AND stock>0', [saleId]);
    if (!updated.affectedRows) throw new ConflictException('Sold out');
    await connection.commit();
    return { orderId: order.insertId, replay: false };
  } catch (error) {
    await connection.rollback();
    if ((error as {code?: string}).code === 'ER_DUP_ENTRY') {
      const [orders] = await connection.execute<RowDataPacket[]>(
        'SELECT id FROM orders WHERE buyer=? AND request_key=?', [buyer, key]);
      if (orders[0]) return { orderId: orders[0].id, replay: true };
    }
    throw error;
  } finally {
    connection.release();
  }
}

@Controller()
class LabController {
  @Get('health')
  async health() {
    await Promise.all([db.query('SELECT 1'), redis.ping()]);
    return { ok: true };
  }

  @Get('products')
  async products(@Query() query: Record<string, string>) {
    const start = performance.now();
    const t = new Timings();
    const sql = listingQuery(query);
    const cache = choice(query.cache, ['off', 'naive', 'coalesced']);
    const downstream = choice(query.downstream, ['off', 'serial', 'batch']);
    const ms = integer(query.delay, 60, 500);
    try {
      const rows = await cachedProducts(sql, cache, t);
      const items = downstream === 'off' ? rows : await enrich(rows, downstream, ms, t);
      const last = rows.at(-1);
      return {
        items,
        nextCursor: rows.length === pageSize && last ? `${last.created_at}|${last.id}` : null,
        timing: { ...t, totalMs: performance.now() - start },
      };
    } finally {
      console.log(JSON.stringify({ path: '/products', elapsedMs: performance.now() - start, ...t }));
    }
  }

  @Get('lab/explain')
  async explain(@Query() query: Record<string, string>) {
    const { sql, params } = listingQuery(query);
    const [plan] = await db.query('EXPLAIN ANALYZE ' + sql, params);
    return { plan };
  }

  @Post('lab/reset-sale')
  async resetSale(@Query('stock') input?: string) {
    const stock = integer(input, 5, 100);
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        'INSERT INTO inventory (product_id,stock) VALUES (?,?) ON DUPLICATE KEY UPDATE stock=?',
        [saleId, stock, stock]);
      await connection.execute('DELETE FROM orders WHERE product_id=?', [saleId]);
      await connection.commit();
      return { stock };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  @Get('lab/sale')
  async sale() {
    const [rows] = await db.execute<RowDataPacket[]>(
      'SELECT stock, (SELECT COUNT(*) FROM orders WHERE product_id=?) AS orders FROM inventory WHERE product_id=?',
      [saleId, saleId]);
    return rows[0] ?? { stock: null, orders: 0 };
  }

  @Post('buy')
  async buy(@Query() query: Record<string, string>) {
    const mode = choice(query.mode, ['safe', 'race']);
    const buyer = identifier(query.buyer);
    const key = identifier(query.key);
    if (mode === 'safe') return buySafely(buyer, key);

    const [rows] = await db.execute<RowDataPacket[]>('SELECT stock FROM inventory WHERE product_id=?', [saleId]);
    if (!rows[0]?.stock) throw new ConflictException('Sold out');
    const staleStock = rows[0].stock;
    await delay(250);
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      const [order] = await connection.execute<ResultSetHeader>(
        'INSERT INTO orders (product_id,buyer,request_key) VALUES (?,?,?)', [saleId, buyer, key]);
      await connection.execute('UPDATE inventory SET stock=? WHERE product_id=?', [staleStock - 1, saleId]);
      await connection.commit();
      return { orderId: order.insertId };
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }
}

@Module({ controllers: [LabController] })
class LabModule {}

async function bootstrap() {
  await redis.connect();
  const app = await NestFactory.create(LabModule);
  await app.listen(3000, process.env.HOST ?? '127.0.0.1');
}

bootstrap().catch(error => {
  console.error(error);
  process.exit(1);
});
