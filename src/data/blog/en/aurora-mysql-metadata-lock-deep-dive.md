---
author: Myeonsoo Kim
pubDatetime: 2026-01-21T10:00:00Z
title: "Why one ALTER TABLE in production took the service down - everything about MySQL metadata locks"
featured: true
draft: false
translationKey: aurora-mysql-metadata-lock-deep-dive
tags:
  - mysql
  - aurora
  - database
  - incident-analysis
  - performance
description: "What I learned while tracing an incident where DB Load jumped 180x: what MySQL metadata is, the Data Dictionary architecture, MDL internals and the lock acquisition algorithm, the convoy effect, INSTANT DDL, and how big tech companies run DDL without downtime"
---

## Table of Contents

## Executive Summary

> **Environment**: This post is based on **Aurora MySQL 3.x (MySQL 8.0 compatible)**. MDL behaves the same on Aurora MySQL 2.x (MySQL 5.7 compatible), but details such as which operations Online DDL supports with `ALGORITHM=INSTANT` may differ.

One quiet afternoon, the backend API server's response times suddenly shot up. In Performance Insights, Aurora MySQL's DB Load had **jumped to 18.65** from its usual 0.1. That is 180 times normal.

The cause was a single line of SQL:

```sql
ALTER TABLE reviews ADD platform_order_id VARCHAR(50) NULL;
```

"It's just adding a column. Why?" At first it made no sense. The ALTER TABLE itself takes one or two seconds. But the real problem was not the DDL statement. It was a MySQL internal mechanism you normally never notice: the **metadata lock**.

This post records what I learned while analyzing that incident:

- What **metadata** is exactly, and how MySQL manages it
- The **MySQL 8.0 Data Dictionary** architecture and SDI (Serialized Dictionary Information)
- **MDL internals** and the lock acquisition algorithm (fairness policy, FIFO queue)
- Why even simple SELECT queries were all blocked (the **convoy effect**)
- How to change a schema in milliseconds with **INSTANT DDL**
- How big tech companies such as GitHub, Facebook and Shopify solve this problem
- A checklist so I don't repeat the same mistake

## 1. Reconstructing the incident

### 1.1 Discovery

Slack alerts started pouring in. API timeouts, user complaints, a spike in support tickets.

The moment I opened Top SQL in Performance Insights, I found the cause. An ALTER TABLE run from a DB admin tool was keeping dozens of sessions waiting.

<!-- TODO: replace with real screenshots
- Performance Insights DB Load graph (at the spike)
- Performance Insights Top SQL list (the screen where the ALTER TABLE shows up)
-->

### 1.2 Confusion

At first it didn't add up:

- Isn't ALTER TABLE a one-to-two-second operation?
- Isn't adding a column handled by Online DDL?
- Why would SELECT be blocked too?

Digging further into the logs, I found a lead. A message queue worker had a long-running transaction, and that transaction was **holding a metadata lock** on the `reviews` table.

The ALTER TABLE waited for that lock to be released, and every query that arrived after it lined up behind the ALTER TABLE.

## 2. What is metadata?

Before understanding MDL, you need to know exactly what **metadata** is.

### 2.1 Data versus metadata

**Metadata = "data about data"**

```mermaid
graph TB
    subgraph "Metadata - table structure"
        M1["Table name: reviews"]
        M2["Column definition: review_id VARCHAR 36"]
        M3["Index: PRIMARY KEY review_id"]
        M4["Engine: InnoDB"]
        M5["Character set: utf8mb4"]
    end

    subgraph "Actual Data - stored values"
        D1["abc-123 | Tasty | 5"]
        D2["def-456 | Fast delivery | 4"]
        D3["ghi-789 | Generous portions | 5"]
    end

    M1 --> D1
    M2 --> D1
```

Put simply:
- **Metadata**: "What does this table look like?" (the blueprint)
- **Data**: "The values actually stored" (the contents)

### 2.2 What metadata includes

Taking the `reviews` table as an example:

**Table-level metadata:**

```sql
SELECT * FROM information_schema.TABLES
WHERE TABLE_NAME = 'reviews'\G
```

```
TABLE_SCHEMA: cmong                    -- database name
TABLE_NAME: reviews                    -- table name
ENGINE: InnoDB                         -- storage engine
ROW_FORMAT: Dynamic                    -- row storage format
TABLE_ROWS: 1523847                    -- estimated row count
DATA_LENGTH: 628015104                 -- data size (bytes)
INDEX_LENGTH: 89456640                 -- index size (bytes)
CREATE_TIME: 2024-01-15 10:30:00       -- table creation time
TABLE_COLLATION: utf8mb4_unicode_ci    -- default collation
```

**Column-level metadata:**

```sql
SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_KEY
FROM information_schema.COLUMNS
WHERE TABLE_NAME = 'reviews';
```

| COLUMN_NAME | DATA_TYPE | IS_NULLABLE | COLUMN_KEY |
|-------------|-----------|-------------|------------|
| review_id | varchar | NO | PRI |
| content | varchar | NO | |
| rating | varchar | YES | |
| shop_id | varchar | NO | MUL |
| ... | ... | ... | ... |

**Index metadata:**

```sql
SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE
FROM information_schema.STATISTICS
WHERE TABLE_NAME = 'reviews';
```

| INDEX_NAME | COLUMN_NAME | NON_UNIQUE | INDEX_TYPE |
|------------|-------------|------------|------------|
| PRIMARY | review_id | 0 | BTREE |
| idx_shop_id | shop_id | 1 | BTREE |
| idx_user_id | user_id | 1 | BTREE |

### 2.3 What metadata is for

Without metadata, MySQL can do nothing:

1. **Query parsing**: `SELECT content FROM reviews` → it doesn't know what type `content` is
2. **Execution planning**: it can't decide which index to use
3. **Reading data**: it doesn't know how to interpret the data on disk
4. **Constraint checks**: it can't check constraints such as FK and UNIQUE

## 3. The MySQL 8.0 Data Dictionary architecture

### 3.1 How metadata storage changed across versions

**MySQL 5.7 and earlier - file based (the double-bookkeeping problem)**

```
/var/lib/mysql/cmong/
├── reviews.frm    ← table structure (metadata)
├── reviews.ibd    ← actual data + indexes
└── ...
```

Problems:
- **Double bookkeeping** between the `.frm` file and InnoDB's internal dictionary
- They can disagree after a crash
- Hard to make DDL atomic

**MySQL 8.0+ - integrated Data Dictionary**

```
/var/lib/mysql/
├── cmong/
│   └── reviews.ibd    ← data + indexes + SDI (metadata)
├── mysql.ibd          ← Data Dictionary (the source of all metadata)
└── ...
```

Key changes:
- `.frm` files removed
- All metadata stored together in `mysql.ibd`
- DDL atomicity guaranteed by InnoDB transactions

### 3.2 Data Dictionary internals

```mermaid
graph TB
    subgraph "Storage Layer"
        MYSQL["mysql.ibd<br/>Data Dictionary"]
    end

    subgraph "Hidden System Tables"
        T1["mysql.tables"]
        T2["mysql.columns"]
        T3["mysql.indexes"]
        T4["mysql.foreign_keys"]
        T5["mysql.tablespaces"]
    end

    subgraph "Cache Layer"
        CACHE["Dictionary Object Cache<br/>+ Table Definition Cache"]
    end

    subgraph "Interface Layer"
        IS["information_schema<br/>virtual views"]
    end

    MYSQL --> T1
    MYSQL --> T2
    MYSQL --> T3
    MYSQL --> T4
    MYSQL --> T5
    T1 --> CACHE
    T2 --> CACHE
    CACHE --> IS
```

**Hidden system tables** (not directly accessible):

| Table | Contents |
|--------|----------|
| `mysql.tables` | Table definitions |
| `mysql.columns` | Column definitions |
| `mysql.indexes` | Index definitions |
| `mysql.foreign_keys` | Foreign key definitions |
| `mysql.tablespaces` | Tablespaces |
| `mysql.schemata` | Schemas (databases) |

### 3.3 SDI (Serialized Dictionary Information)

In MySQL 8.0, every `.ibd` file contains **SDI**: a JSON-serialized copy of the table's metadata.

```bash
# Extract SDI from an .ibd file
ibd2sdi /var/lib/mysql/cmong/reviews.ibd
```

```json
{
  "dd_object_type": "Table",
  "dd_object": {
    "name": "reviews",
    "columns": [
      {
        "name": "review_id",
        "type": 16,
        "char_length": 36,
        "is_nullable": false,
        "comment": "Unique review ID"
      },
      {
        "name": "content",
        "type": 16,
        "char_length": 1200,
        "comment": "Review content"
      }
    ],
    "indexes": [
      {
        "name": "PRIMARY",
        "type": 1,
        "is_visible": true
      }
    ],
    "engine": "InnoDB",
    "collation_id": 255
  }
}
```

**What SDI is for**:
- Restoring metadata when a table is recovered or moved
- Supporting backup recovery when `mysql.ibd` is damaged
- Self-documenting the table structure

### 3.4 Caching metadata in memory

Reading metadata from disk every time would be slow. MySQL uses two caches:

```mermaid
graph TB
    subgraph "Memory Cache"
        TDC["Table Definition Cache<br/>table_definition_cache=4000<br/>cache of table structure definitions"]
        TOC["Table Open Cache<br/>table_open_cache=8000<br/>open table handlers"]
        DOC["Dictionary Object Cache<br/>MySQL 8.0+<br/>Data Dictionary cache"]
    end

    subgraph "Disk Storage"
        MYSQL["mysql.ibd"]
        IBD["reviews.ibd"]
    end

    MYSQL --> DOC
    DOC --> TDC
    TDC --> TOC
```

**Checking the cache settings:**

```sql
SHOW VARIABLES LIKE 'table%cache%';
```

| Variable | Default | Description |
|----------|-------|------|
| table_definition_cache | 2000 | Number of cached table definitions |
| table_open_cache | 4000 | Number of cached open tables |
| table_open_cache_instances | 16 | Number of cache partitions (concurrency) |

## 4. What is a metadata lock?

### 4.1 The hierarchy of MySQL locks

The row lock most of us know is actually just the lowest layer. MySQL uses several layers of locks to protect data integrity.

<img src="/src/assets/images/metadata-lock/lock-hierarchy-light.svg" alt="MySQL Lock Hierarchy" class="theme-img-light" />
<img src="/src/assets/images/metadata-lock/lock-hierarchy-dark.svg" alt="MySQL Lock Hierarchy" class="theme-img-dark" />

### 4.2 Why metadata locks are needed

Metadata locks (MDL) were introduced in **MySQL 5.5.3**, and the reason is clear.

What would happen without MDL?

```sql
-- Session A
BEGIN;
SELECT * FROM users WHERE id = 1;
-- transaction still in progress...

-- Session B (at the same time)
DROP TABLE users;  -- drops the table!

-- Session A (continues)
UPDATE users SET name = 'John' WHERE id = 1;
-- the table is gone!
```

While one session is running queries, another session could change or drop the table structure. That seriously damages **data integrity** and **replication consistency**.

**What MDL guarantees:**
- The table structure does not change inside a transaction
- Conflicts between DDL and DML are prevented
- The binary log (binlog) stays consistent

### 4.3 Lock types and compatibility

MDL has several types. The table below is simplified to the key ones:

| Lock Type | When acquired | Description |
|-----------|----------|------|
| **MDL_SHARED (S)** | When a SELECT starts | Reads the table structure; the weakest lock |
| **MDL_SHARED_WRITE (SW)** | INSERT/UPDATE/DELETE | Acquired when changing data |
| **MDL_SHARED_UPGRADABLE (SU)** | Early phase of ALTER TABLE | A lock that can be upgraded to X. Compatible with SW, so DML is allowed during Online DDL |
| **MDL_EXCLUSIVE (X)** | At the final DDL commit* | Exclusive, **blocks all access** (the moment the table is swapped) |

\* For Online DDL (`ALGORITHM=INPLACE/INSTANT`). `ALGORITHM=COPY` and some DDL take the X lock from the start.

> **Note**: The real MDL types are more fine-grained: `MDL_SHARED_HIGH_PRIO`, `MDL_SHARED_READ`, `MDL_SHARED_NO_WRITE` and so on. See the [MySQL documentation](https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html) for the full list.

**The key is the compatibility matrix (simplified):**

| Held \ Requested | S | SW | SU | X |
|-------------|---|----|----|---|
| **S** | O | O | O | **X** |
| **SW** | O | O | O | **X** |
| **SU** | O | O | X | **X** |
| **X** | **X** | **X** | **X** | **X** |

`MDL_EXCLUSIVE (X)` is **compatible with no other lock**. When ALTER TABLE requests an X lock, **every operation** on that table has to wait.

### 4.4 Row lock vs metadata lock

| | Row Lock | Metadata Lock |
|------|----------|---------------|
| **What it locks** | Individual rows | Table structure (schema) |
| **When acquired** | When an InnoDB query runs | On every table access |
| **When released** | When the transaction ends | **See below** |
| **How to inspect** | SHOW ENGINE INNODB STATUS | performance_schema.metadata_locks |
| **Typical conflict** | Updating the same row | **DDL vs DML** |

**When MDL is released (important!):**
- `autocommit=1` (default): released immediately **at the end of the statement**
- Explicit transaction (`BEGIN`/`START TRANSACTION`): released **at COMMIT/ROLLBACK**

The second case caused our incident. If an ORM or connection pool opens an explicit transaction and then does something slow, such as calling an external API, the MDL is held the whole time.

The important point is that MDL **works independently** of row locks. Even a plain SELECT that takes no row locks at all acquires MDL_SHARED.

## 5. MDL internals and the lock acquisition algorithm

### 5.1 The MDL subsystem architecture

How is MDL managed inside MySQL?

```mermaid
graph TB
    subgraph "Session Layer"
        S1["Session 1<br/>MDL_context"]
        S2["Session 2<br/>MDL_context"]
        S3["Session 3<br/>MDL_context"]
    end

    subgraph "MDL Subsystem"
        MAP["MDL_map - Hash Table<br/>key: db.table_name"]
        MAP --> LOCK["MDL_lock object<br/>reviews table"]
    end

    subgraph "Inside MDL_lock"
        GRANTED["granted_tickets<br/>locks granted"]
        WAITING["waiting_tickets<br/>queue of waiting locks"]
    end

    S1 --> MAP
    S2 --> MAP
    S3 --> MAP
    LOCK --> GRANTED
    LOCK --> WAITING
```

**Key fields of the MDL_lock object:**

| Field | Description |
|------|------|
| `granted_tickets` | Tickets (sessions) currently holding the lock |
| `waiting_tickets` | Queue of tickets waiting for the lock (FIFO) |
| `granted_types_bitmap` | Bitmap of held lock types (for fast compatibility checks) |
| `waiting_types_bitmap` | Bitmap of waiting lock types |

### 5.2 The lock acquisition algorithm

When a new lock request comes in, MySQL goes through these steps:

```mermaid
graph TD
    REQ["Lock request arrives"]
    REQ --> CHECK_WAIT{"EXCLUSIVE in<br/>waiting_tickets?"}

    CHECK_WAIT -->|"YES"| QUEUE1["Always enter the queue<br/>fairness"]
    CHECK_WAIT -->|"NO"| CHECK_COMPAT{"Compatible with<br/>granted_tickets?"}

    CHECK_COMPAT -->|"YES"| GRANT["Acquire immediately<br/>GRANTED"]
    CHECK_COMPAT -->|"NO"| QUEUE2["Enter the queue<br/>PENDING"]

    QUEUE1 --> WAIT["Wait<br/>lock_wait_timeout"]
    QUEUE2 --> WAIT

    WAIT --> TIMEOUT{"Timed out?"}
    TIMEOUT -->|"YES"| FAIL["ERROR 1205<br/>Lock wait timeout"]
    TIMEOUT -->|"NO"| RETRY["Retry"]
    RETRY --> CHECK_COMPAT
```

**Key point - the fairness policy:**

```
if (an EXCLUSIVE lock is waiting) {
    // new SHARED locks also always go into the queue
    // → prevents starvation of the EXCLUSIVE lock
}
```

This is exactly what causes the **convoy effect**. While an EXCLUSIVE lock is waiting, every request behind it, even a compatible SHARED one, has to line up.

### 5.3 The performance_schema.metadata_locks table in detail

This is the key table for monitoring MDL state. You need to understand exactly what each column means to analyze an incident.

**Example query result during a real incident:**

```sql
SELECT * FROM performance_schema.metadata_locks
WHERE OBJECT_NAME = 'reviews';
```

| LOCK_TYPE | LOCK_DURATION | LOCK_STATUS | OWNER_THREAD_ID |
|-----------|---------------|-------------|-----------------|
| SHARED_READ | TRANSACTION | **GRANTED** | 12345 |
| SHARED_WRITE | TRANSACTION | **GRANTED** | 12346 |
| **EXCLUSIVE** | STATEMENT | **PENDING** | 99999 |
| SHARED_READ | TRANSACTION | **PENDING** | 12347 |
| SHARED_READ | TRANSACTION | **PENDING** | 12348 |

**What each column means:**

| Column | Value | Meaning |
|------|-----|------|
| **LOCK_TYPE** | SHARED_READ | Lock acquired by a SELECT query |
| | SHARED_WRITE | Lock acquired by INSERT/UPDATE/DELETE |
| | EXCLUSIVE | Lock requested by ALTER/DROP/RENAME |
| **LOCK_DURATION** | STATEMENT | Released when the SQL statement finishes |
| | TRANSACTION | Released at COMMIT/ROLLBACK |
| | EXPLICIT | Released by UNLOCK TABLES or when the session ends |
| **LOCK_STATUS** | GRANTED | Lock acquired, work in progress |
| | PENDING | Waiting for the lock, blocked |
| **OWNER_THREAD_ID** | Number | MySQL internal thread ID |

**Reading the example above:**

1. Threads 12345 and 12346 **hold** `SHARED_READ` and `SHARED_WRITE` (GRANTED)
2. Thread 99999 (ALTER TABLE) is **waiting** for `EXCLUSIVE` (PENDING)
3. Threads 12347 and 12348 (new SELECTs) are **waiting** behind the EXCLUSIVE

### 5.4 A query to find the blocker

This is the key query for finding "who is blocking" during an incident:

```sql
SELECT
    -- waiting session
    waiting.LOCK_TYPE AS waiting_lock,
    waiting_thd.PROCESSLIST_ID AS waiting_pid,
    waiting_thd.PROCESSLIST_TIME AS waiting_seconds,
    LEFT(waiting_thd.PROCESSLIST_INFO, 50) AS waiting_query,

    -- blocking session
    blocking.LOCK_TYPE AS blocking_lock,
    blocking_thd.PROCESSLIST_ID AS blocking_pid,
    blocking_thd.PROCESSLIST_TIME AS blocking_seconds,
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
WHERE waiting.OBJECT_TYPE = 'TABLE';
```

**Example result:**

| waiting_lock | waiting_pid | waiting_seconds | blocking_lock | blocking_pid | blocking_seconds | blocking_state |
|--------------|-------------|-----------------|---------------|--------------|------------------|----------------|
| EXCLUSIVE | 999 | 45 | SHARED_READ | 123 | 420 | **Sleep** |

Reading it: PID 123 has held SHARED_READ for 7 minutes (420 seconds) and is in the **Sleep state** (its transaction never ended). The ALTER TABLE (PID 999) has been waiting for 45 seconds.

## 6. How the problem happens

### 6.1 The incident as a timeline

Let's walk through what actually happened, as a timeline.

<img src="/src/assets/images/metadata-lock/timeline-light.svg" alt="Incident timeline" class="theme-img-light" />
<img src="/src/assets/images/metadata-lock/timeline-dark.svg" alt="Incident timeline" class="theme-img-dark" />

**The core problem**: the ALTER TABLE itself would have finished in one or two seconds. But because **an earlier transaction held the MDL for 7 minutes**, every query that came after it was stuck waiting the whole time.

### 6.2 The convoy effect

The convoy effect originally comes from operating system scheduling. It describes fast processes lining up behind a slow one.

The same thing happens with MDL:

<img src="/src/assets/images/metadata-lock/convoy-effect-light.svg" alt="Convoy Effect" class="theme-img-light" />
<img src="/src/assets/images/metadata-lock/convoy-effect-dark.svg" alt="Convoy Effect" class="theme-img-dark" />

**Why is it designed this way?**

If SHARED lock requests could keep overtaking an EXCLUSIVE request, an ALTER TABLE on a busy table would never run. The DDL would be postponed forever: **starvation**.

So MySQL chose FIFO for **fairness**. The side effect is the convoy effect.

### 6.3 Why does SELECT get blocked too?

This is the part that confuses many developers: "SELECT only reads. Why is it blocked?"

```sql
-- this query is blocked too!
SELECT COUNT(*) FROM reviews;
```

To sum up the reasons:

1. **Every table access must acquire an MDL**
   - SELECT → MDL_SHARED
   - INSERT/UPDATE/DELETE → MDL_SHARED_WRITE
   - ALTER TABLE → MDL_EXCLUSIVE

2. **MDL works as a FIFO queue**
   - If an EXCLUSIVE request is in the queue, every request behind it waits

3. **EXCLUSIVE waits until every currently held MDL is released**
   - Meanwhile, new requests keep piling up in the queue

## 7. Aurora MySQL architecture and locks

### 7.1 Aurora cluster structure

Amazon Aurora MySQL has a different architecture from stock MySQL. But **MDL behaves the same way**.

<img src="/src/assets/images/metadata-lock/aurora-architecture-light.svg" alt="Aurora MySQL Cluster Architecture" class="theme-img-light" />
<img src="/src/assets/images/metadata-lock/aurora-architecture-dark.svg" alt="Aurora MySQL Cluster Architecture" class="theme-img-dark" />

### 7.2 Writer/Reader and MDL

**Key point**: MDL is **local to the instance**!

| | Writer Instance | Reader Instance |
|------|-----------------|-----------------|
| Running DDL | Yes | No |
| MDL waits | Happen | No direct impact |
| Read queries | Affected by MDL waits | Mostly normal |

**What this means:**

Even when an ALTER TABLE causes MDL waits on the Writer, **SELECTs on the Reader mostly keep working**.

**But watch out for:**
- **Application routing**: if the app sends read queries to the Writer, they get stuck in the MDL wait too. Check that reads really go to the Reader endpoint
- **The moment the DDL applies**: when the DDL completes and the metadata propagates to the Reader, there can be a very brief impact (usually tens of ms)
- **Replication lag**: a short delay before the Reader reflects the new schema after the DDL applies

If read traffic had been spread to the Reader, the impact of the incident could have been **minimized**. Not zero impact, but the whole service would not have gone down.

### 7.3 Diagnosing with Performance Insights

Useful queries for diagnosing the problem:

```sql
-- check current MDL waits
SELECT
    OBJECT_SCHEMA,
    OBJECT_NAME,
    LOCK_TYPE,
    LOCK_STATUS,
    OWNER_THREAD_ID
FROM performance_schema.metadata_locks
WHERE OBJECT_NAME = 'reviews';

-- check long-running transactions (the key one!)
SELECT
    trx_id,
    trx_state,
    trx_started,
    TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS duration_sec,
    trx_mysql_thread_id,
    trx_query
FROM information_schema.innodb_trx
ORDER BY trx_started;
```

## 8. How big tech companies solved it

How did companies running large-scale services solve this problem?

### 8.1 GitHub - gh-ost

GitHub handles **millions of schema changes** every day. To get past the limits of the trigger-based approach of pt-online-schema-change, they built **gh-ost (GitHub Online Schema Transmogrifier)**.

**How it works:**

```mermaid
graph LR
    subgraph "Classic approach - triggers"
        O1["Original table"] -->|"trigger"| G1["Ghost table"]
    end

    subgraph "gh-ost - Binlog"
        O2["Original table"] -->|"binlog"| GHOST["gh-ost"]
        GHOST -->|"apply changes"| G2["Ghost table"]
    end
```

gh-ost parses the binlog directly instead of using triggers. It puts no load on the original table and can throttle in real time.

```bash
gh-ost \
  --host=aurora-writer.cluster-xxx.rds.amazonaws.com \
  --database=mydb \
  --table=reviews \
  --alter="ADD COLUMN platform_order_id VARCHAR(50) NULL" \
  --allow-on-master \
  --chunk-size=1000 \
  --max-load="Threads_running=25" \
  --execute
```

### 8.2 Facebook - OSC

Facebook runs one of the largest MySQL fleets in the world. Their OSC (Online Schema Change):

- Is based on a shadow table + triggers
- Is stable even on very large tables
- Supports progress monitoring and automatic rollback

### 8.3 Percona - pt-online-schema-change

The most widely used Online DDL tool:

```sql
-- how pt-osc works (concept)
-- 1. create a new table
CREATE TABLE reviews_new LIKE reviews;
ALTER TABLE reviews_new ADD COLUMN platform_order_id VARCHAR(50);

-- 2. sync changes with triggers
-- 3. copy data in chunks
-- 4. swap table names (a very short moment)
RENAME TABLE reviews TO reviews_old, reviews_new TO reviews;
```

### 8.4 Shopify's strategy

Shopify runs a **1.5 PB database** and makes schema changes without downtime even during peak seasons such as Black Friday.

**Key strategies:**
- Automatically block DDL during peak hours (allowed only 2-6 a.m.)
- All DDL runs only through the CI/CD pipeline
- Set `lock_wait_timeout` to 5 seconds to fail fast → retry
- Schema changes require code review too

### 8.5 Tool comparison

| Tool | Approach | Pros | Cons | Aurora compatible |
|------|------|------|------|-------------|
| **gh-ost** | Binlog parsing | No triggers, low load | Complex setup | Limited |
| **pt-osc** | Trigger based | Proven, stable | Trigger overhead | O |
| **MySQL Native** | ALGORITHM=INPLACE | Built in, simple | Only some changes supported | O |
| **Blue/Green** | Cluster replication | Fully zero-downtime | Higher cost | Best |

## 9. Fixes and best practices

### 9.1 Immediate actions

When the problem is happening:

```sql
-- 1. find the problem ALTER session
SELECT * FROM information_schema.processlist
WHERE info LIKE 'ALTER%';

-- 2. find long-running transactions (the key one!)
SELECT
    trx_mysql_thread_id,
    TIMESTAMPDIFF(SECOND, trx_started, NOW()) AS duration_sec,
    trx_query
FROM information_schema.innodb_trx
ORDER BY trx_started;

-- 3. kill the problem session if needed
-- caution: this can affect business operations
KILL <thread_id>;
```

### 9.2 Aurora Blue/Green deployments

An Aurora Blue/Green deployment is the **safest** way to change a schema.

```mermaid
graph LR
    subgraph "1. Create the Green environment"
        B1["Blue environment<br/>in production"] -->|"replicate"| G1["Green environment<br/>standby"]
    end

    subgraph "2. DDL on Green"
        G2["Run the DDL"]
    end

    subgraph "3. Switchover"
        G3["Green environment<br/>100% traffic"]
    end

    G1 --> G2 --> G3
```

- **No impact at all** on production while the DDL runs
- Switchover takes **under a minute** (only the endpoint changes)
- **Immediate rollback** if something goes wrong

### 9.3 Tuning lock_wait_timeout

Surprisingly, the default `lock_wait_timeout` is **31536000 seconds (one year)**.

```sql
-- recommended setting
SET GLOBAL lock_wait_timeout = 30;  -- 30 seconds

-- per-session setting before running DDL
SET SESSION lock_wait_timeout = 5;  -- 5 seconds
ALTER TABLE reviews ADD COLUMN ...;
```

With a value of 5-30 seconds, a DDL that can't get its lock quickly fails fast and can be retried.

> **`lock_wait_timeout` vs `innodb_lock_wait_timeout`:**
> - `lock_wait_timeout`: how long to wait for an **MDL (metadata lock)**. The time a DDL waits for access to the table
> - `innodb_lock_wait_timeout`: how long to wait for a **row lock**. The time a DML waits for a row lock (default 50 seconds)
>
> The one relevant to this incident is `lock_wait_timeout`.

### 9.4 Separating reads to a Read Replica

An architecture that minimizes the impact of MDL problems:

```mermaid
graph TB
    APP["Application"]

    APP -->|"Write"| W["Writer Instance<br/>affected by DDL"]
    APP -->|"Read"| R["Reader Instance<br/>no direct impact"]
```

Spreading read traffic to the Reader minimizes the impact of MDL problems on the Writer.

### 9.5 Using INSTANT DDL (MySQL 8.0+)

`ALGORITHM=INSTANT`, introduced in MySQL 8.0, is a game changer. It changes only the metadata, **without touching the table data at all**.

**How INSTANT DDL works:**

```mermaid
graph LR
    subgraph "Classic approach - INPLACE"
        I1["1. Acquire MDL"] --> I2["2. Scan the table"]
        I2 --> I3["3. Copy/change data"]
        I3 --> I4["4. Release MDL"]
    end

    subgraph "INSTANT"
        N1["1. Acquire MDL"] --> N2["2. Change only the Data Dictionary"]
        N2 --> N3["3. Release MDL"]
    end
```

**Execution steps in detail:**

1. **Acquire MDL EXCLUSIVE** (briefly)
2. **Update the Data Dictionary** (add the new column to the columns table in `mysql.ibd`)
3. **Bump the table metadata version**
4. **Invalidate the Table Definition Cache**
5. **Update the SDI in the .ibd file**
6. **Release the MDL**

The key is that **the actual data pages are not touched**. The new column's default value is recorded only in the Data Dictionary, and when an existing row is read, the default is applied from the dictionary.

**Running INSTANT DDL:**

```sql
-- set the session timeout
SET SESSION lock_wait_timeout = 5;

-- run INSTANT DDL (finishes in milliseconds regardless of table size)
ALTER TABLE reviews
ADD COLUMN platform_order_id VARCHAR(50) NULL,
ALGORITHM=INSTANT;
```

**What INSTANT DDL supports (MySQL 8.0):**

| Operation | INSTANT supported | Notes |
|------|-------------|------|
| Add a column at the **end** of the table | O | The most common case |
| Add a column in the **middle** of the table | O (8.0.29+) | With an `AFTER` clause |
| Add a NOT NULL + DEFAULT column | X | Needs INPLACE |
| Drop a column | O (8.0.29+) | |
| Rename a column | O | |
| Add an index | X | Needs INPLACE |
| Rename a table | O | |

**Checking the version and whether INSTANT is possible:**

```sql
-- check the version
SELECT VERSION();  -- 8.0.39 → INSTANT supported

-- check whether INSTANT is possible (dry-run)
ALTER TABLE reviews
ADD COLUMN test_col VARCHAR(50) NULL,
ALGORITHM=INSTANT,
LOCK=NONE;
-- if it succeeds, INSTANT works; if it errors, INPLACE is needed
```

**Why is INSTANT fast?**

```
INPLACE (classic):
┌────────────────────────────────────────┐
│ Table size: 10GB                       │
│ Expected time: minutes to tens of min  │
│ MDL held: for the whole operation      │
└────────────────────────────────────────┘

INSTANT:
┌────────────────────────────────────────┐
│ Table size: 10GB                       │
│ Expected time: milliseconds            │
│ MDL held: milliseconds                 │
│                                        │
│ → independent of table size!           │
└────────────────────────────────────────┘
```

> **Practical guide**: if you hit an MDL timeout while running INSTANT DDL, see ["Why does an INSTANT DDL time out?"](/en/posts/mysql-instant-ddl-mdl-troubleshooting/) for a two-session diagnosis method and criteria for deciding when a KILL is safe.

## 10. Conclusion

### What I learned

1. **Every table access needs an MDL**
   - Even SELECT acquires MDL_SHARED
   - Released at the end of the statement with `autocommit=1`, or at COMMIT/ROLLBACK in an explicit transaction

2. **ALTER TABLE's MDL_EXCLUSIVE blocks everything**
   - The FIFO queue causes the convoy effect

3. **The long-running transaction is the real cause**
   - The ALTER TABLE itself finishes quickly
   - It waits if an earlier transaction holds the MDL

4. **Using a Reader Replica minimizes the impact**
   - MDL waits on the Writer don't directly block the Reader
   - But you must check app routing (read queries sent to the Writer wait just the same)

### Checklist before running DDL

- [ ] Is it peak time? → avoid peak hours
- [ ] Is there a long-running transaction on the table?
- [ ] Check the `lock_wait_timeout` setting (recommended: 30 seconds or less)
- [ ] Can an Online DDL tool be used?
- [ ] Did you consider an Aurora Blue/Green deployment?
- [ ] Is there a rollback plan?
- [ ] Did you tell the team you're running the DDL?

### Closing

DDL in production is **always risky**, especially while there is traffic.

What this incident taught me:
- Plan every DDL - no improvised ALTER TABLE
- Monitoring is a must - always keep an eye on Performance Insights
- Use the tools - don't reinvent the wheel

Before you run your next ALTER TABLE, I hope you'll read this post once more.

## References

1. [MySQL 8.0 Metadata Locking](https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html)
2. [GitHub Engineering - gh-ost: GitHub's Online Migration Tool for MySQL](https://github.blog/engineering/infrastructure/gh-ost-github-s-online-migration-tool-for-mysql/)
3. [Percona Toolkit - pt-online-schema-change](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html)
4. [AWS Aurora Blue/Green Deployments](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/blue-green-deployments.html)
