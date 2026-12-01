---
author: Myeonsoo Kim
pubDatetime: 2026-01-08T10:00:00Z
title: "Understanding MySQL InnoDB Architecture: Know the Engine to See the Design"
featured: true
draft: false
translationKey: mysql-innodb-architecture-deep-dive
tags:
  - MySQL
  - InnoDB
  - Database
  - Backend
  - Performance
  - Architecture
description: "The Buffer Pool hit rate was 85%, so why did a query take 3 seconds? I dig into InnoDB's internals (Buffer Pool, Redo Log, Undo Log) to understand the 'why' behind RDB design."
---

## Table of contents

## Introduction: the 3-second mystery

I was running a review management service. At some point, the review lookup API started getting noticeably slower.

```log
[WARN] Slow Query: 3,245ms
SELECT * FROM reviews WHERE shop_id = ? ORDER BY created_at DESC LIMIT 20
```

There was definitely an index. The query was simple. The execution plan showed it using the index properly. So why was it taking **3 seconds**?

The answer was somewhere I didn't expect. A number I found in the server monitoring:

```
Innodb_buffer_pool_hit_rate: 85%
```

"85% is fine, isn't it?" I thought. It wasn't. The remaining 15% was causing **random disk I/O**, and as the data grew, the impact of that 15% kept getting bigger.

That experience is what got me digging into InnoDB's internals. Instead of just following advice like "add an index and it gets faster" or "you should normalize", I started to understand **why**.

In this post I walk through InnoDB's core components and share how each one affects table design.

---

## Overall InnoDB structure

MySQL is broadly divided into a **Server Layer** and a **Storage Engine Layer**.

```mermaid
%%{init: {'theme':'base', 'themeVariables': { 'fontSize':'14px'}}}%%
graph TB
    subgraph "MySQL Server Layer"
        A[SQL Parser] --> B[Optimizer]
        B --> C[Executor]
    end

    subgraph "InnoDB Storage Engine"
        subgraph "In-Memory"
            D[Buffer Pool<br/>data cache]
            E[Change Buffer<br/>index change buffer]
            F[Log Buffer<br/>log buffer]
        end
        subgraph "On-Disk"
            G[(Tablespace<br/>.ibd)]
            H[(Redo Log<br/>ib_logfile)]
            I[(Undo Log)]
        end
    end

    C --> D
    D <--> G
    F --> H
    D --> I

    style D fill:#51cf66,stroke:#2b8a3e,color:#fff
    style H fill:#ffd43b,stroke:#fab005,color:#000
    style I fill:#4dabf7,stroke:#1971c2,color:#fff
```

Once you understand what each component does, it becomes natural to see why certain designs affect performance.

---

## 1. Page: InnoDB's basic unit

Before getting into the Buffer Pool, you need the concept of a **Page**.

### What is a page?

An InnoDB **page** is the basic unit of storage and I/O. The default size is **16KB**, and all data and indexes are managed in units of pages.

**What a page is for:**
- **Smallest unit of I/O**: the smallest unit read from or written to disk
- **Buffer Pool management unit**: the basic unit of in-memory caching
- **B+-tree node**: each node of an index is one page

### Why read 16KB to get 1 byte?

This comes from how hardware and the OS work.

```mermaid
%%{init: {'theme':'base'}}%%
graph TB
    subgraph "I/O stack"
        A["Application: InnoDB<br/>requests a 16KB page"]
        B[OS Page Cache<br/>4KB page units]
        C["Filesystem: ext4/xfs<br/>4KB block units"]
        D[Block Device Layer]
        E[Hardware<br/>HDD: 512B/4KB sectors<br/>SSD: 4KB~16KB pages]
    end

    A --> B --> C --> D --> E
```

**Constraints at the hardware layer:**

| Storage device | Smallest read/write unit | Characteristics |
|----------|-------------------|------|
| HDD (traditional) | 512 bytes (sector) | Can only be accessed in physical sector units |
| HDD (Advanced Format) | 4KB (sector) | Standard for modern HDDs |
| SSD | 4KB~16KB (page) | NAND flash is accessed in page units |
| NVMe SSD | 4KB~16KB | Faster, but the same constraint |

**Key insight**: Physically reading just one byte is impossible. Once the disk head moves to a location (seek), it has to read at least one whole sector.

### Why 16KB?

InnoDB's choice of 16KB is the result of several trade-offs:

```mermaid
%%{init: {'theme':'base'}}%%
graph LR
    subgraph "Page size trade-off"
        A[4KB<br/>memory efficient<br/>optimized for random reads]
        B[16KB default<br/>balanced performance<br/>higher index fan-out]
        C[64KB<br/>efficient for large scans<br/>may waste memory]
    end

    A -.->|OLTP small random| B
    B -.->|most workloads| C

    style B fill:#51cf66
```

| Page size | Pros | Cons | Suitable workload |
|------------|------|------|----------------|
| **4KB** | Memory efficient, minimal random reads | Metadata overhead, deeper indexes | OLTP (small random) |
| **16KB** (default) | Balanced performance, higher index fan-out | Some memory may be wasted | **Most workloads** |
| **64KB** | Efficient for large scans, shallower indexes | Wasted memory, cache pollution | OLAP (large sequential scans) |

**Using spatial locality**: Adjacent records in the same page are likely to be accessed together. Reading 16KB at once raises the chance that the next data you need is already in memory.

### Page internals in detail

A single 16KB page consists of the following areas, from top to bottom:

| Area | Size | Role |
|------|------|------|
| **FIL Header** | 38 bytes | Checksum, page number, previous/next page pointers, LSN, page type |
| **INDEX Header** | 36 bytes | Number of records, heap top position, page level (leaf=0) |
| **Infimum Record** | 13 bytes | System record: a "minimum" smaller than every key |
| **Supremum Record** | 13 bytes | System record: a "maximum" larger than every key |
| **User Records** | variable | The actual data. Stored in insertion order, grows downward |
| **Free Space** | variable | Available space between User Records and the Page Directory |
| **Page Directory** | variable | A 16-bit pointer every 4~8 records. Grows upward |
| **FIL Trailer** | 8 bytes | Checksum (verified against the header), low 32 bits of the LSN |

> Note: Jeremy Cole's [The physical structure of InnoDB index pages](https://blog.jcole.us/2013/01/07/the-physical-structure-of-innodb-index-pages/) covers the structure in more detail.

**Key points:**

1. **Infimum & Supremum**: Every record is linked between these two system records. Infimum means "a value smaller than any record", and Supremum means "a value larger than any record".

2. **Page Directory**: A "sparse index" for binary search. It creates one slot every 4~8 records, which makes O(log n) search possible.

3. **Two-way growth**: User Records grow downward and the Page Directory grows upward, meeting in the Free Space in the middle.

4. **Linked list**: Records keep their logical order (key order) through "next record" pointers, regardless of physical order.

### What is a record?

A **record** is one **row** of a table. But the actual storage format is more complicated than we tend to think.

| Area | Size | Components |
|------|------|----------|
| **Record Header** | 5 bytes | info bits (delete mark), n_owned (for the Page Directory), heap number, record type, next record offset |
| **Hidden Columns** | 13~19 bytes | DB_TRX_ID (6B, transaction ID), DB_ROLL_PTR (7B, undo pointer), DB_ROW_ID (6B, only when there is no PK) |
| **User Columns** | variable | The actual column data (Column 1, Column 2, ...) |

**A worked example:**

**Record size for the reviews table (with a VARCHAR(36) UUID PK):**

| Component | Size | Description |
|----------|------|------|
| Record Header | 5 bytes | System header |
| DB_TRX_ID | 6 bytes | Transaction ID |
| DB_ROLL_PTR | 7 bytes | Undo pointer |
| UUID PK | 36 bytes | VARCHAR(36) |
| shop_id | 36 bytes | VARCHAR(36) |
| content | ~200 bytes | Review text (average) |
| rating | 1 byte | TINYINT |
| created_at | 8 bytes | DATETIME |
| Other | ~50 bytes | Remaining columns |
| **Total** | **350~500 bytes** | |

- **Records per page**: 16,384 ÷ 500 ≈ **30~45**

**After optimizing to a BINARY(16) UUID:**

| Change | Result |
|----------|------|
| UUID size | 36 → 16 bytes (-20 bytes) |
| Record size | about 300~400 bytes |
| Records per page | ~50 |
| **I/O reduction** | **about 30%** |

---

## 2. Buffer Pool: the heart of InnoDB

### What is the Buffer Pool?

The Buffer Pool is the area that **caches pages in memory**. It is InnoDB's most important memory structure.

```mermaid
%%{init: {'theme':'base'}}%%
graph LR
    subgraph "Query execution"
        Q[SELECT * FROM reviews<br/>WHERE shop_id = 'xxx']
    end

    subgraph "Buffer Pool - memory"
        BP[Page Cache]
    end

    subgraph "Disk"
        D[(reviews.ibd)]
    end

    Q -->|1. request page| BP
    BP -->|Hit: return immediately| Q
    BP -.->|Miss: read from disk| D
    D -.->|load page| BP

    style BP fill:#51cf66
```

### Why is the same query faster the second time?

This is the core value of the Buffer Pool.

**First run (cold start):**

```sql
SELECT * FROM reviews WHERE shop_id = 123
```

| Step | State | Time |
|------|------|----------|
| Check Buffer Pool | **Miss** (page not in memory) | - |
| Read B+-tree root page | Disk I/O | ~0.1ms |
| Read B+-tree internal page | Disk I/O | ~0.1ms |
| B+-tree leaf pages (10) | Disk I/O | ~1ms |
| **Total** | | **~2-5ms** |

**Second run (warm Buffer Pool):**

```sql
SELECT * FROM reviews WHERE shop_id = 123  -- same query
```

| Step | State | Time |
|------|------|----------|
| Check root page | **Hit** (in memory) | ~0.001ms |
| Check internal page | **Hit** | ~0.001ms |
| Check leaf pages (10) | **Hit** | ~0.01ms |
| **Total** | | **~0.1ms** (20~50x faster!) |

**Performance difference at a glance:**

| Scenario | Buffer Pool hit rate | Average response time | Disk IOPS |
|---------|---------------------|---------------|------------|
| Cold Start | 0% | 50~150ms | 2000+ |
| Warming Up | 50% | 10~25ms | 500 |
| Hot | 99% | 0.5~2ms | 20 |
| Hot (99.9%) | 99.9% | 0.1~0.5ms | 5 |

> **Recommended target**: Buffer Pool hit rate **99% or higher**
>
> But be careful: hit rate alone is not enough. A full table scan can still record a 99% hit rate. Monitor **response time** alongside it.

### Query Cache vs Buffer Pool (important!)

People who used MySQL before 8.0 may confuse this with the "Query Cache".

| Aspect | Query Cache (up to MySQL 5.7) | Buffer Pool |
|------|----------------------------|-------------|
| **Cache unit** | Entire query result (result set) | Page (16KB) |
| **Cache key** | SQL string (must match exactly) | (space_id, page_no) |
| **Reusability** | Low (a slightly different query misses) | High (pages are shared across queries) |
| **Invalidation** | Whole cache for a table invalidated on any change | Managed per page |
| **Scalability** | Low (global mutex contention) | High (spread across instances) |

```sql
-- In the Query Cache, these two queries are cached separately
SELECT * FROM users WHERE id = 1;
SELECT * FROM users WHERE id = 2;

-- In the Buffer Pool, they can share the same page!
-- If id=1 and id=2 are on the same page, the second query runs without disk I/O
```

**Why the Query Cache was removed in MySQL 8.0:**
1. **Global lock contention**: a bottleneck on multi-core machines
2. **Invalidation overhead**: every related cache entry is dropped when a table changes
3. **Low reusability**: cache hits were low in practice
4. **Better alternatives**: application-level caching (Redis) is more efficient

### The LRU algorithm: why was an "improved" LRU needed?

When the Buffer Pool is full, InnoDB has to decide which page to drop. The most intuitive approach is the **LRU** (Least Recently Used) algorithm.

**Basic LRU algorithm:**

| Position | Page | State |
|------|--------|------|
| **Head** | Page A | Just accessed |
| | Page B | |
| | Page C | |
| | Page D | |
| **Tail** | Page Z | Accessed long ago → eviction candidate |

**Rules:**
1. On page access → move it to the front of the list (head)
2. Insert a new page → add it at the front of the list
3. When out of space → remove from the end of the list (tail)

**The problem: a full table scan pollutes the Buffer Pool**

```sql
-- Large scan query for analytics
SELECT AVG(rating), COUNT(*)
FROM reviews
WHERE created_at BETWEEN '2023-01-01' AND '2025-12-31';
```

This query sweeps through millions of pages once:

| Moment | Head | ... | Tail | Problem |
|------|------|-----|------|------|
| **Before Scan** | Hot Page 1 (frequently used) | Hot Page 2, 3, ... | Cold Page Z | Normal |
| **During Scan** | Scan Page 999,999 (just read) | Scan Page 999,998, ... | Hot Page 1 | Hot pages pushed to the tail |
| **After Scan** | Full of scan pages | | Hot pages evicted | **Performance collapses** |

**Result:**
- The Buffer Pool fills up with full-scan pages
- All the frequently used hot pages are evicted
- Every subsequent OLTP query hits disk I/O

This problem was actually reported as **MySQL Bug #45015** (2009):

> "InnoDB buffer pool can be severely affected by table scans"

### InnoDB's improved LRU: the midpoint insertion strategy

To fix this, MySQL 5.1.41 (November 2009) introduced the **midpoint insertion strategy**.

```mermaid
%%{init: {'theme':'base'}}%%
graph TB
    subgraph "Buffer Pool LRU List"
        subgraph "Young Sublist - 5/8 (62.5%)"
            Y1["Hot Page 1: frequently accessed"]
            Y2[Hot Page 2]
            Y3[Hot Page 3]
        end
        subgraph "Old Sublist - 3/8 (37.5%)"
            O1["New Page: inserted here"]
            O2[Cold Page 1]
            O3["Cold Page 2: eviction candidate"]
        end
    end

    NEW[New page] -->|insert| O1
    O1 -->|promoted when conditions met| Y3
    O3 -->|evict| EVICT[Evicted]

    style Y1 fill:#51cf66
    style Y2 fill:#51cf66
    style Y3 fill:#51cf66
    style O1 fill:#ffd43b
    style O3 fill:#ff6b6b
```

**How it works:**

1. **Inserting a new page**: inserted at the head of the old sublist (the midpoint)
   - It has not yet earned "hot" status

2. **Time-based promotion** (the key part!):
   ```
   if (now - page.first_access_time) > innodb_old_blocks_time (default 1000ms)
      AND the page is accessed again:
       → move to the head of the young sublist (promotion)
   ```

3. **Eviction**: removed from the tail of the old sublist
   - Pages read only once by a full scan are evicted within a second

**Full table scan scenario (improved LRU):**

| Moment | Young Sublist (5/8) | Old Sublist (3/8) | State |
|------|---------------------|-------------------|------|
| **Before Scan** | Hot Page 1, 2, 3, ... | Some cold pages | Normal |
| **During Scan** | Hot pages **kept** (protected) | Scan pages pile up | Young protected |
| **After Scan** (1 second later) | Hot pages **kept** | Scan pages quickly evicted | Back to normal |

**Result:** Hot pages are protected in the young sublist, scan pages are evicted from the old sublist within a second, and OLTP query performance holds.

**Related MySQL source code** (`storage/innobase/buf/buf0lru.cc`):

```c
// Key functions
buf_LRU_make_block_young()    // promote a page to young
buf_LRU_make_block_old()      // insert a new page into old
buf_page_peek_if_too_old()    // check the promotion condition (time check)
buf_LRU_get_free_block()      // choose a page to evict from the LRU tail
```

### Production settings

```ini
# my.cnf

# Buffer Pool size (70-80% of total memory)
innodb_buffer_pool_size = 12G

# Number of Buffer Pool instances (reduces lock contention; 1 per GB recommended)
innodb_buffer_pool_instances = 8

# Old sublist ratio (default: 37 = 3/8 ≈ 37.5%)
innodb_old_blocks_pct = 37

# Promotion wait time (default: 1000ms = 1 second)
innodb_old_blocks_time = 1000

# Restore the cache after restart (Buffer Pool warming)
innodb_buffer_pool_dump_at_shutdown = ON
innodb_buffer_pool_load_at_startup = ON
```

### A real production case: optimizing the working set

> **Core principle**: "It's not the whole table that needs to fit in the Buffer Pool, but the frequently accessed data (the working set)"

```mermaid
%%{init: {'theme':'base'}}%%
graph LR
    subgraph "Before"
        A1[reviews 50GB<br/>all data]
        B1[Buffer Pool 12GB]
    end

    subgraph "After"
        A2[reviews 5GB<br/>last 3 months]
        A3[archive_reviews 45GB<br/>cold data]
        B2[Buffer Pool 12GB]
    end

    A1 -.->|compete| B1
    A2 -->|resident| B2

    style A1 fill:#ff6b6b
    style B1 fill:#ffd43b
    style A2 fill:#51cf66
    style B2 fill:#51cf66
    style A3 fill:#868e96
```

**Results:**

| Metric | Before | After | Improvement |
|------|--------|-------|------|
| Buffer Pool hit rate | 85% | 99.2% | +14.2%p |
| Review lookup P99 | 3,245ms | 45ms | **72x** |
| Disk IOPS | 2,500 | 150 | **94% lower** |

### Monitoring the Buffer Pool

```sql
-- Check Buffer Pool status
SHOW GLOBAL STATUS LIKE 'Innodb_buffer_pool%';

-- Key metrics
Innodb_buffer_pool_read_requests: 100,000,000  -- logical read requests
Innodb_buffer_pool_reads: 800,000              -- actual disk reads

-- Hit rate calculation
-- Hit Rate = 1 - (reads / read_requests)
--          = 1 - (800,000 / 100,000,000)
--          = 99.2%

-- More detailed monitoring
SELECT
  FORMAT(A.pages_dirty, 0) AS dirty_pages,
  FORMAT(B.pages_total, 0) AS total_pages,
  ROUND(A.pages_dirty / B.pages_total * 100, 2) AS dirty_pct
FROM
  (SELECT VARIABLE_VALUE AS pages_dirty
   FROM performance_schema.global_status
   WHERE VARIABLE_NAME = 'Innodb_buffer_pool_pages_dirty') A,
  (SELECT VARIABLE_VALUE AS pages_total
   FROM performance_schema.global_status
   WHERE VARIABLE_NAME = 'Innodb_buffer_pool_pages_total') B;
```

---

## 3. Dirty pages and checkpoints

### What is a dirty page?

A page in the Buffer Pool is in one of two states:

| State | Condition | Characteristics |
|------|------|------|
| **Clean Page** | In-memory version = on-disk version | Can be evicted at any time (oldest_modification = 0) |
| **Dirty Page** | In-memory version ≠ on-disk version | Has changes not yet written to disk. Cannot be evicted until flushed to disk (oldest_modification > 0) |

**When a page becomes dirty:**

```sql
BEGIN;
SELECT * FROM users WHERE id = 123 FOR UPDATE;  -- read the page (clean)
UPDATE users SET name = 'John' WHERE id = 123;  -- becomes dirty at this moment!
COMMIT;
```

| Step | SQL | Page state | Action |
|------|-----|-------------|------|
| 1 | `BEGIN` | - | Transaction starts |
| 2 | `SELECT ... FOR UPDATE` | **Clean** | Page is loaded into the Buffer Pool |
| 3 | `UPDATE` | **Dirty** | Modified only in the Buffer Pool. Change recorded in the redo log |
| 4 | `COMMIT` | **Dirty** (stays) | Durability guaranteed by redo log fsync. The page is flushed later at a checkpoint |

**Dirty page tracking in the MySQL source** (`buf_page_t` struct):

```c
class buf_page_t {
  // Track dirty state
  lsn_t oldest_modification;  // 0 means clean, >0 means dirty
  lsn_t newest_modification;  // LSN of the most recent modification

  // ...
};
```

### Why aren't dirty pages written to disk right away?

**1. Less write amplification:**

Scenario: the same page is modified 3 times

| Approach | Action | Disk writes | Total written |
|------|------|-----------------|----------|
| **Write immediately** | UPDATE → disk (x3) | 3 | 48KB |
| **Buffer Pool** | UPDATE → memory (x3) → checkpoint → disk | **1** | **16KB** (67% less) |

**2. Turning random I/O into sequential I/O:**

| Approach | Write in transaction order | Batch write at checkpoint |
|------|----------------------|------------------------|
| **Pattern** | Page X (location A) → Page Y (location Z) → Page Z (location B) | Collect dirty pages, sort, then write |
| **Disk behavior** | Head moves every time (random I/O) | Writes in sorted order (efficient) |
| **HDD performance** | ~100 IOPS | Around 100 MB/s |

---

## 4. Redo Log: the secret of transaction durability

### Why is a redo log needed?

Once a transaction COMMITs, the data must be "permanently stored". But writing dirty pages to disk every time causes **random I/O**.

InnoDB's solution: **WAL** (Write-Ahead Logging). Write the log first, and write the data later.

```mermaid
%%{init: {'theme':'base'}}%%
sequenceDiagram
    participant App
    participant BP as Buffer Pool
    participant LB as Log Buffer
    participant RL as Redo Log - Disk
    participant DF as Data File - Disk

    App->>BP: UPDATE - mark page dirty
    App->>LB: record the change
    App->>App: COMMIT
    LB->>RL: fsync - sequential write
    Note over RL: COMMIT completes here<br/>data is not on disk yet

    Note over BP,DF: ... later, at a checkpoint ...
    BP->>DF: flush dirty pages - batched
```

### Why is sequential I/O fast?

```mermaid
%%{init: {'theme':'base'}}%%
graph TB
    subgraph "Random I/O"
        R1[Write Page A]
        R2[Write Page Z]
        R3[Write Page M]
        R1 --> R2 --> R3
    end

    subgraph "Sequential I/O"
        S1[Log Entry 1]
        S2[Log Entry 2]
        S3[Log Entry 3]
        S1 --> S2 --> S3
    end

    style R1 fill:#ff6b6b
    style R2 fill:#ff6b6b
    style R3 fill:#ff6b6b
    style S1 fill:#51cf66
    style S2 fill:#51cf66
    style S3 fill:#51cf66
```

| I/O pattern | HDD | SSD |
|----------|-----|-----|
| Random I/O | ~100 IOPS | ~10,000 IOPS |
| Sequential I/O | ~100 MB/s | ~500 MB/s |

### Why is writing dirty pages directly random I/O?

Data pages are stored in **logical order** inside the tablespace file (`.ibd`). But the pages a transaction modifies have an **access order** that has nothing to do with their **storage location**.

```
Transaction execution order:
1. UPDATE users SET name='...' WHERE id=5     → modifies Page 100
2. UPDATE orders SET status='...' WHERE id=99 → modifies Page 5000
3. UPDATE users SET email='...' WHERE id=3    → modifies Page 98
4. INSERT INTO logs VALUES(...)               → modifies Page 12000

Head movement when writing to disk:
[Page 100] -----(jump 4900 pages)-----> [Page 5000]
[Page 5000] ----(jump 4902 pages)-----> [Page 98]
[Page 98] -----(jump 11902 pages)----> [Page 12000]
```

**On an HDD**: the disk head has to physically move (seek time ~10ms). In the example above, 4 random accesses take about 40ms.

**On an SSD**: there is no seek time, but random writes need more internal work. SSD write amplification can also become a problem.

### Why is the redo log sequential I/O?

The redo log is **append-only**. New log records are always **added only at the end** of the file.

```
Redo log write pattern:
time →
[LSN 1000][LSN 1001][LSN 1002][LSN 1003][LSN 1004]...
     ↑         ↑         ↑         ↑         ↑
   written back to back (no disk head movement)

Content:
[Page 100 change][Page 5000 change][Page 98 change][Page 12000 change]
     ↓              ↓              ↓              ↓
  all recorded in order at the same place
```

**The key difference:**
- **Writing dirty pages**: "where" to write is decided by the data (Page 100 must be written at the 100th position in the file)
- **Writing the redo log**: "where" to write is always fixed at "the current end"

| Comparison | Writing dirty pages directly | Writing the redo log |
|------|----------------------|---------------|
| Write location | Each page's own location (scattered) | Always the end of the file (contiguous) |
| I/O pattern | Random I/O | Sequential I/O |
| HDD performance | ~100 IOPS (100 per second) | ~100 MB/s |
| Writing the same 4 changes | 40ms (4 × 10ms seek) | under 0.1ms |

**The redo log's magic in short:**
1. **Write now**: record changes quickly and sequentially in the redo log (guarantees COMMIT)
2. **Write later**: keep dirty pages in the Buffer Pool and write them in batches at a checkpoint
3. **Batching**: collecting several dirty pages and writing them at once minimizes disk head movement

### Checkpoint: flushing dirty pages

A checkpoint is the process of writing dirty pages to disk.

```mermaid
%%{init: {'theme':'base'}}%%
graph LR
    subgraph "Checkpoint triggers"
        C1[Redo log usage rises<br/>aggressive flushing above 75%]
        C2[Dirty page ratio exceeded<br/>innodb_max_dirty_pages_pct]
        C3[Sharp checkpoint<br/>on server shutdown]
    end

    subgraph "Action"
        A[Select dirty pages]
        B[Flush to disk]
        C[Free redo log space]
    end

    C1 --> A
    C2 --> A
    A --> B --> C
```

**Adaptive flushing (MySQL 5.6+):**

MySQL monitors how fast redo log is generated and adjusts the flush rate automatically:

| Redo log state | Flush rate | Purpose |
|---------------|-----------|------|
| Filling up fast | Increase | Free up redo log space |
| Filling up slowly | Decrease | Avoid unnecessary I/O |

**Goal**: avoid a sharp checkpoint (avoid a sudden drop in performance)

### innodb_flush_log_at_trx_commit: durability vs performance

This decides when the redo log is written to disk on COMMIT:

| Value | Behavior | Durability | Performance | Risk scenario |
|----|------|-------|------|---------------|
| **1** (default) | fsync on every COMMIT | Highest | Slow | None (full ACID guarantee) |
| **2** | write only up to the OS buffer | Medium | Medium | Up to 1 second lost on an OS/server failure |
| **0** | fsync once per second | Low | Fast | Up to 1 second lost even on a MySQL crash |

**Our service's setting:**

```ini
# Review data matters, but losing 1 second is acceptable
# (the data can be collected again from the external platforms)
innodb_flush_log_at_trx_commit = 2
```

Why 2 instead of 1?
- The original reviews live on external platforms (they can be collected again)
- Accept up to 1 second of data loss on an OS failure (safe if only MySQL goes down)
- 30% higher INSERT TPS

> **Caution**: value 2 is safe if only the MySQL process dies abnormally (the OS flushes the buffer). But if the OS or the server itself fails, data can be lost.

---

## 5. Undo Log: MVCC and consistent reads

### SELECT without read locks

**MVCC** (Multi-Version Concurrency Control) is the mechanism that keeps reads from blocking writes.

```mermaid
%%{init: {'theme':'base'}}%%
sequenceDiagram
    participant TxA as Transaction A
    participant BP as Buffer Pool
    participant Undo as Undo Log
    participant TxB as Transaction B

    TxA->>BP: UPDATE review SET content='new'
    Note over BP: new version created
    BP->>Undo: save previous version

    TxB->>BP: SELECT * FROM review
    Note over BP: current version is being modified by TxA
    BP->>Undo: request previous version
    Undo->>TxB: return previous version - immediately!

    Note over TxB: read done without waiting for a lock
```

**Without MVCC (lock-based):**
- Transaction B waits until Transaction A COMMITs
- Lower concurrency

**With MVCC (InnoDB):**
- Transaction B reads the previous version from the undo log
- Returns immediately without waiting for a lock
- High concurrency

### The danger of long transactions

The undo log is **kept until the transaction ends**.

```mermaid
%%{init: {'theme':'base'}}%%
graph TB
    subgraph "Long transaction problem"
        T1[Tx starts 10:00]
        T2[... 30 minutes pass ...]
        T3[Tx still running 10:30]

        U1[Undo Version 1]
        U2[Undo Version 2]
        U3[Undo Version ...]
        U4[Undo Version N]

        T1 --> T2 --> T3
        T3 -.->|must be kept| U1
        U1 --> U2 --> U3 --> U4
    end

    style T3 fill:#ff6b6b
    style U4 fill:#ff6b6b
```

**Problems:**
- The undo log keeps growing → running out of disk space
- Other transactions walk long undo chains → slower reads
- In the worst case, the disk fills up

**The fix I applied:**

```typescript
// Bad: long transaction
async processAllReviews() {
  await this.dataSource.transaction(async (manager) => {
    for (const review of allReviews) {  // tens of thousands
      await this.process(review, manager);
    }
    // COMMIT here - after processing tens of thousands
  });
}

// Good: split into batches
async processAllReviews() {
  for (const batch of chunk(allReviews, 100)) {
    await this.dataSource.transaction(async (manager) => {
      for (const review of batch) {
        await this.process(review, manager);
      }
      // COMMIT every 100 - undo is cleaned up quickly
    });
  }
}
```

---

## 6. Design principles in summary

Once you understand InnoDB's architecture, you can see "why" these design principles are needed:

| InnoDB trait | Cause | Design principle | Applied in practice |
|-------------|------|----------|---------------|
| 16KB page | Smallest I/O unit | Minimize record size | Consider VARCHAR(36) → BINARY(16) |
| Buffer Pool | Memory cache | Keep the working set in the Buffer Pool | Archive old data |
| LRU young/old | Protection from full scans | Separate analytics queries | Use a read replica |
| Redo log | Sequential writes | Be aware of COMMIT cost | Batch INSERTs |
| Undo log | MVCC | Short transactions | Batches of 100 |

---

## Closing

Let's go back to the question from the start.

> "Why did it take 3 seconds when the Buffer Pool hit rate was 85%?"

Now I can answer it:
- The 15% of misses caused **random disk I/O**
- A 50GB table was competing for a 12GB Buffer Pool
- Hot data was being pushed out often

The results of understanding and applying these principles:
- Buffer Pool hit rate: **85% → 99.2%**
- Review lookup P99: **3,245ms → 45ms**
- Disk IOPS: **2,500 → 150**

In the next post, I'll build on this to dig into the **B+-tree index structure**. I'll explain, from the "page split" angle, why column order in a composite index matters and why a UUID PK affects INSERT performance.

---

## References

### MySQL official documentation
- [MySQL 8.0 Reference Manual - InnoDB Architecture](https://dev.mysql.com/doc/refman/8.0/en/innodb-architecture.html)
- [MySQL 8.0 Reference Manual - Buffer Pool](https://dev.mysql.com/doc/refman/8.0/en/innodb-buffer-pool.html)
- [MySQL 8.0 Reference Manual - InnoDB On-Disk Structures](https://dev.mysql.com/doc/refman/8.0/en/innodb-on-disk-structures.html)
- [MySQL 8.0 Reference Manual - Making the Buffer Pool Scan Resistant](https://dev.mysql.com/doc/refman/8.0/en/innodb-performance-midpoint_insertion.html)

### Technical blogs
- [The physical structure of InnoDB index pages - Jeremy Cole](https://blog.jcole.us/2013/01/07/the-physical-structure-of-innodb-index-pages/)
- [An In-Depth Analysis of Buffer Pool in InnoDB - Alibaba Cloud](https://www.alibabacloud.com/blog/an-in-depth-analysis-of-buffer-pool-in-innodb_601216)

### Percona blog
- [InnoDB Flushing in Action for Percona Server](https://www.percona.com/blog/innodb-flushing-in-action-for-percona-server-for-mysql/)
- [What MySQL buffer cache hit rate should you target](https://www.percona.com/blog/what-mysql-buffer-cache-hit-rate-should-you-target/)

### MySQL bug reports
- [MySQL Bug #45015: InnoDB buffer pool affected by table scans](https://bugs.mysql.com/bug.php?id=45015)
