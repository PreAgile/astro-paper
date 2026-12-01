---
author: Myeonsoo Kim
pubDatetime: 2026-01-22T11:00:00Z
title: "Why I partitioned a small table: 300x faster archiving with DROP PARTITION instead of DELETE"
featured: true
draft: false
translationKey: mysql-partitioning-small-table-deep-dive
tags:
  - database-design
  - mysql
  - partitioning
  - performance
description: "How I decided to partition a 2.5GB, 3-million-row log table. Why the DELETE pattern, not the data size, should decide whether to partition, and how I automated partition management across multiple instances with a Redis distributed lock."
---

## Table of Contents

## Executive Summary

While designing the operation log table for the Company N platform, I made a counterintuitive decision. **I partitioned a table that is only 2.5GB.**

The common advice is to consider partitioning at 10GB or more, or 10 million rows or more. So why partition a 2.5GB table?

This post records how I got to that decision:

- **Revisiting the partitioning criteria**: the **DELETE pattern** is what matters, not the data size
- **DELETE vs DROP PARTITION**: 15 minutes vs 3 seconds, a 300x difference
- **Forced composite PK**: a hidden constraint of MySQL partitioning
- **Redis distributed lock**: automating partition management across multiple instances

**As a result**, the periodic delete job for the 30-day retention policy went from 15 minutes to 3 seconds, and the deadlocks went away.

---

## 1. Background: requirements for the log table

### 1.1 What the operation log is for (customer support)

Alongside the Company N 2FA metadata I designed in the [previous post](/en/posts/naver-2fa-metadata-table-design-deep-dive), I needed a log table that records every Company N API operation.

```typescript
// Information we need to record
interface NaverOperationLog {
  userId: string;
  platformId: string;
  operationType: 'CHECK_LOGIN' | 'GET_STORES' | 'GET_REVIEWS' | 'ADD_REPLY' | ...;
  operationStatus: 'SUCCESS' | 'FAILED' | 'TIMEOUT';

  // 2FA state snapshot
  is2faUser: boolean;
  sessionReused: boolean;

  // Error information
  errorCode?: string;
  errorMessage?: string;

  // For CS lookups
  shopId?: string;
  reviewId?: string;
  responseTimeMs?: number;

  createdAt: Date;
}
```

What the CS team asked for:
- "Please check why this user got an error"
- "Show me the last 30 days of operation history"
- "Find the review operation logs for this store"

### 1.2 Estimating the data size

| Item | Estimate | Basis |
|------|---------|----------|
| Daily INSERTs | ~100,000 rows | 1,000 accounts × 100 operations/day |
| 30-day total | ~3,000,000 rows | 100,000 rows × 30 days |
| Size per row | ~500 bytes | Average including JSON column |
| 30-day table size | ~1.5 GB | 3M × 500 bytes |
| Including indexes | ~2.5 GB | Table × 1.7 |

**2.5GB**. Far below the usual partitioning threshold (10GB+).

---

## 2. First attempt: a DELETE batch

### 2.1 The usual approach

At first I kept it simple: "Just delete data older than 30 days with a CRON job."

```typescript
// BAD: the DELETE batch I tried first
@Cron('0 2 * * *')  // every day at 2 a.m.
async archiveOldLogs(): Promise<void> {
  const cutoffDate = subDays(new Date(), 30);

  await this.dataSource.query(`
    DELETE FROM naver_operation_logs
    WHERE created_at < ?
    LIMIT 100000
  `, [cutoffDate]);
}
```

### 2.2 Problems I found

It worked fine in the test environment. But once it was deployed to production and the first CRON run fired, things broke.

**Problem 1: table locked for 15+ minutes**

```
[2026-01-21 02:00:00] Starting delete batch...
[2026-01-21 02:15:23] Delete completed. Rows affected: 95,234
```

Deleting 100,000 rows took **15 minutes**. Meanwhile:

```sql
-- An INSERT that arrived at the same time
INSERT INTO naver_operation_logs (...) VALUES (...);
-- Lock wait timeout exceeded; try restarting transaction
```

**Problem 2: deadlocks**

```
Error: Deadlock found when trying to get lock;
try restarting transaction
```

DELETE and INSERT running at the same time produced deadlocks.

**Problem 3: binary log explosion**

DELETE is written to the binary log row by row:

```
# 100,000-row DELETE = 100,000 DELETE events
binlog.000042: 500MB
```

This led to replication lag and disk space problems.

### 2.3 Delete in chunks with LIMIT?

"What if we don't delete everything at once, but in chunks?"

```typescript
// Still BAD: chunking the delete doesn't fix the problem
async deleteInBatches(): Promise<void> {
  let deleted = 0;
  do {
    const result = await this.dataSource.query(`
      DELETE FROM naver_operation_logs
      WHERE created_at < ?
      LIMIT 1000
    `, [cutoffDate]);
    deleted = result.affectedRows;
    await sleep(100);  // leave a gap
  } while (deleted > 0);
}
```

Result:
- Total time: 15 minutes → 20 minutes (it got worse)
- Deadlocks: still happening
- Binary log: the same

It was not a real fix.

---

## 3. Revisiting the partitioning criteria

### 3.1 The usual thresholds

The common criteria for considering partitioning in MySQL:

| Metric | Threshold | Note |
|------|--------|------|
| Total table size | 10GB+ | Table scan cost rises sharply |
| Total row count | 10M+ rows | Index efficiency drops |
| Daily INSERTs | 100K+/day | Write load needs to be spread |

Our table: **2.5GB, 3 million rows**. Far below the thresholds.

### 3.2 The key realization: the DELETE pattern matters

But something is missing from those criteria:

> **If there is a periodic DELETE pattern, consider partitioning regardless of data size**

Our situation:
- ✅ Data must be deleted after 30 days (a periodic DELETE pattern)
- ✅ 100,000 rows must be deleted every day
- ❌ The data size is small

**Even when the data is small, partitioning is the answer if there is a periodic DELETE.**

### 3.3 Decision flowchart

```mermaid
flowchart TD
    A[Start table design] --> B{Periodic DELETE<br/>pattern?}
    B -->|Yes| C[Apply partitioning<br/>regardless of size]
    B -->|No| D{10GB+ or<br/>10M+ rows?}
    D -->|Yes| C
    D -->|No| E[Keep a single table]

    C --> F[Use DROP PARTITION]
    E --> G[Use a DELETE batch]
```

### 3.4 DELETE vs DROP PARTITION performance

| Operation | DELETE batch | DROP PARTITION | Difference |
|------|-------------|-------------|------|
| Time for 100K rows | 15+ min | **3 s** | **300x** |
| Table lock time | 15 min | 3 s (DDL only) | 300x |
| Binary log | 500MB+ | 1KB | 500,000x |
| Deadlock risk | **High** | **None** | - |
| Buffer pool pollution | High | None | - |
| Service impact | INSERTs blocked | None | - |

---

## 4. Design decision: daily RANGE partitioning

### 4.1 Comparing partitioning strategies

Partitioning strategies MySQL supports:

| Strategy | Description | Good fit |
|------|------|-------------|
| **RANGE** | Split by value range | Date/time-based data |
| HASH | Split by hash value | When even distribution is needed |
| LIST | Split by a list of values | Splitting ENUM-like values |
| KEY | MySQL computes the hash | Splitting on composite keys |

Characteristics of the log data:
1. Only INSERTs, in time order (almost no UPDATEs)
2. Old data is rarely read
3. **Must be deleted after a set period**
4. Reads focus on recent data

→ **Daily RANGE partitioning** is the best fit

### 4.2 Partitioning DDL

```sql
CREATE TABLE naver_operation_logs (
  id BIGINT AUTO_INCREMENT,
  user_id CHAR(36) NOT NULL,
  platform_id VARCHAR(255) NOT NULL,

  operation_type TINYINT NOT NULL,
  operation_status TINYINT NOT NULL,

  is_2fa_user BOOLEAN DEFAULT FALSE,
  session_reused BOOLEAN DEFAULT FALSE,

  error_code VARCHAR(30) NULL,
  error_message VARCHAR(500) NULL,

  shop_id VARCHAR(50) NULL,
  review_id VARCHAR(100) NULL,
  response_time_ms INT UNSIGNED NULL,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  created_date DATE NOT NULL GENERATED ALWAYS AS (DATE(created_at)) STORED,

  -- Composite PK (must include the partition key)
  PRIMARY KEY (id, created_date),

  -- Every index includes created_date
  INDEX idx_user_created (user_id, created_date, created_at),
  INDEX idx_platform_created (platform_id(191), created_date)

) ENGINE=InnoDB
  ROW_FORMAT=DYNAMIC

-- Daily RANGE partitioning
PARTITION BY RANGE (TO_DAYS(created_date)) (
  PARTITION p_20260120 VALUES LESS THAN (TO_DAYS('2026-01-21')),
  PARTITION p_20260121 VALUES LESS THAN (TO_DAYS('2026-01-22')),
  PARTITION p_20260122 VALUES LESS THAN (TO_DAYS('2026-01-23')),
  PARTITION p_future VALUES LESS THAN MAXVALUE
);
```

### 4.3 Partition pruning

Another benefit of partitioning is **partition pruning**. A query does not scan partitions it doesn't need:

```sql
-- Partition pruning happens
SELECT * FROM naver_operation_logs
WHERE created_date = '2026-01-21';
-- → only partition p_20260121 is scanned

-- No partition pruning (full scan)
SELECT * FROM naver_operation_logs
WHERE user_id = 'uuid-123';
-- → no created_date condition, so every partition is scanned
```

So I **included created_date in every index**:

```sql
-- GOOD: enables partition pruning
INDEX idx_user_created (user_id, created_date, created_at)

SELECT * FROM naver_operation_logs
WHERE user_id = 'uuid-123' AND created_date = '2026-01-21';
-- → index used + partition pruning = best performance
```

---

## 5. Design decision: a composite PK

### 5.1 A hidden constraint of MySQL partitioning

When I tried to apply partitioning, I got an error:

```sql
-- BAD: error
CREATE TABLE naver_operation_logs (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,  -- partition key not included!
  created_date DATE NOT NULL
) PARTITION BY RANGE (TO_DAYS(created_date));

-- Error: A PRIMARY KEY must include all columns
-- in the table's partitioning function
```

> **MySQL partitioning constraint**: the partition key must be part of every UNIQUE index (including the PK)

### 5.2 Why does this constraint exist?

```
Looking up "id = 123" in a partitioned table:

If the PK is only id:
└─ We don't know which partition holds id = 123
└─ Every partition has to be searched (inefficient)

If the PK is (id, created_date):
└─ The condition "id = 123 AND created_date = ?" is needed
└─ Or, looking up by id alone scans every partition (explicitly)
```

### 5.3 Adopting a composite PK

```sql
-- GOOD: solved with a composite PK
PRIMARY KEY (id, created_date)
```

In TypeORM:

```typescript
@Entity('naver_operation_logs')
export class NaverOperationLog {
  @PrimaryColumn({ type: 'bigint', generated: 'increment' })
  id: number;

  @PrimaryColumn({
    type: 'date',
    insert: false,  // GENERATED column, so excluded from INSERT
    update: false,
  })
  createdDate: Date;
}
```

### 5.4 AUTO_INCREMENT with a composite PK

"Does AUTO_INCREMENT work with a composite PK?"

In MySQL InnoDB it depends on the **innodb_autoinc_lock_mode** setting:

```sql
-- Default (MySQL 8.0): 2 (interleaved)
SHOW VARIABLES LIKE 'innodb_autoinc_lock_mode';
-- innodb_autoinc_lock_mode = 2

-- The first column of the composite PK must be the AUTO_INCREMENT column
PRIMARY KEY (id, created_date)  -- ✅ id comes first
PRIMARY KEY (created_date, id)  -- ❌ does not work
```

---

## 6. Design decision: dropping FK constraints

### 6.1 FK overhead

What happens if the log table has an FK?

```sql
-- With an FK
INSERT INTO naver_operation_logs (user_id, ...) VALUES ('uuid-123', ...);

-- What MySQL does internally:
-- 1. SELECT from users to check that user_id = 'uuid-123' exists
-- 2. If it exists, allow the INSERT
-- 3. In the process, take a shared lock on the users table
```

| Item | Impact |
|------|------|
| INSERT performance | Every INSERT reads the parent table (10-30% slower) |
| Lock contention | The child table waits when the parent changes |
| Partitioning constraint | Some partition operations are restricted with FKs |

### 6.2 Why I removed the FK from the log table

```
Characteristics of the log table:
1. Very frequent INSERTs (100K+/day)
2. Performance matters more than referential integrity
3. Logs must be kept even if the source data is deleted
4. user_id validity is already checked in an upper layer
```

```sql
-- Remove the FK
-- CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users(user_id)
-- remove the line above

-- Validate at the application level instead
async logOperation(userId: string, ...): Promise<void> {
  // At this point userId is already authenticated
  await this.logRepo.save(log);
}
```

---

## 7. Design decision: ROW_FORMAT

### 7.1 DYNAMIC vs COMPRESSED

| Format | Characteristic | INSERT performance | Storage |
|------|------|-------------|----------|
| **DYNAMIC** | Optimized for variable length | Fast | Baseline |
| **COMPRESSED** | zlib compression | 62% slower | 50% saved |

### 7.2 Separating the live table from the archive table

```sql
-- Live table: real-time INSERTs → DYNAMIC
CREATE TABLE naver_operation_logs (
  ...
) ROW_FORMAT=DYNAMIC;

-- Archive table: read-only → COMPRESSED
CREATE TABLE naver_operation_logs_archive (
  ...
) ROW_FORMAT=COMPRESSED
  KEY_BLOCK_SIZE=8;
```

**Why COMPRESSED should not be used for the live table:**

```
On every INSERT:
1. Compress the data (CPU)
2. Not enough space in the compressed block → block split
3. Compress again

→ INSERT performance drops 62%
```

---

## 8. Automating partition management

### 8.1 The problem with multiple instances

Three pods run on Kubernetes. If every pod has the same CRON:

```
Pod 1: @Cron('0 2 * * *') → tries to create partitions
Pod 2: @Cron('0 2 * * *') → tries to create partitions  ← duplicate!
Pod 3: @Cron('0 2 * * *') → tries to create partitions  ← duplicate!
```

Partition DDL is not idempotent:

```sql
-- Errors if it already exists
ALTER TABLE naver_operation_logs ADD PARTITION ...
-- Error: Duplicate partition name
```

### 8.2 Adding a Redis distributed lock

I implemented a distributed lock with Redis in NestJS:

```typescript
@Injectable()
export class NaverArchiveService {
  constructor(
    private readonly dataSource: DataSource,
    @Inject('REDIS') private readonly redis: Redis,
  ) {}

  @Cron('0 2 * * *', { timeZone: 'Asia/Seoul' })
  async managePartitions(): Promise<void> {
    const lockKey = 'naver:partition:management:lock';
    const lockValue = process.pid.toString();
    const lockTTL = 300;  // 5 minutes

    // 1. Try to acquire the distributed lock (SET NX EX)
    const acquired = await this.redis.set(
      lockKey,
      lockValue,
      'EX', lockTTL,
      'NX'  // set only if Not Exists
    );

    if (!acquired) {
      this.logger.warn('Partition management is running on another instance');
      return;
    }

    try {
      // 2. Partition management
      await this.createFuturePartitions(7);  // create 7 days ahead
      await this.archiveOldPartitions(35);   // archive after 35 days

    } finally {
      // 3. Safe lock release (Lua script)
      await this.releaseLock(lockKey, lockValue);
    }
  }

  private async releaseLock(key: string, value: string): Promise<void> {
    // Release only the lock we acquired (protects other instances' locks)
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;
    await this.redis.eval(script, 1, key, value);
  }
}
```

### 8.3 Distributed lock sequence diagram

```mermaid
sequenceDiagram
    participant Pod1
    participant Pod2
    participant Redis
    participant MySQL

    Pod1->>Redis: SET lock NX EX 300
    Redis-->>Pod1: OK (lock acquired)

    Pod2->>Redis: SET lock NX EX 300
    Redis-->>Pod2: nil (lock failed)

    Pod2->>Pod2: return (exit)

    Pod1->>MySQL: CREATE PARTITION
    MySQL-->>Pod1: OK

    Pod1->>MySQL: DROP PARTITION
    MySQL-->>Pod1: OK

    Pod1->>Redis: DEL lock (Lua)
    Redis-->>Pod1: 1 (released)
```

### 8.4 Creating and dropping partitions

```typescript
private async createFuturePartitions(daysAhead: number): Promise<void> {
  for (let i = 1; i <= daysAhead; i++) {
    const targetDate = addDays(new Date(), i);
    const partitionName = `p_${format(targetDate, 'yyyyMMdd')}`;

    // Check whether the partition exists
    const exists = await this.checkPartitionExists(partitionName);
    if (exists) continue;

    // Split p_future to create the new partition
    const nextDay = format(addDays(targetDate, 1), 'yyyy-MM-dd');
    await this.dataSource.query(`
      ALTER TABLE naver_operation_logs
      REORGANIZE PARTITION p_future INTO (
        PARTITION ${partitionName} VALUES LESS THAN (TO_DAYS('${nextDay}')),
        PARTITION p_future VALUES LESS THAN MAXVALUE
      )
    `);

    this.logger.log(`Partition ${partitionName} created`);
  }
}

private async archiveOldPartitions(daysOld: number): Promise<void> {
  const targetDate = subDays(new Date(), daysOld);
  const partitionName = `p_${format(targetDate, 'yyyyMMdd')}`;

  // Check whether the partition exists
  const exists = await this.checkPartitionExists(partitionName);
  if (!exists) {
    this.logger.warn(`Partition ${partitionName} does not exist`);
    return;
  }

  // 1. Copy into the archive table
  await this.dataSource.query(`
    INSERT INTO naver_operation_logs_archive
    SELECT *, NOW() as archived_at
    FROM naver_operation_logs PARTITION (${partitionName})
  `);

  // 2. DROP the partition (finishes immediately!)
  await this.dataSource.query(`
    ALTER TABLE naver_operation_logs DROP PARTITION ${partitionName}
  `);

  this.logger.log(`Partition ${partitionName} archived`);
}

private async checkPartitionExists(partitionName: string): Promise<boolean> {
  const result = await this.dataSource.query(`
    SELECT 1 FROM INFORMATION_SCHEMA.PARTITIONS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'naver_operation_logs'
      AND PARTITION_NAME = ?
  `, [partitionName]);

  return result.length > 0;
}
```

---

## 9. Performance comparison

### 9.1 DELETE batch vs DROP PARTITION

Measured in production:

| Metric | DELETE batch | DROP PARTITION | Improvement |
|------|-------------|-------------|--------|
| Time for 100K rows | 15 min | **3 s** | **300x** |
| Table lock time | 15 min | 3 s | 300x |
| Binary log | 500MB | 1KB | 500,000x |
| Deadlocks | Yes | **None** | - |
| CPU usage | 80% | 5% | 16x |
| Service impact | INSERT delays | None | - |

### 9.2 Effect of partition pruning

```sql
-- Before partition pruning (single table)
EXPLAIN SELECT * FROM naver_operation_logs
WHERE user_id = 'uuid' AND created_date = '2026-01-21';
-- rows: 3,000,000 (full scan)

-- After partition pruning
EXPLAIN SELECT * FROM naver_operation_logs
WHERE user_id = 'uuid' AND created_date = '2026-01-21';
-- partitions: p_20260121
-- rows: 100,000 (that partition only)
```

---

## 10. Designing the archive table

### 10.1 Archive strategy

```
Live table: kept 35 days
    ↓ (after 35 days)
Archive table: kept 1 year
    ↓ (after 1 year)
Deleted for good
```

### 10.2 Archive table DDL

```sql
CREATE TABLE naver_operation_logs_archive (
  -- Same columns as the live table
  id BIGINT NOT NULL,
  user_id CHAR(36) NOT NULL,
  -- ... omitted ...
  created_at TIMESTAMP NOT NULL,
  created_date DATE NOT NULL,

  -- Archive-only column
  archived_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  PRIMARY KEY (id, created_date),

  INDEX idx_user_created (user_id, created_date)

) ENGINE=InnoDB
  ROW_FORMAT=COMPRESSED  -- read-only, so compressed
  KEY_BLOCK_SIZE=8

-- Monthly partitioning (kept 1 year)
PARTITION BY RANGE (TO_DAYS(created_date)) (
  PARTITION p_archive_202601 VALUES LESS THAN (TO_DAYS('2026-02-01')),
  PARTITION p_archive_202602 VALUES LESS THAN (TO_DAYS('2026-03-01')),
  -- ...
  PARTITION p_archive_future VALUES LESS THAN MAXVALUE
);
```

### 10.3 Why COMPRESSED here

The archive table has:
- INSERT: one batch a day (not real time)
- UPDATE: none
- SELECT: rare (for audits)

→ **COMPRESSED** saves 50% of storage

---

## 11. Conclusion and retrospective

### 11.1 Key insight

> **The criterion for partitioning is the DELETE pattern, not the data size**

```
Check the data deletion pattern
├─ Periodic DELETE?
│   └─ ✅ Apply partitioning (regardless of size)
│
└─ No periodic DELETE?
    ├─ 10GB+ or 10M+ rows?
    │   └─ ✅ Apply partitioning
    └─ Below that?
        └─ ❌ Keep a single table
```

### 11.2 What I gave up

| Gave up | Why |
|----------|------|
| Single-column PK | Constraint that the PK must include the partition key |
| FK constraints | INSERT performance first |
| Simple infrastructure | Needs a Redis distributed lock |
| Immediate deletion | Archive first |

### 11.3 What I'd do differently next time

1. **Analyze the DELETE pattern from the start**: if there is a retention policy, consider partitioning
2. **Account for the distributed environment**: a distributed lock is required when a CRON runs on multiple instances
3. **Monitor partitions**: alert when data accumulates in the p_future partition

---

## References

- [MySQL 8.0 Reference Manual - Partitioning](https://dev.mysql.com/doc/refman/8.0/en/partitioning.html)
- [MySQL 8.0 Reference Manual - Partition Pruning](https://dev.mysql.com/doc/refman/8.0/en/partitioning-pruning.html)
- [Redis - Distributed Locks](https://redis.io/docs/manual/patterns/distributed-locks/)

---

**Previous post**: [Designing the Company N 2FA metadata table: from BIGINT vs UUID to troubleshooting TypeORM GENERATED columns](/en/posts/naver-2fa-metadata-table-design-deep-dive)
