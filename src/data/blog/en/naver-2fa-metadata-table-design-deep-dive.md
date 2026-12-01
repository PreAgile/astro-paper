---
author: Myeonsoo Kim
pubDatetime: 2026-01-22T10:00:00Z
title: "Designing a 2FA Metadata Table for Company N: From BIGINT vs UUID to Troubleshooting TypeORM GENERATED Columns"
featured: true
draft: false
translationKey: naver-2fa-metadata-table-design-deep-dive
tags:
  - database-design
  - mysql
  - typeorm
  - backend
description: "A record of designing a metadata table to track the 2FA state of platform accounts: choosing the PK type, designing the UNIQUE KEY, applying optimistic locking, and resolving the conflict between TypeORM and MySQL GENERATED columns."
---

## Table of Contents

## Executive Summary

While running a service integrated with Company N's platform, a requirement came up to track the state of users with 2FA (two-factor authentication). Adding columns to the existing general-purpose `platform_accounts` table had its limits, so I designed a separate metadata table.

This post records the design decisions I ran into along the way:

- **BIGINT vs UUID**: the trade-off in choosing a PK type (from the B-Tree page split angle)
- **UNIQUE KEY design**: the conflict between soft delete and guaranteeing uniqueness
- **Optimistic lock**: choosing a concurrency control strategy
- **GENERATED columns**: a hidden conflict between TypeORM and MySQL

**In the end**, I adopted a hybrid PK pattern (internal BIGINT + external UUID) and solved the GENERATED column problem with TypeORM's `insert: false` option. That said, it's hard to call this the right answer. It was simply a reasonable choice for our team size (3 people) and traffic level.

---

## 1. Background: why a separate table was needed

### 1.1 Limits of the existing system

Our system had a `platform_accounts` table that managed accounts across several platforms:

```typescript
// Existing general-purpose table
interface PlatformAccount {
  userId: string;
  platformId: string;      // platform account ID
  platform: string;        // 'BAEMIN', 'CPEATS', 'YOGIYO', ...
  accessToken: string;
  isLoggedIn: boolean;
}
```

But integrating Company N's platform caused a problem. Unlike the other platforms, Company N had many **2FA (two-factor authentication)** users, and this information had to be tracked:

```typescript
// Authentication metadata returned by the Company N scraper
interface NaverAuthMetadata {
  is2FAUser: boolean;           // whether the user has 2FA
  sessionReused: boolean;       // whether the session was reused
  loginWith2FA: boolean | null; // whether 2FA was used for this login
}
```

### 1.2 Problems with extending the general-purpose table

At first I thought simply: "Can't I just add a few columns to the existing table?"

```typescript
// BAD: the sparse table problem
interface PlatformAccount {
  userId: string;
  platformId: string;
  platform: string;

  // Company N only (NULL for other platforms)
  naverIs2FAUser?: boolean;
  naverSessionReused?: boolean;
  naverLastLoginWith2FA?: boolean;

  // more platform-specific fields to be added later...
}
```

Problems with this approach:

1. **Sparse table**: the Company N-only fields are NULL in most rows
2. **SRP violation**: one table carries too many responsibilities
3. **Migration hell**: ALTER TABLE again for every new platform
4. **Query complexity**: per-platform branching is needed

### 1.3 Deriving the requirements

After discussing it with the CS team, I settled on these requirements:

| Requirement | Business value | Technical challenge |
|---------|-------------|-----------|
| **Track 2FA state** | Fewer errors by predicting session stability | Handling concurrent updates |
| **Optimize CS lookups** | Faster responses to customer inquiries | Index strategy |
| **Support soft delete** | Data can be recovered | UNIQUE constraint conflicts |

---

## 2. Design decision 1: choosing the PK type

### 2.1 The BIGINT vs UUID trade-off

The first thing to decide was the PK type. Our team weighed two options:

| | BIGINT AUTO_INCREMENT | UUID (CHAR(36)) |
|------|----------------------|-----------------|
| Size | 8 bytes | 36 bytes |
| INSERT performance | Sequential inserts (fast) | Random inserts (30~50% slower) |
| Distributed environment | Collisions possible | No collisions |
| Predictability | `/users/123` (vulnerable) | `/users/550e8400-...` (safe) |

Looking only at the size difference (8 vs 36 bytes), it doesn't seem like a big deal. But from the angle of **B-Tree page splits**, it's a different story.

### 2.2 Understanding B-Tree page splits

InnoDB stores data in 16KB **pages**. The PK is managed as a B-Tree index, and this is where the difference between sequential and random inserts becomes stark.

**AUTO_INCREMENT (sequential inserts):**

```
Insert id = 7:
┌────────────────────────────────┐
│ Page 1: [1, 2, 3, 4, 5, 6, 7]  │ ← appended at the end
└────────────────────────────────┘

When the page is full:
┌────────────────────────────────┐
│ Page 1: [1, 2, 3, 4, 5, 6, 7]  │ ← stays as is
└────────────────────────────────┘
┌────────────────────────────────┐
│ Page 2: [8]                    │ ← appended sequentially to a new page
└────────────────────────────────┘
```

**UUID (random inserts) - a page split happens:**

```
Insert new UUID: 250e... (between 222... and 333...)
Problem: the page is full → page split!

BEFORE:
┌────────────────────────────────────────┐
│ [111..., 222..., 333..., 444..., ...]  │ ← full
└────────────────────────────────────────┘

AFTER:
┌───────────────────────┐ ┌───────────────────────┐
│ [111..., 222..., 250..]│ │ [333..., 444..., ...] │
└───────────────────────┘ └───────────────────────┘
        ↑ only half used           ↑ newly created
```

When a page split happens:
1. A new page is allocated (disk space)
2. Half of the existing page is copied to the new page
3. Both pages **waste 50% of their space**
4. This cost is paid on every INSERT

### 2.3 Adopting a hybrid pattern

In the end we chose a **hybrid pattern**:

```sql
CREATE TABLE platform_account_naver_metadata (
  -- Internal PK: optimized for performance
  id BIGINT PRIMARY KEY AUTO_INCREMENT,

  -- External reference: UUID from the users table
  user_id CHAR(36) NOT NULL,

  -- Company N account ID (may be in email format)
  platform_id VARCHAR(255) NOT NULL,

  -- ... remaining columns
);
```

**Why:**

1. **Internal PK is BIGINT**: 8 bytes is efficient for JOINs and FK references
2. **user_id stays a UUID**: consistent with the existing users table
3. **platform_id is VARCHAR(255)**: a Company N account may be in email format

```typescript
// TypeORM Entity
@Entity('platform_account_naver_metadata')
export class PlatformAccountNaverMetadata {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: number;  // used internally only

  @Column({ type: 'char', length: 36 })
  userId: string;  // for external references
}
```

### 2.4 Trade-offs

| Decision | Pros | Cons |
|------|------|------|
| Internal PK: BIGINT | Sequential inserts, optimal for B-Tree | Worse in distributed environments |
| External reference: UUID | Compatible with the existing system | - |
| Hybrid | Combines the strengths of both | More complexity |

---

## 3. Design decision 2: UNIQUE KEY and soft delete

### 3.1 The first design I tried

I needed a UNIQUE KEY to enforce the business rule "the same user cannot register the same Company N ID twice". At the same time, soft delete had to be supported.

At first I designed it like this:

```sql
-- BAD: the first design I tried
UNIQUE KEY uk_user_platform_status (user_id, platform_id, account_status)
```

The intent was to "exclude deleted records (account_status = 'DELETED') from the uniqueness check".

### 3.2 The limits of conditional UNIQUE in MySQL

But MySQL has nothing like PostgreSQL's **partial index**:

```sql
-- Possible in PostgreSQL
CREATE UNIQUE INDEX uk_active
ON metadata (user_id, platform_id)
WHERE deleted_at IS NULL;  -- conditional uniqueness

-- Not possible in MySQL!
```

A MySQL UNIQUE KEY applies to **every row**. So the design above ran into a problem:

```
Scenario: user A deletes account X and then registers it again

1. Insert (user_A, platform_X, ACTIVE) → OK
2. Soft delete → (user_A, platform_X, DELETED)
3. Try to register again → (user_A, platform_X, ACTIVE)
   → ❌ UNIQUE conflict! (account_status differs, but same user_id + platform_id)
```

### 3.3 Final design: handling it in the application

In the end, I simplified the UNIQUE KEY and decided to handle re-registration in the application:

```sql
-- Final design
UNIQUE KEY uk_user_platform_active (user_id, platform_id(191))
```

> **191-character prefix**: In MySQL InnoDB with UTF8MB4, the maximum index key size is 767 bytes. VARCHAR(255) with UTF8MB4 (4 bytes) becomes 1020 bytes, which exceeds it. 191 × 4 = 764 bytes fits within the limit.

```typescript
// On re-registration: restore the soft-deleted record or create a new one
async reactivateOrCreate(
  userId: string,
  platformId: string
): Promise<PlatformAccountNaverMetadata> {
  // Also look up soft-deleted records
  const deleted = await this.repo.findOne({
    where: { userId, platformId },
    withDeleted: true,
  });

  if (deleted) {
    // Restore
    deleted.deletedAt = null;
    deleted.is2faUser = false;  // reset state
    return await this.repo.save(deleted);
  }

  // Create new
  return await this.repo.save(
    this.repo.create({ userId, platformId })
  );
}
```

### 3.4 Trade-offs

| Decision | Pros | Cons |
|------|------|------|
| Simple UNIQUE KEY | Clear constraint | Conflicts possible on re-registration |
| App-level handling | Flexible logic | No DB-level guarantee |
| TypeORM withDeleted | Soft-deleted rows can be queried | Must always be specified explicitly |

---

## 4. Design decision 3: optimistic lock

### 4.1 Why concurrency control was needed

2FA metadata is updated in several situations:

```
Case 1: login succeeds → update is2faUser, lastLoginWith2fa
Case 2: review collection → update sessionReused
Case 3: an error occurs → update last2faCheckedAt
```

What if the same user works in several tabs at once? Or a batch job overlaps with a real-time request?

```
Request A (login)         Request B (review collection)
─────────────────────────────────────────────
SELECT (is2faUser: false)
                          SELECT (is2faUser: false)
is2faUser = true
                          sessionReused = true
UPDATE
                          UPDATE  ← overwrites request A's change!
```

### 4.2 Pessimistic vs optimistic lock

There are two approaches to concurrency control:

| | Pessimistic Lock | Optimistic Lock |
|------|------------------|-----------------|
| Assumption | Conflicts are frequent | Conflicts are rare |
| Method | Acquire a lock on read | Check the version on save |
| Waiting | Wait until the lock is released | None |
| Deadlock | Possible | None |

```typescript
// Pessimistic Lock
const metadata = await repo.findOne({
  where: { id: 1 },
  lock: { mode: 'pessimistic_write' }  // SELECT ... FOR UPDATE
});
// Other transactions wait when they access this row
```

### 4.3 Why I chose optimistic locking

Looking at our situation:

1. **Low chance of conflict**: the probability that the same user operates the same account concurrently is < 1%
2. **Reads dominate**: lookups outnumber updates by more than 10x
3. **Cost of waiting on locks**: a pessimistic lock becomes a bottleneck under concurrent requests

So I chose optimistic locking:

```typescript
@Entity('platform_account_naver_metadata')
export class PlatformAccountNaverMetadata {
  @VersionColumn()
  version: number;  // add a version column
}
```

```sql
-- UPDATE query TypeORM generates automatically
UPDATE platform_account_naver_metadata
SET is_2fa_user = true, version = 2
WHERE id = 1 AND version = 1;
--              ^^^^^^^^^^^^^ version check!
```

### 4.4 Retry logic on conflict

When a conflict occurs under optimistic locking, an `OptimisticLockVersionMismatchError` is thrown. I implemented retry logic to handle it:

```typescript
async updateMetadataWithRetry(
  userId: string,
  platformId: string,
  updateFn: (metadata: PlatformAccountNaverMetadata) => void,
  maxRetries = 3
): Promise<PlatformAccountNaverMetadata> {
  let retries = 0;

  while (retries < maxRetries) {
    try {
      // 1. Fetch the latest data
      const metadata = await this.repo.findOne({
        where: { userId, platformId }
      });

      // 2. Apply the update
      updateFn(metadata);

      // 3. Save (version check)
      return await this.repo.save(metadata);

    } catch (error) {
      if (error instanceof OptimisticLockVersionMismatchError) {
        retries++;
        // Exponential backoff: 100ms, 200ms, 300ms
        await sleep(100 * retries);
        continue;
      }
      throw error;
    }
  }

  throw new Error('Max retries exceeded');
}
```

### 4.5 Trade-offs

| Decision | Pros | Cons |
|------|------|------|
| Optimistic lock | No deadlocks, no waiting | Retries needed on conflict |
| @VersionColumn | Handled automatically by TypeORM | A version column must be added |
| Retry logic | Recovers from conflicts | More code complexity |

---

## 5. Design decision 4: GENERATED columns and the TypeORM conflict

### 5.1 created_date as the partition key

I decided to partition the operation log table (`naver_operation_logs`). (This is covered in detail in [Part 2](/en/posts/mysql-partitioning-small-table-deep-dive).)

I wanted to use `created_date` (a DATE type) as the partition key, but computing it in the application every time was a hassle. So I decided to use a MySQL **GENERATED column**:

```sql
-- compute created_date automatically from created_at
created_date DATE NOT NULL
  GENERATED ALWAYS AS (DATE(created_at)) STORED
```

`GENERATED ALWAYS AS ... STORED` is computed and stored automatically on INSERT/UPDATE.

### 5.2 Trying to set the value directly from TypeORM

At first I wrote the TypeORM entity without thinking much:

```typescript
// BAD: the entity I first wrote
@Entity('naver_operation_logs')
export class NaverOperationLog {
  @PrimaryColumn({ type: 'date' })
  createdDate: Date;

  @CreateDateColumn()
  createdAt: Date;
}
```

And used it like this in the service:

```typescript
// BAD: setting a value directly on a GENERATED column
const log = new NaverOperationLog();
log.createdDate = new Date();  // ← the problem!
log.createdAt = new Date();
await this.repo.save(log);
```

### 5.3 The error

Running it produces this error:

```
Error: The value specified for generated column 'created_date'
in table 'naver_operation_logs' is not allowed.
```

A `GENERATED ALWAYS` column **cannot be set directly**. Only the value MySQL computes automatically is allowed.

### 5.4 The fix: the insert/update false options

In TypeORM, the `insert: false` and `update: false` options exclude a column from INSERT/UPDATE queries:

```typescript
// GOOD: correct setup for a GENERATED column
@Entity('naver_operation_logs')
export class NaverOperationLog {
  @PrimaryColumn({
    type: 'date',
    insert: false,  // excluded on INSERT
    update: false,  // excluded on UPDATE
  })
  createdDate: Date;

  @CreateDateColumn()
  createdAt: Date;
}
```

Now `created_date` is excluded from the queries TypeORM generates:

```sql
-- query generated by TypeORM
INSERT INTO naver_operation_logs (created_at, ...)
VALUES ('2026-01-22 10:00:00', ...);
-- created_date is computed automatically by MySQL: '2026-01-22'
```

### 5.5 Reading the value

It's excluded from INSERT/UPDATE, but the value can still be read normally on SELECT:

```typescript
const log = await this.repo.findOne({ where: { id: 1 } });
console.log(log.createdDate);  // '2026-01-22' (automatically computed value)
```

### 5.6 Trade-offs

| Decision | Pros | Cons |
|------|------|------|
| GENERATED column | Guarantees data consistency | Needs TypeORM configuration |
| insert/update false | Clean fix | Confusing if not documented |

---

## 6. Index strategy

### 6.1 Analyzing CS lookup patterns

I analyzed the lookup patterns the CS team uses most:

```sql
-- Pattern 1: look up a specific user's Company N accounts
SELECT * FROM platform_account_naver_metadata
WHERE user_id = ? AND deleted_at IS NULL;

-- Pattern 2: search by Company N ID
SELECT * FROM platform_account_naver_metadata
WHERE platform_id = ?;

-- Pattern 3: look up 2FA users only
SELECT * FROM platform_account_naver_metadata
WHERE is_2fa_user = true AND last_2fa_checked_at > ?;
```

### 6.2 Designing a covering index

I built a **covering index** by including the frequently queried columns in the index:

```sql
-- Covering index optimized for CS lookups
INDEX idx_user_platform_covering (
  user_id,
  platform_id(191),
  is_2fa_user,
  last_2fa_checked_at,
  deleted_at
)
```

A covering index is an index that **contains every column the query needs**, so the result can be returned from the index alone without touching the table data.

```sql
-- This query is handled by the index alone, without table access
SELECT user_id, is_2fa_user, last_2fa_checked_at
FROM platform_account_naver_metadata
WHERE user_id = ? AND deleted_at IS NULL;
```

```sql
-- Check with EXPLAIN
EXPLAIN SELECT ...
-- Extra: Using index  ← covering index in use!
```

### 6.3 The 191-character prefix index issue

I applied a prefix index to `platform_id`, but TypeORM's `@Index` decorator doesn't support a prefix length:

```typescript
// BAD: TypeORM doesn't support prefix length
@Index('uk_user_platform', ['userId', 'platformId'], { unique: true })
// Generated DDL: ... platform_id VARCHAR(255) ...
// Error: Index column size too large
```

The fix is to use **raw SQL in the migration**:

```typescript
// migration file
export class CreateNaverMetadataTable1706000000000
  implements MigrationInterface {

  async up(queryRunner: QueryRunner): Promise<void> {
    // Create the table
    await queryRunner.query(`
      CREATE TABLE platform_account_naver_metadata (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        user_id CHAR(36) NOT NULL,
        platform_id VARCHAR(255) NOT NULL,
        ...
      )
    `);

    // Prefix index via raw SQL
    await queryRunner.query(`
      CREATE UNIQUE INDEX uk_user_platform_active
      ON platform_account_naver_metadata (user_id, platform_id(191))
    `);
  }
}
```

### 6.4 Trade-offs

| Decision | Pros | Cons |
|------|------|------|
| Covering index | Eliminates random I/O | Overhead on INSERT |
| Prefix index | Stays within the index size limit | Uniqueness not guaranteed past 191 characters |
| Raw SQL migration | Works around TypeORM's limits | Must be maintained by hand |

---

## 7. A review metadata extension table

### 7.1 Requirements

Company N reviews had special information that other platforms don't have:

| Field | Description |
|------|------|
| review_type | RECEIPT (receipt), BOOKING (takeout), PICKUP (pickup) |
| visit_count | Number of visits |
| keywords | Voted keywords (JSON array) |
| booking_detail | Order information (JSON) |

Instead of modifying the existing `reviews` table, I decided to create a separate metadata table.

### 7.2 JSON column vs normalization

I weighed how to store `keywords` and `booking_detail`:

**Option 1: normalization (separate table)**
```sql
CREATE TABLE review_keywords (
  id BIGINT PRIMARY KEY,
  review_id VARCHAR(36),
  keyword VARCHAR(50)
);
```

**Option 2: JSON column**
```sql
CREATE TABLE review_metadata (
  keywords JSON,          -- ['Delicious', 'Friendly']
  booking_detail JSON     -- { "menu": "...", "price": 15000 }
);
```

### 7.3 Why I chose JSON columns

1. **Query pattern**: keywords are almost never queried individually
2. **Data structure**: booking_detail is complex and variable
3. **Performance**: the JSON type is optimized in MySQL 8.0
4. **Extensibility**: additional per-platform fields can go into extra_data later

```typescript
@Entity('review_metadata')
export class ReviewMetadata {
  @Column({ type: 'json', nullable: true })
  keywords?: string[];  // TypeORM serializes/deserializes automatically

  @Column({ type: 'json', nullable: true })
  bookingDetail?: BookingDetail;

  @Column({ type: 'json', nullable: true })
  extraData?: Record<string, unknown>;  // for future extension
}
```

### 7.4 Trade-offs

| Decision | Pros | Cons |
|------|------|------|
| JSON column | Flexible schema | More query complexity |
| extra_data | Easy to extend for platforms | Weak type safety |
| Separate table | Protects the existing schema | Needs a JOIN |

---

## 8. Conclusion and retrospective

### 8.1 Final schema

```sql
CREATE TABLE platform_account_naver_metadata (
  id BIGINT PRIMARY KEY AUTO_INCREMENT,
  user_id CHAR(36) NOT NULL,
  platform_id VARCHAR(255) NOT NULL,

  is_2fa_user BOOLEAN DEFAULT FALSE,
  last_login_with_2fa BOOLEAN NULL,
  session_reused BOOLEAN DEFAULT FALSE,
  last_2fa_checked_at TIMESTAMP NULL,

  deleted_at TIMESTAMP NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  UNIQUE KEY uk_user_platform_active (user_id, platform_id(191)),
  INDEX idx_user_platform_covering (user_id, platform_id(191), is_2fa_user, last_2fa_checked_at, deleted_at)
);
```

### 8.2 What we gave up

Every design decision has trade-offs. What we gave up:

| What we gave up | Why |
|----------|------|
| A single identifier (UUID only) | Chose the hybrid pattern for B-Tree efficiency |
| DB-level conditional UNIQUE | Handled at the app level because of MySQL's constraints |
| Automatic conflict resolution | Optimistic locking needs retry logic |
| Uniqueness past 191 characters | Prefix index constraint (no practical problem) |

### 8.3 What I'd do differently next time

1. **Learn TypeORM's constraints up front**: investigate ORM limits such as GENERATED columns and prefix indexes first
2. **EXPLAIN is mandatory when designing indexes**: verify the effect of a covering index in advance
3. **Make the soft delete strategy explicit**: consider the re-registration scenario from the start

---

## References

- [MySQL 8.0 Reference Manual - InnoDB Index Types](https://dev.mysql.com/doc/refman/8.0/en/innodb-index-types.html)
- [TypeORM - Entity Column Types](https://typeorm.io/entities#column-types)
- [High Performance MySQL 4th Edition](https://www.oreilly.com/library/view/high-performance-mysql/9781492080503/)

---

**Coming next**: [Why I partitioned even a small table: 300x faster archiving with DROP PARTITION instead of DELETE](/en/posts/mysql-partitioning-small-table-deep-dive) covers the partitioning strategy for the log table and automating archiving with a Redis distributed lock.
