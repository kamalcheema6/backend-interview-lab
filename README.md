# Backend Interview Lab

## Featured case study — Reliable checkout under concurrent demand

**MySQL owns the stock decision.** Every checkout attempts a conditional decrement on the same inventory row. MySQL serializes the writes and applies `stock > 0` as part of the update. The order insert and decrement share a transaction, so a sold-out request rolls back its provisional order.

**A retry can recover a committed order.** A unique key on `(buyer, request_key)` makes concurrent retries with the same buyer and key converge on one order ID. If MySQL commits but the HTTP response is lost or times out, the client can retry with that key to recover the order. If the transaction rolled back, a retry attempts the checkout again. A different key starts a new attempt, and a sold-out response is not recorded for replay.

Run `npm run lab -- checkout` after starting Docker Compose to verify the [20-buyer, one-unit scenario](#case-study--20-buyers-competing-for-the-last-unit). Use `npm run lab -- sale` to exercise concurrent retries with the same key.

### Observed results

Recorded on Dec 9, 2026 using Docker Compose and MySQL 8.4.

| Scenario | Requests | Starting stock | Committed orders | Sold out | Final stock |
| --- | ---: | ---: | ---: | ---: | ---: |
| Last-unit checkout | 20 | 1 | 1 | 19 | 0 |
| Read-then-write baseline | 30 | 5 | 30 | 0 | 4 |
| Transactional checkout | 30 | 5 | 5 | 25 | 0 |

The last-unit test returned no unexpected responses. In the retry test, eight concurrent requests with the same buyer and key returned the same order ID and sold one unit.

## About the lab

A local NestJS storefront with MySQL 8.4, Redis, and a separate HTTP inventory simulator. Seed data includes 100,000 products, ten categories, inactive rows, and repeated timestamps within categories. Flash-sale stock comes from a separate MySQL table. All data is synthetic.

## Start here

Prerequisites on Ubuntu: Docker with Compose v2, Node.js 22 or later, npm, and port 3000 available. Docker builds the server and installs its dependencies. The host Node.js runs the experiment scripts using built-in modules.

Open a terminal in the extracted project folder.

```bash
docker compose up --build -d
docker compose ps
curl -fsS http://127.0.0.1:3000/health
npm run lab -- listing
npm run lab -- cache
npm run lab -- sale
```

Wait for the health endpoint to return `{"ok":true}` before running the experiments. If startup takes longer, check `docker compose logs --tail=80 mysql api inventory`. The initial MySQL boot runs the seed SQL. A later boot reuses the named volume. Run experiments one at a time, especially sales, since the runner resets the one demo SKU. Stop containers with `docker compose down`. Preserve the volume if you want to keep your lab state.

## 1. Listing latency and slow query investigation

```bash
curl -fsS 'http://127.0.0.1:3000/products?category=1&plan=scan'
curl -fsS 'http://127.0.0.1:3000/products?category=1'
curl -fsS 'http://127.0.0.1:3000/lab/explain?category=1&plan=scan'
curl -fsS 'http://127.0.0.1:3000/lab/explain?category=1'
docker compose logs --tail=30 api
```

Use the same category and page in both requests. The lab uses an index hint to expose the baseline scan while keeping the dataset and results identical. The runner asserts identical product rows. In a real service, start with the actual unmodified slow query. Compare actual rows, loops, sort work, and timing for the scan and composite index. The index uses the equality filters first and the ordered timestamp and ID next. The ID breaks timestamp ties. The query also selects name and price, which are outside this index, so explain the cost of fetching those columns if asked about covering indexes.

Compare deep page 400 with a cursor obtained from page 399. The runner checks that both return the same rows. Offset discards preceding rows; the cursor starts from the preceding timestamp and ID. The cursor is for sequential navigation and is scoped to the same filters and sort. It cannot directly jump to an arbitrary page. A changing dataset can affect what users see across requests.

Each API response contains pool wait, SQL round-trip time, Redis time, downstream time, query count, and downstream call count. API `totalMs` covers the handler up to response construction. Client timing also includes HTTP transport, response serialization and parsing. The listing runner gives small-sample local p50/p95 for comparison. Record multiple runs and avoid extrapolating production capacity.

### Find expensive query shapes in MySQL

```bash
docker compose exec mysql mysql -uroot -plab-root -e "
SELECT LEFT(DIGEST_TEXT,120) AS statement_shape, COUNT_STAR AS calls,
       ROUND(SUM_TIMER_WAIT/1000000000000,3) AS total_seconds,
       SUM_ROWS_EXAMINED AS examined, SUM_ROWS_SENT AS sent
FROM performance_schema.events_statements_summary_by_digest
WHERE SCHEMA_NAME='shop' AND DIGEST_TEXT LIKE 'SELECT%PRODUCTS%'
ORDER BY SUM_TIMER_WAIT DESC LIMIT 10;"
```

Use digests to distinguish an individually slow statement from a cheap statement multiplied by high volume. Get representative parameters from request traces. Check the actual query plan in the lab, staging, or another appropriate environment because EXPLAIN ANALYZE executes the statement. Compare plan output with app-side SQL timings, which also include driver and transfer overhead.

### Downstream diagnosis

The runner compares 20 sequential inventory calls with one batch call for the same page. Default simulator delay is 60 ms per call. You can also run:

```bash
curl -fsS 'http://127.0.0.1:3000/products?downstream=serial&delay=150'
curl -fsS 'http://127.0.0.1:3000/products?downstream=batch&delay=150'
```

Check whether SQL time stays in the same range while downstream duration and call counts change. The availability simulator is separate from flash-sale stock. Its values represent synthetic enrichment only. Checkout always uses MySQL stock.

## 2. Redis cache stampede

```bash
npm run lab -- cache
```

The runner verifies a warm Redis hit, waits for the eight-second TTL, and sends 40 simultaneous reads for a single listing. It compares naive cache-aside with request coalescing. The 180 ms lab delay gives requests a predictable window to overlap. Compare `sqlReads`, `joined`, pool wait, and p95. A coalesced burst should have one SQL refresh on this instance. Even if the p95 change is small, the reduction in DB reads matters.

Follow-ups:

- **Four API instances?** The promise map is per process. Cross-instance coordination could use a Redis lease with a unique token, bounded expiry and token-checked release. Recheck the cache after acquiring the lease so you avoid refreshing a newly populated key. Design for the holder crashing or a refresh outliving the lease. This is interview theory in this lab.
- **Many keys expire at once?** TTL jitter spreads expiries. Single-key coalescing handles contention on one key. For known hot listings, discuss refresh ahead or serving stale values within an explicit freshness window.
- **Redis unavailable?** Choose a failure policy and protect MySQL with bounded concurrency and timeouts before falling back. This lab requires Redis at startup.
- **Product update?** Discuss invalidation after commit, race windows, stale repopulation, and how much staleness users can tolerate. Keep checkout inventory authoritative in MySQL.

## 3. Flash sale, overselling and duplicate retries

### Case study — 20 buyers competing for the last unit

Start the lab with Docker Compose and wait for `/health` to return `{"ok":true}`. Then run:

```bash
npm run lab -- checkout
```

The runner resets the demo SKU to one unit and zero orders. It sends 20 parallel requests to the NestJS checkout endpoint with distinct buyer IDs and request keys. Each buyer competes for inventory independently.

| Assertion | Expected value |
| --- | ---: |
| HTTP 201 with a new order ID | 1 |
| HTTP 409 with message `Sold out` | 19 |
| Unexpected responses | 0 |
| Inventory remaining in MySQL | 0 |
| Committed orders in MySQL | 1 |

The handler inserts the order and decrements inventory in the same MySQL transaction. The update's `stock > 0` predicate is evaluated as part of the write. Once the winner commits, competing updates affect zero rows. Those transactions roll back their provisional orders before returning HTTP 409. The runner verifies both the HTTP outcomes and the committed state read from MySQL through `GET /lab/sale`. It exits with a nonzero status if any assertion fails.

### Compare with the race condition and exercise retries

```bash
npm run lab -- sale
```

The script resets stock to five, then launches 30 concurrent buyers. In race mode, buyers read stock before writing a stale value after a simulated delay. Stock can end at four even when more than five orders were accepted. In safe mode, the order insert and conditional decrement share a transaction.

```sql
UPDATE inventory
SET stock = stock - 1
WHERE product_id = ? AND stock > 0;
```

The DB serializes writes to the same row. If the update affects zero rows, the transaction rolls back the order and returns sold out. Verify **5 orders, 25 sold-out responses, 0 stock**. The script then fires eight identical requests against one unit. A unique buyer/request-key constraint ensures that successful retries return the same order ID. Independent buyers compete for stock even when they choose the same request-key string.

Follow-ups:

- **Same user, different request keys?** Idempotency deduplicates retries of the same request. A separate business rule such as a unique sale/buyer constraint enforces one unit per customer. That rule is not enabled in this lab.
- **Payment provider takes seconds?** Use a short database transaction to create an expiring reservation. Process payment outside the transaction. Define confirmed, expired and cancelled transitions, idempotent webhooks, and how late payment is refunded or reconciled.
- **One SKU receives 50,000 requests?** Protect the hot row with admission control, rate limits, a waiting room or bounded queue. Plan fairness, queue time, backpressure, and early sold-out signals. Keep a durable source of truth and reconcile stock. A queue can deliver a message twice, so consumer idempotency still matters.
- **Order plus event?** Store the outbox record in the same transaction as the order, then publish asynchronously. Consumers deduplicate. Think through retry, replay, ordering by aggregate, and dead-letter handling.
- **Deadlocks or ambiguous client timeout?** Keep transactions short and lock resources in consistent order. For retryable DB faults, retry with bounded backoff and the same idempotency key. If the commit outcome is unknown, look up the key before attempting the operation again.
- **Read replicas?** Catalog traffic can tolerate some lag. Route stock decisions and read-after-write requirements according to their consistency needs.

## How to answer the listing question in an interview

“I would first establish which requests are slow and since when. I would compare p95 by filter, page depth, and traffic level, then inspect comparable slow and fast traces. I would separate connection wait, SQL time and query count, Redis hits and misses, and inventory timing and call count. If a scan dominates, I would compare execution plans and test an index or keyset pagination. If expiry causes many callers to rebuild the same result, I would coalesce refreshes. If per-product inventory calls dominate, I would batch them. I would remeasure the same workload and verify listing order, availability behavior and error rate.”

Add one example from your own run. “For the same category and page, client p95 changed from ___ to ___ and EXPLAIN ANALYZE showed ___. For the cache burst, SQL reads changed from ___ to ___.” Use the numbers you observed.

## Study order at 2–3 hours per week

| Week | Hands-on work | Interview practice |
| --- | --- | --- |
| 1 | 90 min for listing, EXPLAIN ANALYZE, pagination and downstream batching | 30 min to record the listing answer and explain one measured result |
| 2 | 60–90 min for Redis hit, expiry and concurrent misses | 30 min on multiple instances, invalidation and what happens when Redis is down |
| 3 | 90 min for race, safe stock and idempotent retries | 30 min on one-per-buyer rules, payment reservations and hot SKU protection |
| 4 | 60 min to draw a sale architecture and trace a failed payment or replayed event | 45–60 min mock interview on consistency, capacity, queues and failure recovery |

## Terms to explain in your own words

| Area | Terms and the question you should be able to answer |
| --- | --- |
| Observability | p50/p95/p99, throughput, concurrency, error rate, SLO, traces, pool wait. Which metric tells you tail requests are slow? |
| MySQL optimization | Execution plan, estimated vs actual rows, rows examined vs returned, selectivity, cardinality, composite index and leftmost prefix, covering index, sargability, filesort, clustered primary index and secondary indexes, offset vs keyset. Why might an index be unused, expensive to maintain, or insufficient for the requested sort? |
| Concurrency | Race condition, lost update, atomic conditional write, transaction boundaries, isolation, row locking, deadlock, optimistic vs pessimistic locking, unique constraints and idempotency. What prevents two successful orders for the last unit? |
| Caching | Cache-aside, TTL, hit ratio, hot key, stampede, coalescing, jitter, expiry vs invalidation, stale reads, distributed leases. What happens when a hot key expires or Redis is down? |
| Service design | N+1 calls, batching, timeouts, retry budgets, backoff with jitter, circuit breakers, backpressure, rate limiting, load shedding. How do you avoid multiplying load during a partial outage? |
| Async and scale | Read replicas and lag, partitions, queues, at-least-once delivery, consumer dedupe, outbox, DLQ, reconciliation. What happens if the DB commits but message publishing fails? |

For each experiment, record the inputs, p95, relevant dependency counts, correctness check, and what would change in a multi-instance deployment. Your local measurements support the interview story. The production follow-ups above are design discussion.
