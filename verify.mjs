import pg from 'pg';

const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

async function resetState(initialStock) {
  await pool.query('TRUNCATE naive_orders, safe_orders RESTART IDENTITY');
  await pool.query(
    `INSERT INTO items (id, name, stock)
     VALUES (1, 'Limited Item', $1)
     ON CONFLICT (id) DO UPDATE SET stock = EXCLUDED.stock`,
    [initialStock]
  );
}

async function testNaiveStockRace(initialStock, concurrency) {
  await resetState(initialStock);
  const latencies = [];
  const t0 = performance.now();

  const results = await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const start = performance.now();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT stock FROM items WHERE id = 1');
        if (rows[0].stock >= 1) {
          await client.query('UPDATE items SET stock = stock - 1 WHERE id = 1');
          await client.query(
            'INSERT INTO naive_orders (item_id, request_key) VALUES (1, $1)',
            [`req-${i}`]
          );
          await client.query('COMMIT');
          return 'succeeded';
        }
        await client.query('ROLLBACK');
        return 'out_of_stock';
      } finally {
        client.release();
        latencies.push(performance.now() - start);
      }
    })
  );

  const elapsedMs = performance.now() - t0;
  const { rows: [item] } = await pool.query('SELECT stock FROM items WHERE id = 1');
  const { rows: [{ count }] } = await pool.query('SELECT COUNT(*)::int AS count FROM naive_orders');
  latencies.sort((a, b) => a - b);

  return {
    name: '1. Naive SELECT -> UPDATE (no lock)',
    initialStock,
    concurrency,
    ordersCreated: count,
    finalStock: item.stock,
    oversold: count - initialStock,
    rejected: results.filter((r) => r === 'out_of_stock').length,
    totalMs: Number(elapsedMs.toFixed(1)),
    p50Ms: Number(percentile(latencies, 0.5).toFixed(1)),
    p95Ms: Number(percentile(latencies, 0.95).toFixed(1)),
  };
}

async function testForUpdateStock(initialStock, concurrency) {
  await resetState(initialStock);
  const latencies = [];
  const t0 = performance.now();

  const results = await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const start = performance.now();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const { rows } = await client.query('SELECT stock FROM items WHERE id = 1 FOR UPDATE');
        if (rows[0].stock >= 1) {
          await client.query('UPDATE items SET stock = stock - 1 WHERE id = 1');
          await client.query(
            'INSERT INTO safe_orders (item_id, idempotency_key, status) VALUES (1, $1, $2)',
            [`for-update-${i}`, 'confirmed']
          );
          await client.query('COMMIT');
          return 'succeeded';
        }
        await client.query('ROLLBACK');
        return 'out_of_stock';
      } finally {
        client.release();
        latencies.push(performance.now() - start);
      }
    })
  );

  const elapsedMs = performance.now() - t0;
  const { rows: [item] } = await pool.query('SELECT stock FROM items WHERE id = 1');
  const { rows: [{ count }] } = await pool.query('SELECT COUNT(*)::int AS count FROM safe_orders');
  latencies.sort((a, b) => a - b);

  return {
    name: '2. Pessimistic lock (SELECT ... FOR UPDATE)',
    initialStock,
    concurrency,
    ordersCreated: count,
    finalStock: item.stock,
    oversold: Math.max(0, count - initialStock),
    rejected: results.filter((r) => r === 'out_of_stock').length,
    totalMs: Number(elapsedMs.toFixed(1)),
    p50Ms: Number(percentile(latencies, 0.5).toFixed(1)),
    p95Ms: Number(percentile(latencies, 0.95).toFixed(1)),
  };
}

async function testAtomicConditionalUpdate(initialStock, concurrency) {
  await resetState(initialStock);
  const latencies = [];
  const t0 = performance.now();

  const results = await Promise.all(
    Array.from({ length: concurrency }, async (_, i) => {
      const start = performance.now();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query(
          `INSERT INTO safe_orders (item_id, idempotency_key, status)
           VALUES (1, $1, 'confirmed')
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING id`,
          [`atomic-${i}`]
        );
        if (inserted.rowCount === 0) {
          await client.query('ROLLBACK');
          return 'duplicate';
        }
        const updated = await client.query(
          'UPDATE items SET stock = stock - 1 WHERE id = 1 AND stock >= 1 RETURNING stock'
        );
        if (updated.rowCount === 0) {
          await client.query('ROLLBACK');
          return 'out_of_stock';
        }
        await client.query('COMMIT');
        return 'succeeded';
      } finally {
        client.release();
        latencies.push(performance.now() - start);
      }
    })
  );

  const elapsedMs = performance.now() - t0;
  const { rows: [item] } = await pool.query('SELECT stock FROM items WHERE id = 1');
  const { rows: [{ count }] } = await pool.query('SELECT COUNT(*)::int AS count FROM safe_orders');
  latencies.sort((a, b) => a - b);

  return {
    name: '3. Conditional UPDATE (stock >= 1) + UNIQUE key',
    initialStock,
    concurrency,
    ordersCreated: count,
    finalStock: item.stock,
    oversold: Math.max(0, count - initialStock),
    rejected: results.filter((r) => r === 'out_of_stock').length,
    totalMs: Number(elapsedMs.toFixed(1)),
    p50Ms: Number(percentile(latencies, 0.5).toFixed(1)),
    p95Ms: Number(percentile(latencies, 0.95).toFixed(1)),
  };
}

async function testDuplicateRetries() {
  const initialStock = 100;
  const retries = 20;
  const key = 'webhook-retry-20261211-001';

  // Naive: SELECT before INSERT without UNIQUE constraint
  await resetState(initialStock);
  await Promise.all(
    Array.from({ length: retries }, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const exists = await client.query(
          'SELECT id FROM naive_orders WHERE request_key = $1',
          [key]
        );
        if (exists.rowCount === 0) {
          await client.query('UPDATE items SET stock = stock - 1 WHERE id = 1');
          await client.query(
            'INSERT INTO naive_orders (item_id, request_key) VALUES (1, $1)',
            [key]
          );
        }
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    })
  );
  const { rows: [naiveItem] } = await pool.query('SELECT stock FROM items WHERE id = 1');
  const { rows: [{ count: naiveCount }] } = await pool.query('SELECT COUNT(*)::int AS count FROM naive_orders');

  // Safe: UNIQUE(idempotency_key) + ON CONFLICT DO NOTHING
  await resetState(initialStock);
  const safeResults = await Promise.all(
    Array.from({ length: retries }, async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query(
          `INSERT INTO safe_orders (item_id, idempotency_key, status)
           VALUES (1, $1, 'confirmed')
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING id`,
          [key]
        );
        if (inserted.rowCount === 0) {
          await client.query('ROLLBACK');
          return 'deduped';
        }
        await client.query('UPDATE items SET stock = stock - 1 WHERE id = 1 AND stock >= 1');
        await client.query('COMMIT');
        return 'created';
      } finally {
        client.release();
      }
    })
  );
  const { rows: [safeItem] } = await pool.query('SELECT stock FROM items WHERE id = 1');
  const { rows: [{ count: safeCount }] } = await pool.query('SELECT COUNT(*)::int AS count FROM safe_orders');

  return {
    retries,
    naive: { ordersCreated: naiveCount, stockAfter: naiveItem.stock },
    safe: {
      ordersCreated: safeCount,
      stockAfter: safeItem.stock,
      dedupedResponses: safeResults.filter((r) => r === 'deduped').length,
    },
  };
}

async function testExternalApiBoundary() {
  const smallPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
  });

  const concurrency = 25;
  const externalApiMs = 200;

  // Anti-pattern: hold FOR UPDATE transaction across external 200ms API call
  await resetState(100);
  const tBadStart = performance.now();
  let readWaitBadMs = 0;
  await Promise.all([
    ...Array.from({ length: concurrency }, async (_, i) => {
      const client = await smallPool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT stock FROM items WHERE id = 1 FOR UPDATE');
        await sleep(externalApiMs);
        await client.query('UPDATE items SET stock = stock - 1 WHERE id = 1');
        await client.query(
          'INSERT INTO safe_orders (item_id, idempotency_key, status) VALUES (1, $1, $2)',
          [`ext-bad-${i}`, 'confirmed']
        );
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    }),
    (async () => {
      await sleep(30);
      const r0 = performance.now();
      await smallPool.query('SELECT 1');
      readWaitBadMs = performance.now() - r0;
    })(),
  ]);
  const badTotalMs = performance.now() - tBadStart;

  // Safe pattern: short reserve tx -> release connection -> external API -> short confirm tx
  await resetState(100);
  const tGoodStart = performance.now();
  let readWaitGoodMs = 0;
  await Promise.all([
    ...Array.from({ length: concurrency }, async (_, i) => {
      const key = `ext-good-${i}`;
      // Step 1: Short DB reservation (no external I/O inside transaction)
      const client = await smallPool.connect();
      let orderId;
      try {
        await client.query('BEGIN');
        const ins = await client.query(
          `INSERT INTO safe_orders (item_id, idempotency_key, status)
           VALUES (1, $1, 'pending')
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING id`,
          [key]
        );
        if (ins.rowCount === 0) {
          await client.query('ROLLBACK');
          return;
        }
        const upd = await client.query(
          'UPDATE items SET stock = stock - 1 WHERE id = 1 AND stock >= 1 RETURNING stock'
        );
        if (upd.rowCount === 0) {
          await client.query('ROLLBACK');
          return;
        }
        orderId = ins.rows[0].id;
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      // Step 2: External payment / API call outside DB transaction
      await sleep(externalApiMs);

      // Step 3: Short DB status confirmation
      await smallPool.query('UPDATE safe_orders SET status = $1 WHERE id = $2', ['confirmed', orderId]);
    }),
    (async () => {
      await sleep(30);
      const r0 = performance.now();
      await smallPool.query('SELECT 1');
      readWaitGoodMs = performance.now() - r0;
    })(),
  ]);
  const goodTotalMs = performance.now() - tGoodStart;

  await smallPool.end();

  return {
    concurrency,
    poolMax: 10,
    externalApiMs,
    lockAcrossExternalApi: {
      totalMs: Number(badTotalMs.toFixed(1)),
      unrelatedQueryWaitMs: Number(readWaitBadMs.toFixed(1)),
    },
    reserveThenExternalApi: {
      totalMs: Number(goodTotalMs.toFixed(1)),
      unrelatedQueryWaitMs: Number(readWaitGoodMs.toFixed(1)),
    },
  };
}

async function main() {
  const s1 = [];
  s1.push(await testNaiveStockRace(5, 50));
  s1.push(await testForUpdateStock(5, 50));
  s1.push(await testAtomicConditionalUpdate(5, 50));

  const s2 = await testDuplicateRetries();
  const s3 = await testExternalApiBoundary();

  console.log('\n=== Scenario 1: 50 Concurrent Requests for 5 Remaining Items ===');
  console.table(s1);

  console.log('\n=== Scenario 2: 20 Concurrent Retries with Same Request Key ===');
  console.log(JSON.stringify(s2, null, 2));

  console.log('\n=== Scenario 3: 25 Concurrent Requests Calling a 200ms External API (DB Pool=10) ===');
  console.log(JSON.stringify(s3, null, 2));

  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
