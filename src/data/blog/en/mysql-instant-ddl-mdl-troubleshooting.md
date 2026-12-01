---
author: Myeonsoo Kim
pubDatetime: 2026-01-23T10:00:00Z
title: "INSTANT DDL, so why the timeout? A hands-on guide to diagnosing MySQL metadata locks"
featured: false
draft: false
translationKey: mysql-instant-ddl-mdl-troubleshooting
tags:
  - mysql
  - aurora
  - database
  - ddl
  - troubleshooting
  - operations
description: "An ALTER TABLE run with ALGORITHM=INSTANT failed with a timeout after 45 seconds. INSTANT wasn't slow: the DDL never even started, because it was stuck acquiring the MDL. This post covers the two-session diagnosis method, analyzing Idle in Transaction sessions, and criteria for a safe KILL."
---

## Table of Contents

## Executive Summary

> **Environment**: Aurora MySQL 3.x (MySQL 8.0.39 compatible), InnoDB, ROW_FORMAT=Dynamic
>
> **Operational constraints**: 24/7 traffic, no regular maintenance window, a policy of no DDL during peak hours

I trusted the line "INSTANT DDL finishes in milliseconds" and ran an ALTER TABLE with `ALGORITHM=INSTANT`. 45 seconds later I got a `Lock wait timeout exceeded` error.

**My first thought**: "It's INSTANT, so why did it take 45 seconds? Are the docs wrong?"

**The real cause**: INSTANT DDL was not slow. **The DDL never even started; it was stuck acquiring the MDL (metadata lock).**

**Result**: after KILLing two blocker sessions (Idle in Transaction), **the DDL finished in 50ms**. INSTANT DDL shows its real speed as soon as it gets the MDL.

What this post covers:
- INSTANT DDL also needs an MDL EXCLUSIVE lock
- **The two-session diagnosis method**: why you can't find the blocker from a single session
- **Idle in Transaction**: why a session with `trx_query=NULL` is still a blocker
- **Criteria for a safe KILL**: when it is OK to kill a session
- A checklist to prevent recurrence

> **If you want the theory**: the internals of MDL, the Data Dictionary architecture, the convoy effect and other deeper topics are covered in ["Why one ALTER TABLE line brought down a production service"](/en/posts/aurora-mysql-metadata-lock-deep-dive).

---

## 1. Reproducing the situation: "It's INSTANT, so why 45 seconds?"

### 1.1 Scenario

On a quiet afternoon, I wanted to add a column to the `reviews` table.

```sql
-- Set a short session timeout (to fail fast)
SET SESSION lock_wait_timeout = 45;

-- Run INSTANT DDL
ALTER TABLE reviews
ADD COLUMN platform_order_id VARCHAR(50) NULL,
ALGORITHM=INSTANT;
```

45 seconds later:

```
ERROR 1205 (HY000): Lock wait timeout exceeded; try restarting transaction
```

### 1.2 My first, wrong hypotheses

I knew that "INSTANT DDL finishes in milliseconds regardless of table size". So at first I thought:

- "Is the table too big for INSTANT?"
- "Is the MySQL version too old to support INSTANT?"
- "Did it fall back to INPLACE instead of INSTANT?"

All wrong. **The problem was not how fast the DDL ran, but the MDL acquisition step before the DDL starts.**

---

## 2. Key insight: INSTANT DDL needs an MDL too

### 2.1 How INSTANT DDL actually runs

```mermaid
flowchart LR
    subgraph INSTANT["INSTANT DDL execution flow"]
        A["1. Try to acquire MDL EXCLUSIVE"] --> B["2. Modify the Data Dictionary"]
        B --> C["3. Release the MDL"]
    end

    A -. "Stuck here! 45 s wait" .-> BLOCK["[waiting]"]
    B -. "milliseconds" .-> FAST1["[done]"]
    C -. "milliseconds" .-> FAST2["[done]"]
```

INSTANT DDL is fast because step 2 (modifying the Data Dictionary) finishes in milliseconds. But **step 1 (acquiring the MDL) is still required**, and if it gets stuck there, it waits whether it is INSTANT or INPLACE.

### 2.2 Why MDL acquisition gets stuck

```mermaid
sequenceDiagram
    participant Worker as Worker transaction
    participant DDL as ALTER TABLE
    participant NewQuery as New queries

    Worker->>Worker: BEGIN (start transaction)
    Worker->>Worker: SELECT * FROM reviews (acquire MDL SHARED)
    Worker->>Worker: External API call (takes long...)
    Note over Worker: Holding MDL SHARED

    DDL->>DDL: ALTER TABLE ... ALGORITHM=INSTANT
    DDL-->>Worker: Request MDL EXCLUSIVE (wait)
    Note over DDL: PENDING state

    NewQuery->>NewQuery: SELECT * FROM reviews
    NewQuery-->>DDL: Request MDL SHARED (wait)
    Note over NewQuery: Waiting behind the DDL (convoy effect)

    Worker->>Worker: COMMIT (7 minutes later)
    Note over Worker: Release MDL SHARED

    DDL->>DDL: Acquire MDL EXCLUSIVE
    DDL->>DDL: Modify Data Dictionary (milliseconds)
    DDL->>DDL: Release MDL
```

Key points:
1. If someone **opens a transaction on the table and does not commit**, the MDL SHARED lock is held
2. ALTER TABLE needs MDL EXCLUSIVE, which **waits until every existing MDL is released**
3. While the EXCLUSIVE request is waiting, **every request behind it (including SELECT) waits in the queue too** (convoy effect)

---

## 3. The two-session diagnosis method

### 3.1 Why a single session doesn't work

This is what I tried first:

```sql
-- In the same session that ran ALTER TABLE
SELECT * FROM performance_schema.metadata_locks
WHERE OBJECT_NAME = 'reviews';
```

Result: **an empty result** or **only the session itself**

Why? While ALTER TABLE is waiting, **that session is blocked** and can't run another query. The MySQL client is waiting for the ALTER TABLE result.

### 3.2 Diagnosing with two sessions

> **Check first**: in environments where the `metadata_locks` table is disabled, you may get an empty result. Use the query below to check whether it's enabled, and enable it if needed.
> ```sql
> -- Check whether it is enabled
> SELECT * FROM performance_schema.setup_instruments
> WHERE NAME = 'wait/lock/metadata/sql/mdl';
>
> -- If disabled, enable it (requires SUPER privilege)
> UPDATE performance_schema.setup_instruments
> SET ENABLED = 'YES', TIMED = 'YES'
> WHERE NAME = 'wait/lock/metadata/sql/mdl';
> ```
> **Note**: this doesn't work when `performance_schema` itself is OFF (`performance_schema=OFF`). In that case you need to set `performance_schema=ON` in `my.cnf` and restart.

**Session 1** (terminal 1):
```sql
-- Run ALTER TABLE (it stays in the waiting state)
SET SESSION lock_wait_timeout = 300;  -- raise to 5 minutes to give time for diagnosis
ALTER TABLE reviews ADD COLUMN test_col VARCHAR(50) NULL, ALGORITHM=INSTANT;
```

**Session 2** (terminal 2):
```sql
-- Run the blocker-tracing query
SELECT
    waiting.LOCK_TYPE AS waiting_lock,
    waiting_thd.PROCESSLIST_ID AS waiting_pid,
    waiting_thd.PROCESSLIST_TIME AS waiting_sec,
    blocking.LOCK_TYPE AS blocking_lock,
    blocking_thd.PROCESSLIST_ID AS blocking_pid,
    blocking_thd.PROCESSLIST_TIME AS blocking_sec,
    blocking_thd.PROCESSLIST_STATE AS blocking_state
FROM performance_schema.metadata_locks waiting
JOIN performance_schema.metadata_locks blocking
    ON waiting.OBJECT_SCHEMA = blocking.OBJECT_SCHEMA
    AND waiting.OBJECT_NAME = blocking.OBJECT_NAME
    AND waiting.LOCK_STATUS = 'PENDING'
    AND blocking.LOCK_STATUS = 'GRANTED'
JOIN performance_schema.threads waiting_thd
    ON waiting.OWNER_THREAD_ID = waiting_thd.THREAD_ID
JOIN performance_schema.threads blocking_thd
    ON blocking.OWNER_THREAD_ID = blocking_thd.THREAD_ID
WHERE waiting.OBJECT_TYPE = 'TABLE'
  AND waiting.OBJECT_SCHEMA = DATABASE()  -- limit to the current DB (avoid false hits on same-named tables)
  AND waiting.OBJECT_NAME = 'reviews';
```

Result:
```
+---------------+-------------+------------+---------------+-------------+-------------+----------------+
| waiting_lock  | waiting_pid | waiting_sec| blocking_lock | blocking_pid| blocking_sec| blocking_state |
+---------------+-------------+------------+---------------+-------------+-------------+----------------+
| EXCLUSIVE     | 999         | 45         | SHARED_READ   | 123         | 420         | Sleep          |
+---------------+-------------+------------+---------------+-------------+-------------+----------------+
```

Reading it: **PID 123 has held SHARED_READ for 7 minutes (420 seconds) and is in the Sleep state.** The ALTER TABLE (PID 999) has been waiting for 45 seconds.

### 3.3 Two-session diagnosis flow, summarized

```mermaid
sequenceDiagram
    participant T1 as Terminal 1
    participant T2 as Terminal 2
    participant MySQL as MySQL Server

    T1->>MySQL: SET lock_wait_timeout = 300
    T1->>MySQL: ALTER TABLE ... (starts waiting)
    Note over T1,MySQL: Session 1 is blocked

    T2->>MySQL: Run blocker-tracing query
    MySQL-->>T2: blocking_pid=123, blocking_state='Sleep'

    T2->>MySQL: SELECT * FROM information_schema.innodb_trx WHERE trx_mysql_thread_id = 123
    MySQL-->>T2: trx_query=NULL, trx_rows_locked=0

    Note over T2: Confirm "Idle in Transaction" state
    T2->>MySQL: KILL 123
    MySQL-->>T1: ALTER TABLE done (milliseconds)
```

---

## 4. "Idle in Transaction": finding the real culprit

### 4.1 Looking closely at the blocker session

Once you have the blocker PID, check the state of its transaction:

```sql
SELECT
    trx_id,
    trx_state,
    trx_started,
    TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS duration_sec,
    trx_mysql_thread_id,
    trx_query,
    trx_rows_locked,
    trx_rows_modified
FROM information_schema.innodb_trx
WHERE trx_mysql_thread_id = 123\G
```

Result:
```
         trx_id: 12345678
      trx_state: RUNNING
    trx_started: 2026-01-23 14:30:00
   duration_sec: 420
trx_mysql_thread_id: 123
      trx_query: NULL           ← no query currently running
trx_rows_locked: 0              ← no row locks either
trx_rows_modified: 0            ← no modified rows either
```

### 4.2 "It doesn't seem to be doing anything, so why is it a blocker?"

At first this was confusing:
- `trx_query = NULL`: no query is currently running
- `trx_rows_locked = 0`: it holds no row locks
- `trx_rows_modified = 0`: it hasn't changed any data

**So why does it hold an MDL?**

Answer: **MDL works independently of row locks.**

```sql
BEGIN;
SELECT * FROM reviews WHERE id = 1;  -- acquire MDL SHARED
-- external API call here (takes 5 minutes)
-- trx_query becomes NULL (the SELECT finished)
-- trx_rows_locked is 0 (SELECT takes no row locks)
-- but MDL SHARED is held until COMMIT/ROLLBACK!
COMMIT;  -- MDL released here
```

Key points:
- `trx_query = NULL` means "no SQL is running right now"
- MDL is held **per transaction** (held even after the statement ends, as long as the transaction is open)
- This state is called **"Idle in Transaction"**

### 4.3 Typical patterns that cause Idle in Transaction

```typescript
// Anti-pattern: external call inside a transaction
async function processOrder(orderId: string) {
  await connection.beginTransaction();

  const order = await connection.query('SELECT * FROM orders WHERE id = ?', [orderId]);

  // External API call (seconds to minutes)
  await paymentGateway.processPayment(order);  // ← MDL is held here!

  await connection.query('UPDATE orders SET status = ? WHERE id = ?', ['paid', orderId]);
  await connection.commit();
}
```

Problems:
- After the `SELECT` finishes, `trx_query = NULL` during `processPayment`
- But the transaction is open, so the MDL is held
- An ALTER TABLE arriving in this state waits

---

## 5. Telling PENDING and GRANTED queries apart

### 5.1 A common mistake: looking only for PENDING

This is how I queried at first:

```sql
-- Wrong query
SELECT * FROM performance_schema.metadata_locks
WHERE LOCK_STATUS = 'PENDING'
  AND OBJECT_NAME = 'reviews';
```

Result:
```
+------------+-------------+-----------+-------------+
| LOCK_TYPE  | LOCK_STATUS | OBJECT_NAME | OWNER_THREAD_ID |
+------------+-------------+-----------+-------------+
| EXCLUSIVE  | PENDING     | reviews   | 999         |
+------------+-------------+-----------+-------------+
```

"I can see the ALTER TABLE is waiting, but I can't see who is blocking it."

### 5.2 The right query: join with GRANTED

**The blocker is in the GRANTED state.** Looking only at PENDING won't tell you who is blocking.

```sql
-- Correct blocker-tracing query
SELECT
    'WAITING' AS role,
    ml.LOCK_TYPE,
    ml.LOCK_STATUS,
    t.PROCESSLIST_ID,
    t.PROCESSLIST_TIME,
    t.PROCESSLIST_STATE,
    LEFT(t.PROCESSLIST_INFO, 50) AS query_snippet
FROM performance_schema.metadata_locks ml
JOIN performance_schema.threads t ON ml.OWNER_THREAD_ID = t.THREAD_ID
WHERE ml.OBJECT_SCHEMA = DATABASE()  -- limit to the current DB
  AND ml.OBJECT_NAME = 'reviews'
  AND ml.LOCK_STATUS = 'PENDING'

UNION ALL

SELECT
    'BLOCKING' AS role,
    ml.LOCK_TYPE,
    ml.LOCK_STATUS,
    t.PROCESSLIST_ID,
    t.PROCESSLIST_TIME,
    t.PROCESSLIST_STATE,
    LEFT(t.PROCESSLIST_INFO, 50) AS query_snippet
FROM performance_schema.metadata_locks ml
JOIN performance_schema.threads t ON ml.OWNER_THREAD_ID = t.THREAD_ID
WHERE ml.OBJECT_SCHEMA = DATABASE()  -- limit to the current DB
  AND ml.OBJECT_NAME = 'reviews'
  AND ml.LOCK_STATUS = 'GRANTED';
```

Result:
```
+----------+-------------+-------------+--------------+------------------+-------------------+---------------+
| role     | LOCK_TYPE   | LOCK_STATUS | PROCESSLIST_ID | PROCESSLIST_TIME | PROCESSLIST_STATE | query_snippet |
+----------+-------------+-------------+--------------+------------------+-------------------+---------------+
| WAITING  | EXCLUSIVE   | PENDING     | 999          | 45               | Waiting for mdl   | ALTER TABLE...|
| BLOCKING | SHARED_READ | GRANTED     | 123          | 420              | Sleep             | NULL          |
| BLOCKING | SHARED_READ | GRANTED     | 124          | 180              | Sleep             | NULL          |
+----------+-------------+-------------+--------------+------------------+-------------------+---------------+
```

Now it's visible: **PID 123 (420 seconds) and PID 124 (180 seconds) are the blockers.**

---

## 6. Criteria for a safe KILL

### 6.1 When a KILL is OK

It's safe only when **all** of these hold **at the same time**:

| Condition | Where to check | Meaning |
|------|----------|------|
| `trx_rows_modified = 0` | innodb_trx | No changed data → no ROLLBACK cost |
| `trx_rows_locked = 0` | innodb_trx | No row locks → no other transaction is waiting on it |
| `PROCESSLIST_STATE = 'Sleep'` | threads | Not running a query right now |
| `trx_query = NULL` | innodb_trx | No SQL running |

### 6.2 Query to find safe KILL targets

```sql
SELECT
    t.PROCESSLIST_ID,
    TIMESTAMPDIFF(SECOND, trx.trx_started, NOW()) AS idle_seconds,
    trx.trx_rows_modified,
    trx.trx_rows_locked,
    t.PROCESSLIST_STATE,
    CONCAT('KILL ', t.PROCESSLIST_ID, ';') AS kill_command
FROM information_schema.innodb_trx trx
JOIN performance_schema.threads t
    ON trx.trx_mysql_thread_id = t.PROCESSLIST_ID
WHERE trx.trx_rows_modified = 0
  AND trx.trx_rows_locked = 0
  AND trx.trx_query IS NULL
  AND t.PROCESSLIST_STATE = 'Sleep'
  AND TIMESTAMPDIFF(SECOND, trx.trx_started, NOW()) > 60  -- idle for 60+ seconds
ORDER BY idle_seconds DESC;
```

Result:
```
+----------------+--------------+-------------------+-----------------+-------------------+--------------+
| PROCESSLIST_ID | idle_seconds | trx_rows_modified | trx_rows_locked | PROCESSLIST_STATE | kill_command |
+----------------+--------------+-------------------+-----------------+-------------------+--------------+
| 123            | 420          | 0                 | 0               | Sleep             | KILL 123;    |
| 124            | 180          | 0                 | 0               | Sleep             | KILL 124;    |
+----------------+--------------+-------------------+-----------------+-------------------+--------------+
```

### 6.3 Running the KILL and checking the result

```sql
-- Terminate the blocker sessions
KILL 123;
KILL 124;
```

**Terminal 1 result** (the ALTER TABLE session):
```
Query OK, 0 rows affected (0.05 sec)  -- finished 50ms after the KILL!
```

INSTANT DDL's real speed: once it has the MDL, it **finishes in milliseconds**.

### 6.4 When not to KILL

```sql
-- Do NOT KILL these transactions!
SELECT
    t.PROCESSLIST_ID,
    trx.trx_rows_modified,
    trx.trx_rows_locked,
    LEFT(trx.trx_query, 100) AS current_query
FROM information_schema.innodb_trx trx
JOIN performance_schema.threads t
    ON trx.trx_mysql_thread_id = t.PROCESSLIST_ID
WHERE trx.trx_rows_modified > 0  -- has changes
   OR trx.trx_rows_locked > 0;   -- holds row locks
```

| Situation | Effect of KILL |
|------|-------------|
| `trx_rows_modified > 0` | ROLLBACK happens, changes are lost |
| `trx_rows_locked > 0` | Affects other waiting transactions |
| `trx_query IS NOT NULL` | The running query is interrupted |

---

## 7. Handling it while traffic keeps coming in

### 7.1 The problem of never getting a "gap"

In production, even after you KILL the blocker, **a new transaction can acquire the MDL right away**:

```mermaid
sequenceDiagram
    participant DDL as ALTER TABLE
    participant A as Blocker A
    participant B as New transaction B
    participant C as New transaction C

    Note over DDL: Waiting for MDL EXCLUSIVE
    A->>A: Holds MDL SHARED
    DDL--xA: Wait

    Note over A: KILL 123
    A->>A: Session ends

    B->>B: BEGIN + SELECT (acquire MDL SHARED)
    DDL--xB: Waits again!

    C->>C: BEGIN + SELECT (acquire MDL SHARED)
    DDL--xC: Still waiting...

    Note over DDL: Never a "gap"
```

### 7.2 Strategies to get a short window

**Option 1: low lock_wait_timeout + repeated attempts**

```bash
#!/bin/bash
MAX_ATTEMPTS=10
TIMEOUT=3

for i in $(seq 1 $MAX_ATTEMPTS); do
    echo "Attempt $i..."
    mysql -e "SET SESSION lock_wait_timeout = $TIMEOUT; ALTER TABLE reviews ADD COLUMN test_col VARCHAR(50) NULL, ALGORITHM=INSTANT;" 2>&1

    if [ $? -eq 0 ]; then
        echo "Success on attempt $i"
        exit 0
    fi

    sleep 1
done

echo "Failed after $MAX_ATTEMPTS attempts"
```

**Option 2: pt-online-schema-change (trigger-based)**

```bash
pt-online-schema-change \
    --alter "ADD COLUMN test_col VARCHAR(50) NULL" \
    --execute \
    --max-load "Threads_running=25" \
    h=aurora-writer.cluster-xxx.rds.amazonaws.com,D=mydb,t=reviews
```

**Option 3: Aurora Blue/Green deployment (safest)**

The DDL runs in the Green environment, so Blue (production) is barely affected. However, the switchover can drop connections briefly, and according to the [AWS documentation](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/blue-green-deployments-switching.html) the downtime is "typically under a minute", though it can vary by workload.

### 7.3 How to choose

| Situation | Recommended option |
|------|----------|
| Low traffic, INSTANT supported | Option 1 (repeated attempts) |
| High traffic, INSTANT supported | Option 1 + early-morning hours |
| INSTANT not supported (e.g. adding an index) | Option 2 (pt-osc) or Option 3 (Blue/Green) |
| Zero downtime required, budget available | Option 3 (Blue/Green) |

---

## 8. Checklist to prevent recurrence

### 8.1 Application level

- [ ] **Keep transaction scope minimal**: move external API calls outside the transaction
- [ ] **Explicit timeouts**: set a timeout on every transaction
- [ ] **Guarantee commit/rollback**: use a finally block or a using pattern

```typescript
// Before (anti-pattern)
async function process() {
    await db.beginTransaction();
    const data = await db.query('SELECT ...');
    await externalApi.call(data);  // ← external call inside the transaction
    await db.commit();
}

// After (recommended)
async function process() {
    const data = await db.query('SELECT ...');  // autocommit
    const result = await externalApi.call(data);  // outside the transaction

    await db.beginTransaction();
    try {
        await db.query('UPDATE ...', [result]);
        await db.commit();
    } catch (e) {
        await db.rollback();
        throw e;
    }
}
```

### 8.2 Connection pool level

- [ ] **Reset the transaction when a session is returned**

Connection pool libraries handle an open transaction differently when a connection is returned. **Some do not guarantee an automatic ROLLBACK**, so you must check the documentation of the driver/ORM you use.

```typescript
// mysql2 pool: how open transactions are handled on release may differ by version/config
// Check the docs or source for your version before relying on it

// TypeORM: with a QueryRunner, commit/rollback is required before calling release()
const queryRunner = dataSource.createQueryRunner();
await queryRunner.startTransaction();
try {
    await queryRunner.query('UPDATE ...');
    await queryRunner.commitTransaction();  // explicit commit
} catch (e) {
    await queryRunner.rollbackTransaction();  // explicit rollback
} finally {
    await queryRunner.release();  // return to the pool
}

// Note: with the transaction() helper, this is handled automatically
await dataSource.transaction(async (manager) => {
    await manager.query('UPDATE ...');
    // commits automatically on success, rolls back automatically on exception
});
```

**What to check**: look up how your ORM/driver behaves when a connection is returned, and if needed, run an explicit `ROLLBACK` in an `afterRelease` hook.

### 8.3 Monitoring level

- [ ] **Alert on long transactions (60 seconds or more)**

```sql
-- Monitoring query: transactions running for 60+ seconds
SELECT
    trx_mysql_thread_id,
    TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS duration_sec,
    trx_query
FROM information_schema.innodb_trx
WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 60;
```

- [ ] **Alert on MDL waits**

```sql
-- Monitoring query: MDL in PENDING state
SELECT COUNT(*) AS pending_mdl_count
FROM performance_schema.metadata_locks
WHERE LOCK_STATUS = 'PENDING';
```

### 8.4 Checklist before running DDL

- [ ] Avoid peak hours
- [ ] Set `lock_wait_timeout` at the session level (recommended: 5-30 seconds)
- [ ] Check for long-running transactions
- [ ] Check whether INSTANT is supported
- [ ] Prepare a rollback plan
- [ ] Tell the team in advance

---

## Summary

| Symptom | Cause | Fix |
|------|------|------|
| INSTANT DDL timeout | Failed to acquire the MDL | KILL the blocker or find a traffic window |
| Blocker with `trx_query = NULL` | Idle in Transaction | KILL after checking the safety conditions |
| Can't find the blocker | Diagnosing from a single session | Use the two-session method |
| Still fails after KILL | New transactions keep arriving | Repeated attempts or an online DDL tool |

**Key insight**: INSTANT DDL is not slow. The DDL **never even starts; it is stuck acquiring the MDL**.

---

## References

**Official MySQL documentation**
- [Metadata Locking](https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html) - how MDL works
- [Online DDL Operations](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html) - what INSTANT/INPLACE/COPY support
- [INFORMATION_SCHEMA INNODB_TRX Table](https://dev.mysql.com/doc/refman/8.0/en/information-schema-innodb-trx-table.html) - looking up transaction state
- [Performance Schema metadata_locks Table](https://dev.mysql.com/doc/refman/8.0/en/performance-schema-metadata-locks-table.html) - monitoring MDL
- [Server System Variables - lock_wait_timeout](https://dev.mysql.com/doc/refman/8.0/en/server-system-variables.html#sysvar_lock_wait_timeout) - setting the MDL timeout

**Online DDL tools**
- [Percona pt-online-schema-change](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html) - trigger-based online DDL
- [GitHub gh-ost](https://github.com/github/gh-ost) - binlog-based online DDL

**AWS Aurora**
- [Aurora Blue/Green Deployments](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/blue-green-deployments.html) - schema changes without downtime

**Related posts**
- [Why one ALTER TABLE line brought down a production service: everything about MySQL metadata locks](/en/posts/aurora-mysql-metadata-lock-deep-dive) - a deep dive into MDL theory
