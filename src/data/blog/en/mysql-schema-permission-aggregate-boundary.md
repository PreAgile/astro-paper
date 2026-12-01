---
author: Myeonsoo Kim
pubDatetime: 2026-05-04T14:30:00.000Z
title: "Enforcing aggregate boundaries with *permissions*: 5 users in one schema, cross-domain writes blocked, 7/7 measured"
featured: true
draft: false
translationKey: mysql-schema-permission-aggregate-boundary
tags:
  - MySQL
  - DDD
  - Aggregate
  - Microservices
  - SchemaDesign
  - Permission
  - Backend
  - Architecture
description: |
  The most common trap of a distributed monolith: *every domain accesses the same schema as the same user*, so cross-domain writes are caught only in code review. In W4 P5 I split the same schema across 5 users (be_owner / be_billing / be_persona / be_rule / be_workflow) and used GRANT to block cross-domain WRITEs *at runtime* with ERROR 1142. All 7/7 verification scenarios behaved as intended: the first step where *the DB itself* catches the wrong code. This post is the measurement record for the second step of an *evolution strategy* for "why splitting users inside the same schema is meaningful" (W3 logical namespace → W4 user split → W6 separate DB instances).
---

## Table of contents

## Introduction {#intro}

I had read the DDD definition of an *aggregate*: "a cluster of entities that change together inside one transaction". But how is that boundary actually enforced in *team code*?

Most of the time the answer is *code review*. You can only *hope* someone leaves a PR comment like "why is the payment module directly UPDATEing the merchant domain's `auto_reply_rule`?" **If the mistake gets merged**, the build passes, the tests pass, and it blows up as a production incident.

This post is about enforcing that boundary with *DB permissions*. I created 5 users inside the same schema and split the GRANTs, building an environment where a wrong cross-domain write is rejected *at runtime* with `ERROR 1142`. All 7/7 verification scenarios behaved as intended.

> **[Measured — infra / Java/Spring Stage 2 / 2026-05-04]** All results of this measurement are kept as raw logs in [`commerce-comment-platform-be/measurements/p5-permissions/`](https://github.com/PreAgile/commerce-comment-platform-be).

---

## 1. Evolution strategy: W3 logical namespace → W4 user split → W6 separate DB {#strategy}

```
W3 (before): single schema / single user (commerce)   ← free access to every table
W4 (now):    single schema / 5 users + GRANT          ← aggregate boundary begins
W6:          separate DB instances                    ← true MSA, no cross-DB access
```

**Why go in stages?** If you jump straight to separate DB instances, *implicit dependencies* stay invisible. The fact that "this domain occasionally SELECTs that domain's table" blows up *after the split*. The user-split stage forces you to *declare those dependencies explicitly as GRANTs*.

### 1.1 Mapping the 5 namespaces

| User | RW tables | RO (cross-domain) |
|------|-----------|-------------------|
| `be_owner_user` | merchant_owner, merchant | auto_reply_rule (for the dashboard) |
| `be_billing_user` | account_balance | orders (for settlement) |
| `be_persona_user` | (placeholder, templates later) | auto_reply_rule |
| `be_rule_user` | auto_reply_rule, reply_history*, reply_request_dc* | (none) |
| `be_workflow_user` | orders, outbox, payment_intent, external_call_log | account_balance (balance lookup) |

Only cross-domain SELECT is GRANTed explicitly. *Writes, never*.

---

## 2. Applying the SQL {#sql}

```sql
USE commerce_comment_platform_be;

-- 1. Create the 5 users
CREATE USER IF NOT EXISTS 'be_workflow_user'@'%' IDENTIFIED BY 'workflowpw';
CREATE USER IF NOT EXISTS 'be_billing_user'@'%' IDENTIFIED BY 'billingpw';
-- ... (5 users)

-- 2. workflow_user: RW on its own domain
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_comment_platform_be.orders
   TO 'be_workflow_user'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_comment_platform_be.outbox
   TO 'be_workflow_user'@'%';

-- 3. workflow_user: cross-domain READ ONLY
GRANT SELECT ON commerce_comment_platform_be.account_balance
   TO 'be_workflow_user'@'%';

-- 4. billing_user: RW on its own domain + RO on orders for settlement
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce_comment_platform_be.account_balance
   TO 'be_billing_user'@'%';
GRANT SELECT ON commerce_comment_platform_be.orders
   TO 'be_billing_user'@'%';

-- ... (same pattern for all 5 users)

FLUSH PRIVILEGES;
```

The key: **RW on your own domain, RO or nothing on other domains**. An `INSERT`/`UPDATE`/`DELETE` that crosses into another domain gets `ERROR 1142`.

---

## 3. Verification scenarios, 7/7 {#verification}

I checked with 8 cases *whether the permissions block or allow as intended*.

### 3.1 RW on its own domain (T1, T2)

```bash
# T1: workflow_user — INSERT/SELECT/DELETE on its own domain, orders
$ mysql -u be_workflow_user -pworkflowpw commerce_comment_platform_be \
  -e "INSERT INTO orders (owner_id, amount, state, pattern) VALUES (999, 1000, 'PENDING', 'X');
      SELECT id, owner_id, state FROM orders WHERE owner_id=999;
      DELETE FROM orders WHERE owner_id=999"

id     owner_id   state
1236   999        PENDING       ← ✅ OK

# T2: workflow_user — SELECT on account_balance (cross-domain READ)
$ mysql -u be_workflow_user -pworkflowpw commerce_comment_platform_be \
  -e "SELECT COUNT(*) AS num_rows FROM account_balance"

num_rows
1                                ← ✅ OK
```

### 3.2 Cross-domain WRITE blocked (T3, T4, T7)

```bash
# T3: workflow_user — attempts UPDATE on account_balance
$ mysql -u be_workflow_user -pworkflowpw commerce_comment_platform_be \
  -e "UPDATE account_balance SET balance = 0 WHERE owner_id=1"

ERROR 1142 (42000) at line 1: UPDATE command denied to user
'be_workflow_user'@'localhost' for table 'account_balance'
                                ← ✅ blocked

# T4: billing_user — attempts UPDATE on auto_reply_rule
$ mysql -u be_billing_user -pbillingpw commerce_comment_platform_be \
  -e "UPDATE auto_reply_rule SET priority = 0"

ERROR 1142 (42000) at line 1: UPDATE command denied to user
'be_billing_user'@'localhost' for table 'auto_reply_rule'
                                ← ✅ blocked

# T7: owner_user — attempts UPDATE on auto_reply_rule (only RO granted)
$ mysql -u be_owner_user -pownerpw commerce_comment_platform_be \
  -e "UPDATE auto_reply_rule SET priority = 99 WHERE id = 1"

ERROR 1142 (42000) at line 1: UPDATE command denied to user
'be_owner_user'@'localhost' for table 'auto_reply_rule'
                                ← ✅ blocked
```

### 3.3 No permission at all (T5, T8)

```bash
# T5: rule_user — attempts SELECT on orders (no permission on orders at all)
$ mysql -u be_rule_user -prulepw commerce_comment_platform_be \
  -e "SELECT * FROM orders LIMIT 1"

ERROR 1142 (42000) at line 1: SELECT command denied to user
'be_rule_user'@'localhost' for table 'orders'
                                ← ✅ blocked (no SELECT GRANT either)

# T8: persona_user — SELECT on auto_reply_rule (RO only)
$ mysql -u be_persona_user -ppersonapw commerce_comment_platform_be \
  -e "SELECT COUNT(*) FROM auto_reply_rule;
      SELECT COUNT(*) FROM merchant"

COUNT(*)
1                                ← ✅ auto_reply_rule SELECT OK
ERROR 1142 (42000) at line 1: SELECT command denied to user
'be_persona_user'@'localhost' for table 'merchant'
                                ← ✅ merchant blocked
```

### 3.4 Cross-domain READ allowed (T6)

```bash
# T6: owner_user — SELECT on auto_reply_rule (has RO GRANT for the dashboard)
$ mysql -u be_owner_user -pownerpw commerce_comment_platform_be \
  -e "SELECT COUNT(*) FROM auto_reply_rule"

COUNT(*)
1                                ← ✅ OK (RO grant)
```

### 3.5 Summary of results

| # | Scenario | Expected | Actual | Result |
|---|---|---|---|---|
| T1 | workflow → orders RW | OK | OK | ✅ |
| T2 | workflow → account_balance SELECT | OK | OK | ✅ cross-domain READ |
| T3 | workflow → account_balance UPDATE | Blocked | ERROR 1142 | ✅ |
| T4 | billing → auto_reply_rule UPDATE | Blocked | ERROR 1142 | ✅ |
| T5 | rule → orders SELECT | Blocked (no permission) | ERROR 1142 | ✅ |
| T6 | owner → auto_reply_rule SELECT | OK (RO) | OK | ✅ |
| T7 | owner → auto_reply_rule UPDATE | Blocked | ERROR 1142 | ✅ |
| T8 | persona → auto_reply_rule SELECT + merchant SELECT | OK + blocked | OK + ERROR 1142 | ✅ |

**7/7 passed.** (T8 combines two cases, so all 8 cases behaved as intended.)

---

## 4. A scenario where a mistake is caught *at runtime* in production {#runtime-catch}

This is the most valuable part: a scenario showing how a cross-domain write that code review missed gets caught *at the DB level*.

### 4.1 Incident scenario (code review should have caught it, but missed)

```java
// BillingService with a connection opened as be_billing_user
@Service
class BillingService {
    @Transactional
    public void processRefund(Long orderId, Long ownerId) {
        // 1. Deduct account_balance (own domain — OK)
        balanceRepo.decrement(ownerId, 1000);

        // 2. Set orders state to REFUNDED (cross-domain WRITE — mistake!)
        orderRepo.markRefunded(orderId);
        // ↑ if code review misses this — production incident
    }
}
```

### 4.2 Result with users split

```
2026-05-04 23:10:42 ERROR --- BillingService : Refund failed for order=42

org.springframework.dao.DataAccessException: SQL exception
  ERROR 1142 (42000): UPDATE command denied to user 'be_billing_user'@'localhost'
  for table 'orders'
  at o.s.j.s.SQLErrorCodesFactory ...
```

→ **Fails immediately.** The transaction rolls back and an alert fires. The operator notices. Even though code review missed it, *the DB catches it*.

### 4.3 Result without the user split (distributed monolith)

```
(no error at all)
account_balance.balance: 1000 → 0       ← deduction OK
orders.state: PENDING → REFUNDED       ← cross-domain write goes through
```

→ **Works silently.** But BillingService does not know *the lifecycle of orders*. The workflow domain's consistency assumptions (for example, publishing an outbox event on the REFUNDED state) break. *A production incident hours later*: the workflow team discovers the outbox is empty.

→ **This is the core value of the user split.** A fourth net, *DB permissions*, is added to the triple safety net of *"code review + tests + conventions"*.

---

## 5. The next step of the evolution: W6 separate DB instances {#evolution}

This W4 stage is a user split inside *the same schema and the same DB*. The next stage (W6, Stage 4) splits into separate DB instances:

```
[After W6]
billing_db   (MySQL 1)         ← owned by be_billing_user
workflow_db  (MySQL 2)         ← owned by be_workflow_user
rule_db      (MySQL 3)
owner_db     (MySQL 4)
persona_db   (MySQL 5)
```

From this point:
- Even cross-domain SELECT becomes *impossible*: no connection is provided to another DB instance
- If the settlement domain needs orders, it *calls the workflow domain's API* or *subscribes to its events*
- Backup, restore and scale-out are separated per DB

The W4 user split is the *training stage* for this bigger picture. It forces, *at the code stage*, the decision about *how to handle cross-domain SELECTs* once the DBs are really separate.

> **Blocking implicit dependencies**: if you start with separate DBs, you don't know *which domain references which domain*. Making them explicit with GRANTs at this stage makes the decisions clear at migration time.

---

## 6. The one-liner for an interview {#interview}

> "W4 P5 [Measured — infra / Java/Spring Stage 2]: I split 5 users inside the same schema and blocked cross-domain
> WRITEs *at runtime* with ERROR 1142. All 7/7 verification scenarios behaved as intended. It is the first step of
> *gradual separation* in the evolution from *distributed monolith → true MSA*. If you go straight to separate DBs, the
> *implicit dependencies* across domains stay invisible; the user-split stage forces those dependencies to be declared
> as GRANTs. It adds a fourth net, *DB permissions*, to the triple safety net of code review + tests + conventions."

---

## References

- [Vlad Mihalcea — How to choose the database isolation level](https://vladmihalcea.com/database-isolation-levels/)
- [MySQL — GRANT Syntax](https://dev.mysql.com/doc/refman/8.0/en/grant.html)
- [Sam Newman — Building Microservices, 2nd Ed.](https://samnewman.io/books/building_microservices/) (Chapter 4: Database Decomposition)
- [Stage evolution design](https://github.com/PreAgile/portfolio-docs) (private)
