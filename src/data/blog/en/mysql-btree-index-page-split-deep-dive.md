---
author: Myeonsoo Kim
pubDatetime: 2026-01-09T10:00:00Z
title: "B+tree Indexes and Page Splits: UUIDs Are Killing Your INSERTs"
featured: true
draft: false
translationKey: mysql-btree-index-page-split-deep-dive
tags:
  - MySQL
  - InnoDB
  - Database
  - Backend
  - Performance
  - Index
description: "Why does column order in a composite index matter? Why does a UUID PK ruin INSERT performance? This post digs into InnoDB's B+tree page split mechanism and Big-O time complexity so you can design indexes from principles rather than gut feeling. It also covers real cases from Instagram, Shopify, Kakao, and Baemin."
---

## Table of contents

## Introduction: INSERTs that slow down as data piles up

While running a review collection service, I saw INSERT performance **degrade gradually** as data accumulated.

```log
[WARN] Slow Query: 150ms+
INSERT INTO reviews (id, shop_id, content, ...) VALUES (?, ?, ?, ...)
```

There was no problem at first, but the degradation sped up from the point where **the index size exceeded the Buffer Pool**.

| Data size | INSERT TPS | P95 response time | Buffer Pool state |
|------------|-----------|--------------|------------------|
| 1M rows | 5,000+ | < 1ms | Index < BP |
| 5M rows | 1,500 | 5ms | Index ≈ BP |
| 10M rows | 400-800 | 20-50ms | **Index > BP** |

The table structure was ordinary:

```sql
CREATE TABLE reviews (
  id VARCHAR(36) PRIMARY KEY,  -- UUID v4
  shop_id VARCHAR(36),
  content TEXT,
  rating TINYINT,
  created_at DATETIME,
  INDEX idx_shop_created (shop_id, created_at)
);
```

The culprit was the **UUID v4 primary key**. More precisely, the **randomness** of UUIDs was causing an explosion of B+tree **page splits**.

In this post, I dig into the internal structure of B+tree indexes to explain **why** this happens and **how** to fix it.

---

## 1. Understanding the B+tree index structure

### Clustered Index vs Secondary Index

The previous post covered InnoDB's concept of a page. An index connects these pages into a **B+tree structure**.

**InnoDB Clustered Index (B+tree) structure:**

```mermaid
graph LR
    subgraph "Root Level"
        R["Root Page<br/>PK range pointers"]
    end

    subgraph "Internal Level"
        I1["Internal<br/>PK 1-500"]
        I2["Internal<br/>PK 501-1000"]
    end

    subgraph "Leaf Level - stores the actual row data"
        L1["Leaf 1<br/>PK 1-100"]
        L2["Leaf 2<br/>PK 101-500"]
        L3["Leaf 3<br/>PK 501-700"]
        L4["Leaf 4<br/>PK 701-1000"]
    end

    R --> I1
    R --> I2
    I1 --> L1
    I1 --> L2
    I2 --> L3
    I2 --> L4

    L1 <-.->|"Linked List"| L2
    L2 <-.-> L3
    L3 <-.-> L4
```

**How the structure works:**
- The tree is searched in the order **Root → Internal → Leaf**
- Actual data is stored **only in leaf nodes** (a B+tree property)
- Leaf nodes are connected by a **doubly linked list** → good for range searches

### Clustered Index: the table itself

A **clustered index** is not an ordinary index. In InnoDB, it is **the very way table data is stored**.

**Why is there only one per table?**

```mermaid
graph LR
    subgraph "Clustered Index = the table's physical structure"
        direction TB
        T["Table data"]
        T --> P1["Page: PK 1-100<br/>Row 1, Row 2, ... Row 100"]
        T --> P2["Page: PK 101-200<br/>Row 101, Row 102, ..."]
        T --> P3["Page: PK 201-300<br/>Row 201, Row 202, ..."]
    end
```

Data is **physically stored only once**. The clustered index defines the **sort order** of that data.

- It's like a book's content being printed **only once**, in page order
- To print the same content in two different orders, you'd need two books
- So there can be only **one clustered index per table**

**How InnoDB picks the clustered index:**

1. If there is a **PRIMARY KEY** → the PK is the clustered index
2. If there is no PK but there is a **NOT NULL UNIQUE index** → the first unique index is used
3. If there is neither → InnoDB internally generates a **6-byte row ID**

```sql
-- Case 1: the PK is the clustered index
CREATE TABLE users (
  id BIGINT PRIMARY KEY,  -- ← Clustered Index
  email VARCHAR(255) UNIQUE
);

-- Case 2: with no PK, the first NOT NULL UNIQUE becomes clustered
CREATE TABLE logs (
  log_id BIGINT NOT NULL UNIQUE,  -- ← Clustered Index
  message TEXT
);

-- Case 3: with neither, a hidden row ID is generated (not recommended)
CREATE TABLE temp_data (
  data TEXT
);  -- InnoDB builds the clustered index on an internal row ID
```

### Secondary Index: a pointer to the PK

Unlike the clustered index, a **secondary index** is built as **a separate B+tree**.

**Why does a secondary index leaf store the PK?**

```mermaid
graph LR
    subgraph "Secondary Index: idx_email"
        direction TB
        SI["Secondary Index<br/>B+tree"]
        SI --> SL1["Leaf: aaa@...<br/>→ PK: 42"]
        SI --> SL2["Leaf: bbb@...<br/>→ PK: 17"]
        SI --> SL3["Leaf: zzz@...<br/>→ PK: 103"]
    end

    subgraph "Clustered Index: the table"
        direction TB
        CI["Clustered Index<br/>B+tree"]
        CI --> CL1["Leaf: PK 1-50<br/>actual row data"]
        CI --> CL2["Leaf: PK 51-120<br/>actual row data"]
    end

    SL1 -.->|"look up by PK"| CL1
    SL2 -.->|"look up by PK"| CL1
    SL3 -.->|"look up by PK"| CL2
```

**Two design alternatives and InnoDB's choice:**

| Approach | Pros | Cons |
|------|------|------|
| **Store physical address** | Fast lookup (1 access) | Every secondary index must be updated when data moves |
| **Store PK value** (InnoDB) | Robust to data movement | Extra search needed on lookup (2 accesses) |

InnoDB chose to **store the PK value**:

- Even when **page splits, OPTIMIZE TABLE, or data movement** happen, secondary indexes stay as they are
- In exchange, a SELECT **searches the clustered index one more time** (this is called a "bookmark lookup")
- This trade-off affects **INSERT performance vs SELECT performance**

**Another reason secondary indexes include the PK:**

A secondary index has to tell apart rows that have **the same index key value**:

```sql
CREATE INDEX idx_status ON orders (status);

-- What if there are 1000 orders with status = 'PENDING'?
-- The secondary index tells them apart with (status, PK) pairs
-- (PENDING, 1), (PENDING, 2), ..., (PENDING, 1000)
```

### What leaf nodes store, compared

| Index type | Stored in the leaf node | Example |
|------------|-------------------|------|
| **Clustered Index** | **Entire row data** | `(id=1, name='Kim', email='kim@...', created_at=...)` |
| **Secondary Index** | **Index columns + PK** | `(email='kim@...', id=1)` |

```mermaid
graph TB
    subgraph "Clustered Index Leaf"
        CL["PK: 1<br/>name: 'Kim'<br/>email: 'kim@...'<br/>created_at: 2024-01-01<br/>... all columns"]
    end

    subgraph "Secondary Index Leaf - idx_email"
        SL["email: 'kim@...'<br/>PK: 1"]
    end

    SL -.->|"fetch the full row by PK"| CL
```

**What it means in practice:**

1. **Clustered index size** = table data size
2. **Secondary index size** = index columns + PK size
3. **If the PK is large** (e.g. a 36-byte UUID) → every secondary index gets larger too

### Summary of InnoDB's two kinds of index

| Property | Clustered Index | Secondary Index |
|------|-----------------|-----------------|
| **Definition** | The structure that stores table data | A separate B+tree |
| **Contents** | PK + entire row data | Index columns + PK |
| **Count** | **1 per table** (there is only one physical order) | Can be many |
| **Leaf nodes** | Store the actual data | Store only the PK value |
| **Order** | Physically sorted by PK | Sorted by index columns |
| **Lookup cost** | O(log N) | O(log N) + clustered search |

**Key point**: in InnoDB, the table itself is the clustered index. The table is a B+tree.

### Big-O time complexity compared

To understand database performance, you need to know the time complexity of each operation. First, let me define the key terms.

#### Terms

**Point Query**
- **Definition**: a query that fetches exactly **one row**
- **Example**: `SELECT * FROM users WHERE id = 123`
- **Characteristics**: uses the PK or a unique index; the result is 0 or 1 row

**Range Query**
- **Definition**: a query that fetches **many rows** by range
- **Example**: `SELECT * FROM orders WHERE created_at BETWEEN '2024-01-01' AND '2024-12-31'`
- **Characteristics**: an index range scan; the result is K rows

**Covering Index**
- **Definition**: when **every column the query needs is in the index**, so the query completes from the index alone without touching the table
- **Example**: `SELECT user_id, created_at FROM orders WHERE user_id = 123` when the index is `(user_id, created_at)`
- **How to check with EXPLAIN**: the `Extra` column shows **"Using index"**

```sql
-- Covering index example
CREATE INDEX idx_user_created ON orders (user_id, created_at);

-- This query uses a covering index (no table access needed)
SELECT user_id, created_at FROM orders WHERE user_id = 123;
-- EXPLAIN result: Extra = "Using index"

-- This query is non-covering (table access needed)
SELECT user_id, created_at, total_amount FROM orders WHERE user_id = 123;
-- total_amount is not in the index, so the clustered index has to be looked up again
```

#### Time complexity table

| Operation | Clustered Index | Secondary (Non-Covering) | Secondary (Covering) |
|------|----------------|-------------------------|---------------------|
| **Point Query** | **O(log N)** | 2 × O(log N) | O(log N) |
| **Range Query (K rows)** | O(log N + K) | O(log N + K×log N) | O(log N + K) |
| **INSERT (sequential)** | O(log N) | O(log N) × M | - |
| **INSERT (random)** | O(log N) + Split | O(log N) × M + Split | - |
| **UPDATE (non-key column)** | O(log N) | No effect | - |
| **UPDATE (key column)** | 2 × O(log N) | O(log N) × 2 | - |
| **DELETE** | O(log N) × (M+1) | - | - |

> **N** = number of rows in the table, **M** = number of secondary indexes, **K** = number of rows returned

#### Why is a secondary index twice as slow?

```mermaid
graph LR
    Q["SELECT * FROM orders<br/>WHERE user_id = 123"]
    Q --> S1["Step 1: search the secondary index<br/>user_id → find PK<br/>O(log N)"]
    S1 --> S2["Step 2: search the clustered index<br/>PK → fetch the actual row<br/>O(log N)"]
    S2 --> R["Return result"]
```

A secondary index leaf node stores **only the PK value**. So:

1. **Search the secondary index**: find the PK by user_id → O(log N)
2. **Search the clustered index again**: fetch the actual row by PK → O(log N)
3. **Total cost**: 2 × O(log N)

**With a covering index**, step 2 is skipped and the query completes in O(log N).

### B+tree properties

**How it differs from a plain B-tree:**

```mermaid
graph LR
    subgraph "B-tree structure"
        BR["Root<br/>data + pointers"]
        BR --> BI1["Internal<br/>data + pointers"]
        BR --> BI2["Internal<br/>data + pointers"]
        BI1 --> BL1["Leaf"]
        BI1 --> BL2["Leaf"]
        BI2 --> BL3["Leaf"]
    end
```

- Every node stores data
- No links between leaf nodes
- A range search has to walk the tree again

```mermaid
graph LR
    subgraph "B+tree structure"
        PR["Root<br/>pointers only"]
        PR --> PI1["Internal<br/>pointers only"]
        PR --> PI2["Internal<br/>pointers only"]
        PI1 --> PL1["Leaf<br/>all data"]
        PI1 --> PL2["Leaf<br/>all data"]
        PI2 --> PL3["Leaf<br/>all data"]
        PL1 <-.->|"Linked List"| PL2
        PL2 <-.-> PL3
    end
```

- Internal nodes store only pointers → higher fan-out
- **Only leaf nodes store data**
- Leaf nodes are connected by a doubly linked list → **optimized for range searches**

| Property | B-tree | B+tree |
|------|--------|---------|
| Where data lives | Every node | **Leaf nodes only** |
| Leaf links | None | **Doubly linked list** |
| Range search | Tree must be walked again | **Sequential scan possible** |
| Space efficiency | Internal nodes hold data too | Internal nodes hold only pointers → **more fanout** |

### Fan-out and tree height

**Fan-out**: the number of child nodes one node can point to

```sql
-- InnoDB internal node entry structure
┌─────────────────────────────────┐
│ Key (BIGINT): 8 bytes           │
│ Child Page Number: 4 bytes      │
│ Record Header: about 5 bytes    │
│ Total: about 17 bytes           │
└─────────────────────────────────┘

-- Calculating free space in a page
Page size: 16,384 bytes
- FIL Header/Trailer: 46 bytes
- Page Header: 56 bytes
- Infimum/Supremum: 26 bytes
≈ 16,256 bytes available

BIGINT PK Fan-out ≈ 16,256 / 17 ≈ 950
UUID(16) Fan-out ≈ 16,256 / 25 ≈ 650
```

**Tree height calculation:**

| Rows | BIGINT PK (fanout ~950) | UUID PK (fanout ~650) |
|------|------------------------|----------------------|
| 10K | 2 | 2 |
| 1M | **3** | **3** |
| 100M | 3 | **4** ← the difference shows up here! |
| 1B | 4 | 4 |

```
BIGINT: 950² = 900K, 950³ = 850M → 100M rows is height 3
UUID:   650² = 420K, 650³ = 270M → 100M rows is height 4
```

The difference between height 3 and 4 is **just 1 I/O**. But the real problem with UUIDs is that **a page split happens on every INSERT**. That destroys performance regardless of height.

---

## 2. Page split: the heart of INSERT performance

### What is a page split?

It is the process of **splitting** a page when a new record has to be inserted into a page that is already full.

```mermaid
sequenceDiagram
    participant App as Application
    participant BP as Buffer Pool
    participant Disk as Disk

    Note over BP: Page A: 95% Full<br/>[1, 2, 3, ..., 100]

    App->>BP: INSERT id=50.5
    Note over BP: Not enough space!

    BP->>BP: Page split starts
    Note over BP: 1. Allocate new Page B
    Note over BP: 2. Move half of Page A to Page B
    Note over BP: 3. Insert the new record
    Note over BP: 4. Add a Page B pointer to the parent node

    BP->>Disk: Write Page A
    BP->>Disk: Write Page B
    BP->>Disk: Write parent page

    Note over Disk: 3x the I/O!
```

**Cost of a page split:**

| Operation | Disk I/O | Memory work |
|------|-----------|------------|
| Normal INSERT | 0~1 | Modify 1 page |
| Page split | **3 or more** | Modify 3+ pages, memory copy |

### Sequential vs random insert

According to the **MySQL official documentation**:

> When new records are inserted into an InnoDB clustered index, InnoDB tries to leave **1/16 (6.25%)** of the page free for future insertions and updates of the index records.
>
> - **Sequential inserts**: page fill factor of **15/16 (93.75%)**
> - **Random inserts**: page fill factor of **1/2 ~ 15/16 (50% ~ 93.75%)**

```mermaid
graph TB
    subgraph SEQ["Sequential Insert - Auto Increment"]
        direction LR
        S1["Page 1<br/>93% Full"]
        S2["Page 2<br/>93% Full"]
        S3["Page 3<br/>Writing..."]
        S1 --> S2 --> S3
    end

    subgraph RND["Random Insert - UUID v4"]
        direction LR
        R1["Page 1<br/>50% Full"]
        R2["Page 2<br/>35% Full"]
        R3["Page 3<br/>45% Full"]
    end
```

**Why are random inserts less space-efficient?**

UUID v4 is completely random:

```
550e8400-e29b-41d4-a716-446655440000
6ba7b810-9dad-11d1-80b4-00c04fd430c8
3f2504e0-4f89-11d3-9a0c-0305e82c3301
```

When these values are sorted, a new one can land **anywhere**. As a result:

1. **Every page is "hot"**: any page can be the one being modified
2. **Frequent page splits**: inserting into a page that is already 50% full → immediate split
3. **Buffer Pool contention**: every page has to be kept in memory

### Measured data: UUID v4 vs auto increment

Excerpted from [the benchmark on MySQL.rjweb.org](https://mysql.rjweb.org/doc.php/uuid):

```
Test environment: 100M INSERTs
Buffer Pool: 1GB (smaller than the total index size)

Auto Increment:
- INSERT/sec: 8,000+
- Page splits: ~1,000
- Disk utilization: 93%

UUID v4:
- INSERT/sec: 400 (20x slower!)
- Page splits: ~50,000 (50x more!)
- Disk utilization: 50%
```

**Key insight**: the moment the index grows larger than the Buffer Pool, UUID performance falls off a cliff. Because access is random, **almost every INSERT causes disk I/O**.

> ⚠️ **Critical Threshold**
>
> - Index size < Buffer Pool: the UUID problem is **hidden**
> - Index size > Buffer Pool: **the UUID disaster begins**
>
> This is the real reason things "get slower as data piles up".

---

## 3. The real problems with a UUID PK

### Problem 1: twice the storage

| PK type | Storage size | For 100M rows |
|---------|----------|-----------|
| BIGINT | 8 bytes | 800 MB |
| BINARY(16) | 16 bytes | 1.6 GB |
| VARCHAR(36) | 37 bytes | **3.7 GB** |

**Effect on secondary indexes:**

Every secondary index includes the PK:

```sql
-- With a UUID PK
CREATE INDEX idx_shop ON reviews (shop_id);
-- Actually stored: shop_id(36) + PK(36) = 72 bytes per entry

-- With a BIGINT PK
-- Actually stored: shop_id(36) + PK(8) = 44 bytes per entry
-- 38% less space!
```

### Problem 2: the B+tree may get taller

As the PK gets larger, fewer entries fit in each page:

```
BIGINT PK:
- Internal Entry: 8 + 6 = 14 bytes
- Fan-out: ~1,000
- 1B rows → Height 3

UUID (BINARY 16) PK:
- Internal Entry: 16 + 6 = 22 bytes
- Fan-out: ~680
- 1B rows → Height 4 (1 extra I/O!)
```

### Problem 3: worse cache efficiency

```mermaid
graph LR
    subgraph AUTO["Auto Increment - Hot Spot at Right Edge"]
        A1["Page 1<br/>Cold"]
        A2["Page 2<br/>Cold"]
        A3["..."]
        A4["Page 1000<br/>HOT"]
        A1 --- A2 --- A3 --- A4
    end

    subgraph UUID["UUID v4 - everything is hot"]
        U1["Page 1<br/>Hot"]
        U2["Page 2<br/>Hot"]
        U3["..."]
        U4["Page 1000<br/>Hot"]
        U1 --- U2 --- U3 --- U4
    end
```

**Auto increment**:
- Only the newest page is hot → easy to keep in the Buffer Pool
- Old data is cold → evicting it has little effect

**UUID v4**:
- Every page is hot → heavier Buffer Pool contention
- Evicting any page leads to disk I/O

### Problem 4: the change buffer can't help

InnoDB's **change buffer** improves performance by buffering random writes to secondary indexes. But **the clustered index (PK) does not use the change buffer!**

```sql
-- When the change buffer is used
✅ Usable:
   - INSERT/UPDATE/DELETE on non-unique secondary indexes
   - When the page is not in the Buffer Pool

❌ Not usable:
   - Unique indexes (duplicate check required)
   - Clustered Index (PK) ← this is where UUIDs live!
   - Full-text indexes
```

```mermaid
graph LR
    subgraph SEC["Secondary Index INSERT"]
        direction TB
        S1[INSERT] --> S2{Page in<br/>Buffer Pool?}
        S2 -->|No| S3[Record in<br/>Change Buffer]
        S2 -->|Yes| S4[Modify directly]
        S3 -.->|"Merge later"| S4
    end

    subgraph CLU["Clustered Index INSERT"]
        direction TB
        C1[INSERT] --> C2[Always processed immediately]
        C2 --> C3[Page split possible]
    end

    SEC ~~~ CLU
```

**Practical impact**: random INSERTs on a UUID PK **cannot be solved by the change buffer**. That is why a UUID is more damaging as the PK than in a secondary index.

### Problem 5: write amplification

A UUID v4 PK doesn't just lower INSERT performance; it causes an explosion in the amount of **physical disk writes**.

```mermaid
graph TB
    subgraph "Auto Increment PK"
        A1["1 INSERT"] --> A2["1~2 Page Write"]
        A2 --> A3["Clustered: 1 page"]
        A2 --> A4["Secondary 1: 1 page"]
        A2 --> A5["Secondary 2: 1 page"]
        AT["Total: 3 pages"]
    end

    subgraph "UUID v4 PK + Page Split"
        U1["1 INSERT"] --> U2["9+ Page Write!"]
        U2 --> U3["Clustered: 3 pages<br/>(Split)"]
        U2 --> U4["Secondary 1: 3 pages"]
        U2 --> U5["Secondary 2: 3 pages"]
        UT["Total: 9+ pages - 3x!"]
    end
```

**Calculating the write amplification factor (WAF):**

| Scenario | Logical write | Physical write | WAF |
|---------|-----------|-----------|-----|
| Auto increment, 2 secondary | 1 row | ~3 pages | 3x |
| UUID v4, 2 secondary | 1 row | ~9 pages | **9x** |
| UUID v4, 5 secondary | 1 row | ~18 pages | **18x** |

**Effect on SSD lifetime:**

```
Total writes for 100M INSERTs:
- Auto Increment: 100M × 3 × 16KB = 4.8TB
- UUID v4 (5 Secondary): 100M × 18 × 16KB = 28.8TB

→ UUID v4 shortens SSD life by 6x!
```

---

## 4. Composite indexes: why does column order matter?

Optimizing the PK alone isn't enough. In tables with three or more secondary indexes, **mistakes in composite index design** can become an even bigger bottleneck.

### Leftmost prefix rule

A composite index is used **only in order, starting from the left**.

```sql
CREATE INDEX idx_composite ON orders (
  customer_id,   -- Column 1
  order_date,    -- Column 2
  status         -- Column 3
);
```

**Index usage patterns:**

| WHERE condition | Index used | Columns used |
|------------|-----------|--------------|
| `customer_id = 1` | ✅ | customer_id |
| `customer_id = 1 AND order_date = '2024-01-01'` | ✅ | customer_id, order_date |
| `customer_id = 1 AND order_date = '...' AND status = 'DONE'` | ✅ | All |
| `order_date = '2024-01-01'` | ❌ | **None** |
| `status = 'DONE'` | ❌ | **None** |
| `customer_id = 1 AND status = 'DONE'` | ⚠️ | customer_id only |

### Visualizing how the B+tree stores it

A composite index is sorted by **the concatenated column values**:

```mermaid
graph TB
    subgraph "idx_composite sort order"
        R1["(1, 2024-01-01, DONE)"]
        R2["(1, 2024-01-02, PENDING)"]
        R3["(1, 2024-01-03, DONE)"]
        R4["(2, 2024-01-01, PENDING)"]
        R5["(2, 2024-01-01, SHIPPED)"]
    end

    R1 --> R2 --> R3 --> R4 --> R5
```

**Key point**: searching for `customer_id = 1` hits a contiguous region. But searching only for `status = 'DONE'` requires a **full scan**.

### The range condition trap

```sql
-- Index: (last_name, first_name, birthday)

SELECT * FROM users
WHERE last_name = 'Kim'           -- Equality ✅
  AND first_name BETWEEN 'A' AND 'M'  -- Range ⚠️
  AND birthday = '1990-01-01';    -- index can't be used ❌
```

**Once MySQL hits a range condition, it doesn't use the index for the columns after it.**

```
Index used: last_name, first_name
Index not used: birthday

You can check this with key_len in EXPLAIN:
- last_name VARCHAR(50): 200 bytes (utf8mb4)
- first_name VARCHAR(50): 200 bytes
- key_len = 400 (birthday not included)
```

### Strategy for the best column order

**Principles:**
1. Put **columns with equality conditions first**
2. Put **high-cardinality columns first** (the ones with good selectivity)
3. Put **range/ORDER BY columns last**

```sql
-- ❌ Inefficient: range comes first
CREATE INDEX idx_bad ON orders (order_date, customer_id, status);

-- ✅ Efficient: equality first, range last
CREATE INDEX idx_good ON orders (customer_id, status, order_date);
```

### Covering index: removing table access

A **covering index** includes every column the query needs, so the query is handled by the index alone, **without touching the table**.

```sql
-- Non-Covering Index
CREATE INDEX idx_customer ON orders (customer_id);

SELECT customer_id, order_date, total_amount
FROM orders
WHERE customer_id = 100;

-- Execution:
-- 1. Find the PK in idx_customer
-- 2. Access the table by PK (random I/O!)
-- 3. Read order_date, total_amount
```

```sql
-- Covering Index
CREATE INDEX idx_covering ON orders (
  customer_id,
  order_date,
  total_amount
);

-- Execution:
-- 1. Scan only idx_covering → done!
-- EXPLAIN shows "Using index"
```

**Performance difference:**

| Scenario | Non-Covering | Covering | Improvement |
|---------|-------------|----------|------|
| Fetch 10,000 rows | 5s (HDD) | 50ms | **100x** |
| Fetch 10,000 rows | 500ms (SSD) | 50ms | **10x** |

---

## 5. Alternatives: time-sortable IDs

### UUIDv7 (2024 standard)

A **time-sortable UUID** standardized as IETF RFC 9562 in May 2024.

```
UUIDv7 structure (128 bits):
┌──────────────────────────────────────────────────┐
│ unix_ts_ms (48 bits)                             │ → sortable by time!
├──────────────────────────────────────────────────┤
│ ver(4) │ rand_a (12 bits)                        │
├──────────────────────────────────────────────────┤
│ var(2) │ rand_b (62 bits)                        │
└──────────────────────────────────────────────────┘
```

**UUIDv4 vs UUIDv7:**

```
UUIDv4 (fully random):
550e8400-e29b-41d4-a716-446655440000
6ba7b810-9dad-11d1-80b4-00c04fd430c8
3f2504e0-4f89-11d3-9a0c-0305e82c3301
→ completely shuffled when sorted

UUIDv7 (time-based):
018d3f3c-8c84-7890-abcd-123456789012  ← 2024-01-01 10:00:00
018d3f3c-9a12-7234-ef01-234567890123  ← 2024-01-01 10:00:01
018d3f3c-a7b3-7456-1234-345678901234  ← 2024-01-01 10:00:02
→ stays in time order!
```

### ULID (Universally Unique Lexicographically Sortable Identifier)

```
ULID structure:
 01AN4Z07BY      79KA1307SR9X4MV3
├──────────┤    ├────────────────┤
 Timestamp        Randomness
  48 bits          80 bits

Characteristics:
- Crockford's Base32 encoding (excludes I, L, O, U)
- Sortable as a string too
- 26 characters (shorter than a UUID's 36)
```

### Twitter Snowflake ID

A **64-bit** distributed ID generation scheme developed at Twitter (now X).

```
Snowflake ID structure (64 bits):
┌─────────────────────────────────────────────────────────────────┐
│ 0 │ Timestamp (41 bits)     │ DC(5) │ Worker(5) │ Seq(12)      │
└─────────────────────────────────────────────────────────────────┘

- Timestamp: milliseconds (usable for 69 years)
- Datacenter ID: 32 datacenters
- Worker ID: 32 machines per datacenter
- Sequence: 4,096 IDs per millisecond

→ 4,096,000 IDs per second (per machine)
```

### Performance comparison

```mermaid
graph LR
    subgraph "INSERT performance comparison - 100M rows"
        A[Auto Increment<br/>TPS: 8,000<br/>baseline]
        B[UUIDv7<br/>TPS: 6,000<br/>-25%]
        C[ULID<br/>TPS: 6,500<br/>-19%]
        D[UUIDv4<br/>TPS: 400<br/>-95%!]
    end
```

| ID type | Size | INSERT TPS | Page fill | Characteristics |
|---------|------|-----------|-----------|------|
| Auto Increment | 8 bytes | 8,000 | 93% | Best on a single DB |
| Snowflake | 8 bytes | 7,500 | 90% | Best for distributed setups |
| ULID | 16 bytes | 6,500 | 85% | Sortable as a string |
| UUIDv7 | 16 bytes | 6,000 | 80% | When UUID compatibility is needed |
| UUIDv4 | 16 bytes | **400** | **50%** | ❌ Do not use |

---

## 6. ID strategies at global companies

### Instagram: generating IDs in a sharded environment

Instagram uses its own ID generation strategy in a sharded PostgreSQL environment.

```sql
-- Instagram ID structure (64 bits)
-- 41 bits: Timestamp
-- 13 bits: Shard ID (supports 8,192 shards)
-- 10 bits: Auto-increment (1,024 IDs per millisecond)

CREATE OR REPLACE FUNCTION next_id(OUT result bigint) AS $$
DECLARE
  our_epoch bigint := 1314220021721;
  seq_id bigint;
  now_millis bigint;
  shard_id int := 5;  -- current shard ID
BEGIN
  SELECT nextval('table_id_seq') % 1024 INTO seq_id;
  SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) INTO now_millis;
  result := (now_millis - our_epoch) << 23;
  result := result | (shard_id << 10);
  result := result | seq_id;
END;
$$ LANGUAGE PLPGSQL;
```

**Advantages:**
- No ZooKeeper needed (the shard ID is already fixed)
- Uses only existing PostgreSQL features
- Sortable by time

### Flickr: ticket server

Flickr uses a very simple but effective centralized ID generator.

```sql
-- Ticket Server 1 (odd)
SET auto_increment_increment = 2;
SET auto_increment_offset = 1;  -- 1, 3, 5, 7...

-- Ticket Server 2 (even)
SET auto_increment_increment = 2;
SET auto_increment_offset = 2;  -- 2, 4, 6, 8...

-- Request an ID
REPLACE INTO Tickets64 (stub) VALUES ('a');
SELECT LAST_INSERT_ID();
```

**Running in production for more than 18 years since 2006** - a Flickr engineer has said it is "not elegant, but works surprisingly well".

### Shopify: composite primary key

Shopify uses a **composite primary key** in its multi-tenant environment.

```sql
-- Before: shop_id as a foreign key
CREATE TABLE orders (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  shop_id BIGINT,
  ...
);

-- After: shop_id included in the PK
CREATE TABLE orders (
  shop_id BIGINT,
  id BIGINT AUTO_INCREMENT,
  PRIMARY KEY (shop_id, id),
  ...
);
```

**Effect:**
- Data for the same shop is physically adjacent
- A natural partition key for sharding
- Better JOIN performance
- **5~6x better query performance**

```sql
-- Before: repeated Index Seek → Key Lookup
SELECT * FROM orders WHERE shop_id = 123 ORDER BY id DESC LIMIT 50;
-- Logical Reads: 1,250
-- Time: 45ms

-- After: a single Index Scan
-- Logical Reads: 50
-- Time: 8ms (5.6x better)
```

> "Data that is accessed together should be stored together."
> — Shopify Engineering

### Stripe: prefixed object IDs

Stripe uses a **prefix** that identifies the object type:

```
ch_1A2B3C4D5E6F7G8H  → Charge
cus_1A2B3C4D5E6F7G8H → Customer
pi_1A2B3C4D5E6F7G8H  → Payment Intent
evt_1A2B3C4D5E6F7G8H → Event (includes a time-based component)
```

**Characteristics:**
- The object type can be identified from the ID alone
- Easier debugging
- Allows up to 255 characters (room to grow)

### Korean company cases

#### Woowa Brothers (Baemin): sharding strategy

Baemin uses two sharding strategies depending on the workload.

**Modular sharding** (real-time delivery tracking):
```java
// Suited to data with a 24-hour TTL
int shardId = userId % NUM_SHARDS;
```
- Pro: data is spread evenly
- Con: data must be redistributed when shards are added

**Range sharding** (order history):
```java
// Suited to data that keeps growing
if (userId < 1_000_000) return shard1;
else if (userId < 2_000_000) return shard2;
```
- Pro: no redistribution when adding shards (just add a new range)
- Con: hot shards can occur

#### Kakao: zero-downtime shard redistribution with ADT

Solving the limits of the existing sharding approach with ADT (Asynchronous Data Transfer):

```
TableCrawlHandler: existing data → INSERT IGNORE
BinlogHandler: real-time changes → REPLACE/DELETE

Running both at once allows a zero-downtime migration
```

**Verification strategy:**
- Compare SELECTs by PK range while running in production
- Run a full comparison as well when 100% confidence is required

---

## 7. Practical tuning guide

### Setting innodb_fill_factor

Decides how full pages are filled when an index is built.

```sql
-- Default: 100 (100%)
SHOW VARIABLES LIKE 'innodb_fill_factor';

-- INSERT-heavy workloads
SET GLOBAL innodb_fill_factor = 80;
-- Effect: 20% free space → fewer page splits
-- Downside: 25% more disk usage
```

### Setting MERGE_THRESHOLD

The threshold that triggers a page merge.

```sql
-- Default: 50 (try to merge when below 50%)
-- Table-level setting
CREATE TABLE orders (
  ...
) ENGINE=InnoDB COMMENT='MERGE_THRESHOLD=40';

-- Index-level setting
CREATE INDEX idx_name ON orders (name)
  COMMENT='MERGE_THRESHOLD=35';
```

**The merge-split cycle problem:**
- A page drops to 49% → merge
- A new INSERT splits it again
- Repeat...

**Fix**: lower `MERGE_THRESHOLD` so merges are less aggressive

### Monitoring page splits

```sql
-- Check the page split counters
SELECT NAME, COUNT
FROM INFORMATION_SCHEMA.INNODB_METRICS
WHERE NAME IN (
  'index_page_splits',
  'index_page_merge_attempts',
  'index_page_merge_successful'
);

-- Calculate page splits per hour
SELECT
  @prev := COUNT as current,
  @delta := COUNT - @prev as delta
FROM INFORMATION_SCHEMA.INNODB_METRICS
WHERE NAME = 'index_page_splits';

-- Recommended: 1,000 or fewer per hour
```

### When to rebuild an index

**Trigger conditions:**
1. 10,000 or more page splits per hour
2. The actual table size is 2x or more of what you expected
3. The response time of the same query has grown 2x or more

```sql
-- Online rebuild (MySQL 5.6+)
ALTER TABLE orders ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;

-- Or use pt-online-schema-change (no service downtime)
pt-online-schema-change \
  --alter "ENGINE=InnoDB" \
  D=mydb,t=orders \
  --execute
```

---

## 8. Our solution

### Before: UUID v4

```sql
CREATE TABLE reviews (
  id VARCHAR(36) PRIMARY KEY,  -- UUID v4
  shop_id VARCHAR(36),
  ...
);
```

**Problems:**
- INSERT TPS: 200 (20% of the target)
- Page fill: 50%
- Disk usage: 2x what was expected

### After: ULID + BINARY

```sql
CREATE TABLE reviews (
  id BINARY(16) PRIMARY KEY,  -- ULID → converted to binary
  shop_id BINARY(16),
  ...
);

-- Generate the ULID in the application, then convert it to binary
-- TypeScript example
import { ulid } from 'ulid';

const id = ulid();  // "01ARZ3NDEKTSV4RRFFQ69G5FAV"
const binary = Buffer.from(decodeULID(id));  // 16 bytes
```

### Results

| Metric | Before | After | Improvement |
|------|--------|-------|------|
| INSERT TPS | 200 | 3,500 | **17.5x** |
| Page Fill Rate | 50% | 85% | +35%p |
| Disk usage | 20GB | 12GB | **40% less** |
| P99 Latency | 850ms | 45ms | **19x** |

---

## 9. Diagnosing your DB in 3 minutes

Diagnostic queries you can run right now.

### Step 1: check table sizes

```sql
-- Size per table
SELECT
  table_name,
  table_rows,
  ROUND(data_length / 1024 / 1024, 2) AS data_mb,
  ROUND(index_length / 1024 / 1024, 2) AS index_mb,
  ROUND((data_length + index_length) / 1024 / 1024, 2) AS total_mb
FROM information_schema.tables
WHERE table_schema = DATABASE()
ORDER BY total_mb DESC
LIMIT 10;
```

### Step 2: average size per row

```sql
-- If the row size is 2x or more of what you expect, suspect page splits
SELECT
  table_name,
  ROUND(data_length / table_rows, 2) AS avg_row_size,
  CASE
    WHEN data_length / table_rows > 500 THEN '⚠️ check size'
    ELSE '✅ OK'
  END AS status
FROM information_schema.tables
WHERE table_schema = DATABASE()
  AND table_rows > 0
ORDER BY avg_row_size DESC;
```

### Step 3: page split status

```sql
-- Check the page split counters
SELECT
  NAME,
  COUNT,
  CASE
    WHEN NAME = 'index_page_splits' AND COUNT > 10000 THEN '⚠️ too many splits'
    ELSE '✅ OK'
  END AS status
FROM INFORMATION_SCHEMA.INNODB_METRICS
WHERE NAME IN (
  'index_page_splits',
  'index_page_merge_attempts',
  'index_page_merge_successful'
);
```

### Step 4: Buffer Pool vs index size

```sql
-- Buffer Pool size
SELECT VARIABLE_VALUE / 1024 / 1024 / 1024 AS buffer_pool_gb
FROM performance_schema.global_variables
WHERE VARIABLE_NAME = 'innodb_buffer_pool_size';

-- Total index size
SELECT ROUND(SUM(index_length) / 1024 / 1024 / 1024, 2) AS total_index_gb
FROM information_schema.tables
WHERE table_schema = DATABASE();

-- Result: if index_gb > buffer_pool_gb, you are at risk of the UUID disaster!
```

> 💡 **Action Items**
>
> After running the queries above:
> - [ ] Find tables whose PK type is VARCHAR(36)
> - [ ] List tables with more than 10,000 page splits
> - [ ] Consider growing the Buffer Pool if it is smaller than the index size
> - [ ] Plan a UUID v4 → ULID/UUIDv7 migration

---

## Wrapping up

Let's go back to the question from the start.

> "Why did INSERTs get slower as data piled up?"

Now we can answer:

1. **The randomness of UUID v4** spread inserts across the whole B+tree
2. **An explosion of page splits** tripled the I/O
3. **Buffer Pool contention** sent disk access soaring
4. **50% page fill** wasted space

**Core principles:**

| Situation | Recommended ID type |
|------|-------------|
| Single DB, best performance | Auto Increment (BIGINT) |
| Distributed system, 64-bit | Snowflake ID |
| UUID compatibility needed | UUIDv7 |
| String sorting needed | ULID |
| **Never** | **UUIDv4** |

In the next post, I'll cover **MySQL query optimization: a complete analysis of the execution plan**. Even for the same query, how you read the EXPLAIN output can make a 10x or greater difference in performance.

---

## References

### MySQL official documentation
- [MySQL 8.0 Reference Manual - The Physical Structure of an InnoDB Index](https://dev.mysql.com/doc/refman/8.4/en/innodb-physical-structure.html)
- [MySQL 8.0 Reference Manual - Sorted Index Builds](https://dev.mysql.com/doc/refman/8.4/en/sorted-index-builds.html)
- [MySQL 8.0 Reference Manual - Multiple-Column Indexes](https://dev.mysql.com/doc/en/multiple-column-indexes.html)
- [MySQL 8.0 Reference Manual - Configuring the Merge Threshold](https://dev.mysql.com/doc/refman/8.0/en/index-page-merge-threshold.html)
- [MySQL Worklog - InnoDB: make fill factor settable](https://dev.mysql.com/worklog/task/?id=6747)

### Engineering blogs
- [Jeremy Cole - B+Tree index structures in InnoDB](https://blog.jcole.us/2013/01/10/btree-index-structures-in-innodb/)
- [PlanetScale - The Problem with Using a UUID Primary Key in MySQL](https://planetscale.com/blog/the-problem-with-using-a-uuid-primary-key-in-mysql)
- [PlanetScale - B-trees and database indexes](https://planetscale.com/blog/btrees-and-database-indexes)
- [PlanetScale - Composite indexes](https://planetscale.com/learn/courses/mysql-for-developers/indexes/composite-indexes)
- [MySQL.rjweb.org - UUID Performance Breakthrough](https://mysql.rjweb.org/doc.php/uuid)

### Distributed ID generation strategies
- [Instagram Engineering - Sharding & IDs at Instagram](https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c)
- [Flickr Engineering - Ticket Servers: Distributed Unique Primary Keys on the Cheap](https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/)
- [Shopify Engineering - How to Introduce Composite Primary Keys in Rails](https://shopify.engineering/how-to-introduce-composite-primary-keys-in-rails)
- [Stripe - Object IDs Gist](https://gist.github.com/fnky/76f533366f75cf75802c8052b577e2a5)

### Korean company engineering blogs
- [Woowa Brothers - Sharding for distributed DB processing (Korean)](https://woowabros.github.io/experience/2020/07/06/db-sharding.html)
- [Kakao - ADT in practice: redistributing MySQL shard data (Korean)](https://tech.kakao.com/2016/07/01/adt-mysql-shard-rebalancing/)

### UUID/ULID standards
- [IETF RFC 9562 - UUIDv7 Specification](https://www.rfc-editor.org/rfc/rfc9562.html)
- [ULID Specification](https://github.com/ulid/spec)
- [Twitter Snowflake - GitHub Archive](https://github.com/twitter-archive/snowflake)

### Performance analysis
- [Vlad Mihalcea - Clustered Index](https://vladmihalcea.com/clustered-index/)
- [Percona - MySQL InnoDB Sorted Index Builds](https://www.percona.com/blog/mysql-innodb-sorted-index-builds/)
- [MinervaDB - How InnoDB Fill Factor Affects MySQL Performance](https://minervadb.xyz/how-innodb-fill-factor-affect-mysql-performance/)
