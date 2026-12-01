---
author: Myeonsoo Kim
pubDatetime: 2026-07-31T05:30:00.000Z
title: "We Split the Data, but the Outage Was Still Shared: Multi-Tenant Isolation and Noisy Neighbors"
featured: true
draft: false
depth: deep-dive
translationKey: reputation-pool-multitenancy-noisy-neighbor
series: reputation-pool
seriesOrder: 3
tags:
  - Java
  - Architecture
  - SaaS
  - MultiTenancy
  - NoisyNeighbor
  - RateLimit
  - PostgreSQL
  - gRPC
  - Concurrency
  - ReputationPool
description: |
  How reputation-pool-cloud resolves an API key to a tenant and isolates each tenant's ResourcePool, PostgreSQL rows, and event stream. Keeping data from mixing was not enough. Every tenant shared one JVM's heap and throughput, so one tenant's resource explosion or request flood could take down the whole service. Based on the actual code and PRs, I cover the global memory budget, per-tenant token buckets, restore and delete accounting, and the single-instance limit that still remains.
---

## Table of contents

> **TL;DR**
>
> When I turned `reputation-pool-cloud` into a SaaS shared by several customers, the first problem I solved was data isolation. I resolved the API key to a tenant, routed requests to a per-tenant `ResourcePool`, and partitioned all PostgreSQL state by `pool_id`. Tenant B could no longer read or change the proxies, leases, or audit events that tenant A registered.
>
> But **keeping data from mixing and keeping failures from spreading turned out to be different problems**.
>
> Every pool shared one JVM's heap, CPU, and gRPC throughput. If A created hundreds of thousands of resources and reputation cells, it could kill the whole process with an OOM without ever touching B's data. If A sent thousands of requests per second, B's requests competed with them for the same threads and CPU. This was the noisy neighbor problem I ran into in this system.
>
> I split the response by resource axis as well.
>
> 1. **State isolation**: separate per-tenant pools, stored rows, events, and audit records.
> 2. **Memory protection**: cap the JVM-wide count of resources and cells with an incremental counter.
> 3. **Throughput protection**: cap request rate and momentary bursts with a per-tenant token bucket.
> 4. **Lifecycle accounting**: add restored state to the budget on restart, and return a tenant's usage when it is deleted.
>
> This design does not provide complete per-tenant performance guarantees. The tenant that uses the global memory budget first can exhaust all of it, and the current counter and token bucket are only accurate inside one JVM. Scaling out horizontally multiplies the effective limits by the number of instances, and the in-memory pool itself becomes split-brain.
>
> The outcome of this design is not "multi-tenancy is done". It is that **I listed what is per-tenant state and what is a shared resource, and attached a separate isolation contract to each shared resource**.

### Evidence card

| Item               | Evidence                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------- |
| What was verified  | tenant routing, pool/DB/event isolation, JVM memory budget, per-tenant request rate limit     |
| Main changes       | cloud PR #27, #75, #92, #94, #95, #150, #151                                                  |
| State isolation    | 2-tenant in-process gRPC + Testcontainers PostgreSQL                                          |
| Memory budget      | CAS unit tests, 200-thread contention, gRPC `RESOURCE_EXHAUSTED` slice test                   |
| Request rate       | 18 token bucket tests + tenant isolation, partial remaining tokens, 200-thread mutation check |
| Lifecycle          | usage counted on restore, budget returned after delete, state-transition CAS, per-tenant checkpoint failure isolation |
| Current deployment assumption | a single application instance, one JVM                                             |
| Not verified       | cross-instance budget and rate limit, distributed leases, guaranteed per-tenant throughput, complete control-plane RBAC |

---

## 0. The start: they couldn't see each other's data, but they could kill each other

First I need to explain what "tenant" means in this post.

`reputation-pool-cloud` is a SaaS that scores and lends out resources whose success rate changes, such as proxies, accounts, and sessions. Suppose company A and company B both use it. They use the same server program, but the proxies each company registers and their success and failure records must stay separate.

A **customer unit that shares one SaaS while keeping its own boundary of data and permissions**, like company A or company B here, is called a tenant. A structure where one service handles several tenants together is multi-tenancy.

The early cloud version had API keys that told tenants apart, but the actual decision engine used only one `ResourcePool`.

```text
tenant A ─┐
          ├─ one ResourcePool
tenant B ─┘
```

In this state, authenticating the tenant doesn't mean much. B's `acquire` could select a proxy that A registered, and if B learned A's lease token, it could try to renew it. It's like checking IDs at the door, and then letting everyone use the same lockers once they're inside.

So I split the pool and storage per tenant.

```text
tenant A ── ResourcePool A ── PostgreSQL rows(pool_id = A)
tenant B ── ResourcePool B ── PostgreSQL rows(pool_id = B)
```

Now A's requests call only A's pool, and checkpoints store only A's rows. When I got this far, I thought I had solved a large part of the isolation problem.

But the two pools were still inside the same JVM process.

```text
one JVM
├─ ResourcePool A ── 400,000 resources
├─ ResourcePool B ── 1,000 resources
└─ shared heap · CPU · gRPC thread · DB connection
```

Even if A's data never leaks into B's pool, if A takes the whole heap, the JVM can die with an `OutOfMemoryError`. If A sends too many requests, B waits for the same CPU and execution resources too. B did nothing wrong, but it gets slow or fails because of A's usage pattern.

This is a **noisy neighbor**. It's like a neighbor in the same building who never comes into your apartment but uses so much electricity and water that the whole building is affected.

This experience made me split isolation into two questions.

> Can tenant A be prevented from reading or changing tenant B's state?

> Can tenant A's usage be prevented from bringing down tenant B's availability?

The first is a security and data isolation problem. The second is a capacity and performance isolation problem. Solving only one of them does not complete the boundary of a multi-tenant SaaS.

<details>
<summary><b>How are multi-tenancy and noisy neighbors related?</b> (expand)</summary>

A multi-tenant system cuts cost and operational complexity by having several customers share resources such as the application, the database, CPU, and memory. Compared with giving every customer their own server and database, resource utilization is higher and there are fewer things to deploy.

In exchange, every shared resource carries two kinds of risk.

1. **Cross-tenant access**: one tenant accesses another tenant's data or functions.
2. **Resource contention**: one tenant's heavy usage affects another tenant's performance and availability.

AWS's SaaS tenant isolation documentation also describes both security boundaries and noisy neighbor handling as isolation problems. Microsoft's multitenant guidance likewise explains that on shared resources, one tenant's activity can degrade another tenant's performance.

Fully separating physical servers per tenant greatly reduces both risks, but increases cost and the number of things to operate. Sharing everything is efficient, but the application takes on more of the isolation responsibility.

`reputation-pool-cloud` currently uses a pooled model, where several tenants share one application and one PostgreSQL. So the tenant ID had to be the axis of every state access, and the shared heap and throughput needed separate limits.

</details>

---

## 1. How an API key becomes a tenant

The client sends `x-api-key` in the gRPC request metadata. Metadata is extra information sent separately from the request body, like an HTTP header.

The server's `ApiKeyAuthInterceptor` checks this key before the actual RPC handler runs.

```mermaid
sequenceDiagram
    participant Client
    participant Auth as ApiKeyAuthInterceptor
    participant DB as api_key + tenant
    participant Context as gRPC Context
    participant Handler

    Client->>Auth: x-api-key + Register/Acquire/Report
    Auth->>DB: look up active tenant by SHA-256(key)
    DB-->>Auth: tenant-a
    Auth->>Context: TENANT_ID = tenant-a
    Auth->>Handler: pass the authenticated request
    Handler->>Handler: registry.poolFor("tenant-a")
```

The raw API key is never stored in the DB as-is or written to logs. The server finds the active tenant by the key's SHA-256 digest and, on success, puts the tenant ID into `TenantContext.TENANT_ID`.

The gRPC `Context` here is not a global variable shared by tenants. It is a space that carries values only along the execution flow of the current request. The handler does not trust a tenant ID the client wrote in the request body. It reads the tenant the server decided during authentication.

A missing, wrong, or revoked key is rejected with the same `UNAUTHENTICATED`. That way nobody can infer from response differences whether a key actually exists or which tenant owns it. When the key can't be checked because the DB is down, the server does not disguise it as a bad key. It returns `UNAVAILABLE`, so an operational outage stays distinct from an authentication failure.

The core of this flow is one line:

> A tenant is not a request parameter the user chooses. It is an execution context the server decides from the authentication result.

<details>
<summary><b>What are an interceptor and a gRPC Context?</b> (expand)</summary>

An interceptor is a component that does common processing before or after the actual business function. It's similar to a filter or middleware in Spring MVC.

For example, you could repeat the following code in every `Acquire` handler.

```java
String key = headers.get(API_KEY);
String tenantId = tenantResolver.resolve(key);
ResourcePool pool = registry.poolFor(tenantId);
```

But as RPCs multiply, so does the chance of missing authentication somewhere. If an interceptor checks every request first, unauthenticated requests never reach a handler.

The gRPC `Context` carries the tenant the interceptor confirmed through to the handler.

```java
Context context = Context.current()
    .withValue(TenantContext.TENANT_ID, tenantId);

return Contexts.interceptCall(context, call, headers, next);
```

The handler reads the current call's tenant with `TenantContext.TENANT_ID.get()`. If you put the tenant in a separate static global variable, values can get mixed up when several requests run at the same time, but the gRPC Context is carried along with the call's execution flow.

</details>

---

## 2. Splitting the pool still leaves four boundaries

`PerTenantPoolRegistry` creates one `ResourcePool` per tenant ID and keeps it in a `ConcurrentHashMap`.

```java
private final ConcurrentHashMap<String, ManagedPool> pools =
    new ConcurrentHashMap<>();

public ResourcePool poolFor(String tenantId) {
    return pools.computeIfAbsent(tenantId, this::build).pool();
}
```

Because it uses `computeIfAbsent`, only one `ManagedPool` is cached even if a tenant's first requests arrive at the same time. A `ManagedPool` holds the tenant ID, the in-memory pool, and a store dedicated to that tenant.

But the sentence "I created one pool per tenant" does not prove isolation by itself. I had to check each of the four paths that requests and state actually travel.

| Boundary            | What is split per tenant                              | What is shared                   |
| ------------------- | ----------------------------------------------------- | -------------------------------- |
| In-memory state     | `ResourcePool`, resource, cell, blocklist, lease      | JVM heap                         |
| Persistent state    | PostgreSQL rows with `pool_id = tenantId`             | DataSource, DB instance          |
| Real-time events    | `broadcaster.forPool(tenantId)` subscription          | broadcaster process              |
| Audit and ops data  | `auditTrail.forPool(tenantId)`, tenant-bound metering | alerts and low-cardinality aggregate metrics |

### 2.1 In-memory state

The gRPC service's `pool()` returns the authenticated tenant's pool.

```java
@Override
protected ResourcePool pool() {
    String tenantId = TenantContext.TENANT_ID.get();
    if (tenantId == null || tenantId.isBlank()) {
        throw new IllegalStateException(
            "no authenticated tenant on the gRPC context"
        );
    }
    return registry.poolFor(tenantId);
}
```

If there is no tenant, the request is not quietly sent to a `default` pool. It's a broken authentication wiring error, so the request fails. A wrong fallback could treat missing authentication as a normal request and gather every tenant back into one pool.

### 2.2 PostgreSQL state

Each tenant's store is created as `PostgresResourceStore(dataSource, clock, tenantId)`. It uses the same DB and the same tables, but `pool_id` is fixed to the tenant ID for every read and write.

When a checkpoint saves tenant A's snapshot, it must replace only A's rows. If A's save wiped the whole table, memory isolation would still hold but B's durable state would disappear. So in an integration test against real PostgreSQL, I checkpointed A and then B and confirmed that both tenants' rows remained.

### 2.3 Event stream and audit

Even after the initial per-tenant pool implementation, the event broadcaster and audit trail were global. State was separated, but a block event caused by A could flow into B's `SubscribeEvents` stream.

I bound both emit and subscribe to the same tenant ID like this.

```java
EventSink tenantSink = new CompositeEventSink(List.of(
    broadcaster.forPool(tenantId),
    auditTrail.forPool(tenantId),
    sharedSink,
    new TenantMeteringSink(tenantId, meterRecorder)
));
```

- On emit, A's events go to A's namespace.
- On subscribe, the authenticated A is selected with `subscriptionPoolId()`.
- Audit queries apply `WHERE pool_id = ?`.

Doing only one side is not enough. If only emit is split and subscribe is global, a tenant can subscribe to another stream. If only the stream is split and the audit query is global, past events are exposed.

---

## 3. Existence is tenant information too

Isolation doesn't end with removing other tenants' data from the response body. A difference in status codes can also leak information.

For example, suppose tenant A's admin token calls these two addresses.

```text
GET /api/tenants/real-tenant
GET /api/tenants/nonexistent-tenant
```

If the permission check runs after the DB lookup, the server may return `403` for a real tenant and `404` for a nonexistent one. An attacker could discover which tenant IDs exist from that difference alone.

So tenant-scoped paths check the token scope before looking up existence.

```java
AdminTenant.requireScope(jwt, id);

return tenants.findById(id)
    .orElseThrow(() -> new ResponseStatusException(
        HttpStatus.NOT_FOUND,
        "tenant not found"
    ));
```

A request for a tenant outside the token's scope gets `403` first, whether the tenant exists or not. Only lookups inside your own scope can tell `404` apart.

I applied this rule to single-tenant lookups and to API key issuance, listing, and revocation. However, in the current v1, tenant creation, the full tenant list, suspend, reactivate, and delete are explicitly **global operator operations**. A complete per-tenant admin and role system is still in the scope of open issue #31.

There is a reason I don't hide this limit. Writing "the control plane is tenant-isolated too" would publish a stronger security contract than the current code provides. The accurate contract right now is:

- The gRPC data plane and the per-tenant lookup and API key paths enforce tenant scope.
- Tenant creation, the full list, and lifecycle assume a single operator permission.
- RBAC is needed before opening this as a SaaS that several tenant admins use directly.

<details>
<summary><b>How do the data plane and control plane differ?</b> (expand)</summary>

The data plane is the path that handles the customer's actual work. In this system, that's the gRPC API for registering proxies, borrowing them, reporting results, and subscribing to events.

The control plane is the path that manages the service. That's the REST API for creating tenants, issuing API keys, suspending or deleting tenants, and dashboard settings.

The two paths can have different authentication and permission requirements.

- A data plane key only performs real processing requests for a specific tenant.
- An operator token performs management operations such as the tenant lifecycle.

"The gRPC API is tenant-safe" does not mean the REST management API is tenant-safe too. Their attack surfaces and permission models differ, so each endpoint has to be checked separately.

</details>

---

## 4. Data isolation doesn't prevent an OOM

With per-tenant pools, A's and B's Java objects are separate. But the heap those objects live on is one.

In `ResourcePool`, there were two main kinds of state that could keep growing memory.

1. The set of registered resources
2. The reputation cell created for each `(resource, context)` combination

A context represents "which job this resource was used for". Even the same proxy can have different success rates for a product lookup and an order request, so each gets its own cell.

```text
resource p1
├─ context: product-list  → cell 1
├─ context: order         → cell 2
└─ context: review        → cell 3
```

With 100,000 resources and 5 contexts, there can be up to 500,000 cell combinations. Even if per-tenant data is perfectly separated, when these objects pile up in the same JVM, the whole service goes down together.

The original issue was named "per-tenant resource cap". But the actual requirements conflicted.

- With one tenant, it should be able to use as much of the JVM's capacity as possible.
- With several tenants, the total must not exceed the heap's safe limit.

Fixing every tenant at 100,000 means a lone tenant can't use the full capacity. Setting the per-tenant cap too high means the sum exceeds the heap limit as the number of tenants grows.

So the final implementation chose a **JVM-wide shared budget** instead of a per-tenant quota.

```text
maxResources = 100,000

tenant A: 70,000
tenant B: 20,000
tenant C: 10,000
--------------------
global:  100,000  → reject the next new registration
```

A single tenant can use all 100,000. With several tenants, whatever is used first reduces the remaining space for everyone. There is no need to recalculate shares when the number of tenants changes.

There is an important limit here.

> A global shared budget prevents a JVM-wide OOM, but it does not guarantee each tenant a fair share.

If A uses 100,000 first, B's first new resource is rejected. The process stays alive, so a total outage is avoided, but B's availability is not protected. If real guaranteed per-tenant capacity is needed, "a global cap + a per-tenant ceiling or reserved capacity" has to be designed together.

In this post I don't call the current implementation a complete solution to noisy neighbors. I call it **a first barrier on the memory axis that shrinks the blast radius from a total OOM outage to rejecting creation of new state**.

<details>
<summary><b>How do a quota, a ceiling, and a global budget differ?</b> (expand)</summary>

The three terms sound similar, but they guarantee different things.

| Approach                | Example                    | What it guarantees                          | What it gives up                              |
| ----------------------- | -------------------------- | ------------------------------------------- | --------------------------------------------- |
| Fixed per-tenant quota  | A 20, B 20                 | Each tenant's maximum usage is clear        | Hard to use spare capacity of idle tenants    |
| Per-tenant ceiling      | A at most 30               | Limits monopoly by a specific tenant        | A separate limit on the total is still needed |
| Global budget           | All tenants total 100      | Process-wide usage never exceeds the cap    | No per-tenant minimum or maximum share        |

The current `GlobalResourceBudget` is the third approach. I prioritized the requirement that a lone tenant can use 100%.

If guaranteed capacity per pricing plan is needed later, a global budget alone is not enough. For example, a policy that reserves at least 20 for A out of the total 100, or limits free plan tenants to at most 10, would have to be added.

</details>

---

## 5. I didn't count the whole state on the hot path every time

The simplest way to check the budget is to read every tenant's snapshot on each request and sum the resource and cell counts.

```text
one request
→ copy tenant A snapshot
→ copy tenant B snapshot
→ copy tenant C snapshot
→ sum the total count
→ compare with the cap
```

This looks accurate, but the cost of every `register` and `report` grows with the number of tenants and the size of their state. On top of that, core 0.5.0's `ResourcePool.snapshot()` defensively copies the cell map and the registered set. Calling snapshot just to check membership can allocate as much as the state size.

So instead of computing the total every time, I kept two `AtomicLong` counters.

```java
private final AtomicLong resourceCount = new AtomicLong();
private final AtomicLong cellCount = new AtomicLong();
```

The counter goes up by 1 only when a new resource or cell is created. Several threads can request the last slot under the cap at the same time, so "check the current value" and "increment by 1" are tied into one CAS loop.

```java
private static boolean tryReserve(
    AtomicLong counter,
    long max
) {
    long current;
    do {
        current = counter.get();
        if (current >= max) {
            return false;
        }
    } while (!counter.compareAndSet(current, current + 1));
    return true;
}
```

Even if two threads read `99 < 100` at the same time, both can't change it to 100. Only one CAS succeeds, and the other rereads the updated value and is rejected.

### 5.1 I rechecked which RPCs actually grow state

At first I expected `acquire` to create new cells too. But following the core source, `acquire` only creates a missing cell as a local object for scoring and never stores it in the map. What actually grows persistent state through `cells.compute` was `report`.

So I applied the budget gate in only two places.

- `register`: can register a new resource.
- `report`: can create a new `(resource, context)` cell.

I didn't put a meaningless gate on `acquire`. I decided where to limit based on the actual write points, not the assumptions in the design doc.

### 5.2 Reusing existing state is not blocked

Even when the budget is full, re-registering an already registered resource or reporting on an existing cell creates no new memory. Rejecting those requests too would stop normal operation of existing pools the moment the cap is reached.

So the code first checks whether the request targets new state.

```text
already exists
→ no counter change
→ call core

new state
→ budget reservation succeeds
   → call core
→ budget reservation fails
   → RESOURCE_EXHAUSTED
   → core is not called
```

The current implementation uses the tenant pool's snapshot for this membership check. It doesn't sum across all tenants, but the cost of copying one tenant's snapshot still stays on the hot path. Exposing allocation-free presence APIs such as `containsResource` and `containsCell` in core, or improving the admission hook, is the next boundary candidate.

---

## 6. A counter that only counts creation will drift

An incremental counter is fast, but it has to track every lifecycle event that changes the actual state. The riskiest part of this design was not normal requests but **restarts and deletes**.

### 6.1 Restart: state restored, counter at 0

When the JVM restarts, `AtomicLong` starts at 0. Meanwhile, the pool snapshots stored in PostgreSQL are restored back into the heap.

```text
right after restart

actual heap: 80,000 resources
counter:     0 resources
limit:       100,000 resources
```

Trusting only the counter in this state would allow 100,000 more new resources, making actual usage 180,000. The OOM barrier would reset on every restart.

So `PoolLifecycle.start()` sums the resource and cell counts while restoring each tenant's snapshot, and applies them to the budget before taking traffic.

```java
long restoredResources = 0;
long restoredCells = 0;

for (String tenantId : registry.knownTenantIds()) {
    Optional<PoolSnapshot> loaded = store.load();
    if (loaded.isPresent()) {
        PoolSnapshot snapshot = loaded.get();
        pool.restore(snapshot);
        restoredResources += snapshot.registered().size();
        restoredCells += snapshot.cells().size();
    }
}

budget.accountForExisting(
    restoredResources,
    restoredCells
);
```

Even if the restored state already exceeds the cap, it is not discarded. It is real usage already loaded into the heap, so it is recorded honestly in the counter, and only new creation is rejected afterward.

### 6.2 Delete: gone from the heap, counter unchanged

Deleting a tenant removes its pool from the registry and deletes its DB rows. If the counter isn't decreased at that point, the vanished state occupies the budget forever.

```text
before deleting A: counter 100, actual 100
after deleting A:  counter 100, actual 20
```

Other tenants get `RESOURCE_EXHAUSTED` even though the heap has room for 80. Repeatedly creating and deleting tenants eventually makes the budget look full even with no state at all.

Delete is handled in this order.

1. Record A's resource and cell counts from its snapshot right before deletion.
2. Evict A's in-memory pool first to cut off new traffic.
3. Delete the tenant-scoped PostgreSQL rows in one transaction and leave the tenant as a `DELETED` tombstone.
4. Return the budget only after the DB delete has actually succeeded.

Decreasing the counter before the DB transaction would create fake free space even if the delete failed. Returning it after the delete commits means that during a failure the system only allows less, conservatively, and never more than reality.

<details>
<summary><b>Why are tombstones and compare-and-set state transitions needed?</b> (expand)</summary>

A tombstone keeps the tenant row in a `DELETED` state instead of deleting it completely. It preserves the fact that the tenant ID was already deleted and its terminal state.

The tenant lifecycle allows only these transitions.

```text
ACTIVE ──→ SUSPENDED
   │           │
   └──────┬────┘
          ↓
       DELETED
```

If `reactivate` and `delete` run at the same time, both can read the previous state and overwrite each other's change. In particular, if a late reactivate turns the terminal state created by delete back to `ACTIVE`, deleted data is served again, which is a contradiction.

So the DB update includes the expected previous state as a condition.

```sql
UPDATE tenant
SET status = 'deleted'
WHERE id = ?
  AND status = 'active';
```

If zero rows are affected, another request changed the state first. The code rereads the actual state: if it is the same target state, it's treated as an idempotent success; if it's a different state, it returns `409 Conflict` and asks for a retry. This is the compare-and-set used in the tenant lifecycle.

</details>

---

## 7. Capping memory counts still leaves request floods

The resource and cell caps stop the heap from growing without bound. But if A calls `acquire` on an existing resource thousands of times per second, it can load the CPU, gRPC throughput, and DB connections while creating almost no new memory.

```text
memory budget
└─ limits how much new resource/cell state is created

request rate limit
└─ limits how many requests are processed per unit of time
```

Neither limit can replace the other.

Before opening the external data plane, I added a per-tenant token bucket rate limiter. The default hypothesis values were 10 per second with a momentary burst of 50. These are not optimal values from production measurements, so the docs explicitly say they are to be tuned.

### 7.1 Why a token bucket?

Scraper requests don't always arrive at even intervals. When a job starts, results can bunch up into a short burst. I wanted to limit the average request rate without rejecting every normal momentary burst.

A token bucket gives each tenant one bucket of tokens.

```text
bucket capacity = 50
refill rate     = 10 tokens / second
request cost    = 1 token
```

- If there is a token, the request consumes one and is allowed.
- Tokens are refilled at a fixed rate over time.
- Tokens can't accumulate beyond the bucket capacity, so unlimited bursts are impossible.
- Each tenant has its own bucket, so A running out does not reduce B's tokens.

Unlike a sliding window, it doesn't store a timestamp per request, so another advantage was that the state per tenant is constant-size.

### 7.2 The rate limit must not run before authentication

The rate limiter needs the current tenant ID to pick the right bucket. So interceptor order is a correctness requirement.

```text
1. ApiKeyAuthInterceptor
   API key → TenantContext

2. RateLimitInterceptor
   TenantContext → per-tenant bucket

3. ReputationAdvisorService
   call the per-tenant pool
```

If the order is reversed, the rate limiter can't find the tenant. This implementation lets a request without a tenant context pass so it doesn't interfere with normal authentication error handling, which means a wrong order can **silently turn off the limit** instead of throwing. So I gave both interceptors an explicit order.

### 7.3 Limiter errors fail open, but are not silently hidden

Authentication and tenant permissions should fail closed, rejecting the request on failure. But the rate limiter is not a security boundary. It is a capacity protection mechanism.

I judged that the cost of stopping every normal tenant request because of one internal limiter error was higher, so I chose fail-open, letting requests through on an exception. In exchange, it leaves these signals:

- a dedicated error counter is incremented
- an ERROR log is written
- a limiter error alert fires

Looking only at "0 rejections", you can't tell whether every request was under the limit or the limiter was broken and not checking at all. So I separated the normal rejection metric from the limiter error metric.

<details>
<summary><b>How are the token bucket and Retry-After actually calculated?</b> (expand)</summary>

For example, suppose a bucket that refills 0.1 tokens per second currently has 0.5 tokens left. Handling one request needs 1 token, so it is 0.5 tokens short.

```text
missing tokens = 1.0 - 0.5 = 0.5
refill rate    = 0.1 token / second
wait time      = 0.5 / 0.1 = 5 seconds
```

The server provides a `retry-after` of at least 1 second in the rejection response. Returning 0 seconds would make the client retry immediately, and the rate limiter could end up triggering a tight loop.

Including the partial remaining tokens in the calculation matters. When the existing tests only checked the boundary where tokens were exactly 0, wrongly changing `retryAfter(tokens)` to `retryAfter(0)` still passed. Only after adding a test with a middle value of 0.5 remaining could this mutation be caught.

</details>

---

## 8. I proved isolation with cross-tenant paths, not the happy path

The single assertion "tenant A's and B's pool objects are different" is not enough. You have to actually attempt the operations that could cross the boundary and confirm they fail.

### 8.1 State isolation

In a 2-tenant in-process gRPC test, I confirmed the following.

1. A registers resource `a1`.
2. Even when B calls `acquire`, it can't get `a1`.
3. B can't renew a lease A obtained.
4. A's subscriber receives only A's events, not B's.

In an integration test with real PostgreSQL, I saved checkpoints for both A and B and confirmed that one tenant's save did not delete the other tenant's rows.

### 8.2 Concurrency of the global budget

I sent 200 threads at a cap of 20 at the same time. All threads started from the same latch once they were ready, so they competed for the last slots of budget, and I checked that the number of successes and the counter were both exactly 20.

The invariant this test verifies is not processing order.

> Regardless of the number of concurrent requests, the sum of successful new reservations never exceeds the global budget.

In a gRPC slice test, I also confirmed that `RESOURCE_EXHAUSTED` is returned when the budget is exceeded and that core's `register` and `report` are not actually called. Reuse of existing resources and cells must still pass even when the budget is exhausted.

### 8.3 Tenant isolation and concurrency of the token bucket

For the rate limiter tests, I deliberately planted the following mutations to check that the tests could detect them.

| Deliberately planted bug                                  | Test result                                              |
| --------------------------------------------------------- | -------------------------------------------------------- |
| All tenants share one bucket                              | Caught by the tenant isolation test                      |
| A new bucket starts with 1 token instead of the burst     | Caught by the fresh tenant burst test                    |
| Refill time shared globally instead of per bucket         | Caught by the per-tenant refill test                     |
| `retryAfter` calculated only with 0 remaining             | Missed by existing tests, caught after adding a partial-remaining test |
| `synchronized` removed                                    | Missed by the existing single-thread test, contention test added |

I first wrote the concurrency test with burst 20 and 200 threads, but it caught the lock-removal mutation only one time in three. Most threads already saw an empty bucket and took the rejection path, which has no write.

I raised the burst to 150 so more threads competed on `tokens -= 1`, and repeated the run 5 times.

| Target                       | Result                    |
| ---------------------------- | ------------------------- |
| Correct code, 5 runs         | 5/5 passed, 0 false positives |
| Lock-removal mutation, 5 runs | 5/5 failed, mutation caught |

These numbers don't mathematically prove thread safety. But they are evidence that I checked directly which faults the test is sensitive to, not just a sentence saying "there is a concurrency test".

### 8.4 Baseline and results per verification scenario

I did not run a latency benchmark for this post. Instead, I took as the baseline the cross-tenant behavior that the pre-change structure allowed and the absence of limits, and observed the post-change contract in real tests.

| Scenario                                    | Baseline before the change                                   | Result observed after the change                              |
| ------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------- |
| B acquires a resource A registered          | Possible, since one pool is shared                           | Not granted, since B's pool has no A resource                 |
| B renews A's lease                          | Accessible, since one lease registry is shared               | B's independent pool can't find that lease                    |
| B, subscribed, receives A's events          | Cross-delivery possible with a global broadcaster            | Emit and subscribe bound to the same tenant namespace, B receives nothing |
| A checkpoints, then B checkpoints           | Without a tenant condition, each could replace the other's rows | In real PostgreSQL, A's and B's `pool_id` rows each remain |
| Resource cap 20, 200 concurrent requests    | No process-wide creation limit                               | 20 successes, counter stops at 20                             |
| A exhausts the global resource budget       | Keeps growing as far as the JVM allows                       | B's new registration gets `RESOURCE_EXHAUSTED`, core not called |
| A consumes all its tokens                   | No per-tenant request limit, so A keeps using shared throughput | B still gets the full burst of its independent bucket      |
| Rate limiter lock-removal mutation          | All existing single-thread tests pass                        | After tuning contention, mutation caught 5/5, correct code 0/5 false positives |

The results in this table are observations of the isolation contract and the counter invariant. They do not mean P99 latency or per-tenant CPU usage improved by some amount in real production traffic.

---

## 9. A lifecycle that isolates failures per tenant

Noisy neighbors don't only show up under heavy traffic. When one tenant's DB rows are corrupted or its checkpoint fails, stopping the loop over every tenant is also failure propagation.

`PoolLifecycle` iterates restore and checkpoint per tenant, but catches exceptions at each tenant boundary.

```text
restore A → success
restore B → DB error, record it and skip
restore C → keeps running
```

This prevents B's failure from also leaving C's pool unrestored. Checkpoint works the same way, so one tenant's save failure doesn't block updates to other tenants' durable state.

But swallowing exceptions alone is not operable isolation. If the log is missed, B's checkpoint can keep failing while it serves normally from memory, and then roll back to stale state after a restart.

So the following are recorded as separate signals.

- tenant restore failure counter
- time of the last checkpoint round in which every tenant succeeded
- time elapsed since the last fully successful round

You have to be able to observe both "other tenants keep being served" and "the failed tenant's durability has degraded" at the same time. Preventing failure propagation must not become a reason to hide the original failure.

---

## 10. What is guaranteed now and what is not yet

This is the most important table in the post.

| Item               | Guaranteed now                                    | Remaining limit                                            |
| ------------------ | ------------------------------------------------- | ---------------------------------------------------------- |
| gRPC pool state    | per authenticated tenant `ResourcePool`           | one JVM heap is shared                                     |
| PostgreSQL state   | row isolation by `pool_id = tenantId`             | DB instance and connection pool are shared                 |
| event and audit    | emit, subscribe, and query scoped per tenant      | global alerts and aggregate metrics are shared on purpose  |
| API key paths      | 403 on access to another tenant, existence not exposed | tenant creation, list, and lifecycle are v1 global operator operations |
| memory             | JVM-wide resource and cell caps                   | no per-tenant minimum share or fairness                    |
| request rate       | per-tenant token bucket                           | long-lived streams are a different resource axis from unary request count |
| restart and delete | restored usage counted, budget returned after delete | operational recovery needed for mid-lifecycle state after an abnormal shutdown |
| scale-out          | atomic counter and bucket within a single process | with several instances, caps grow by the number of instances |

### 10.1 "Global" means the current JVM, not the whole deployment

The "global" in `GlobalResourceBudget` means summing across all tenants, not across all server instances. `AtomicLong` exists only in the current JVM heap.

The rate limiter's buckets are the same. With three instances, each allows 10 per second, so the effective limit becomes up to 30 per second.

The bigger problem isn't only the budget. The current `ResourcePool` and lease fencing tokens are instance-local too. If one tenant's requests are spread across two instances, the two pools can grant the same resource at the same time, and each can overwrite PostgreSQL rows with its own checkpoint.

Open issue #85 is evaluating these options for this problem.

- sharding that pins a tenant to a specific instance
- externalizing state to Redis or PostgreSQL
- single writer and leader election

In this post I don't extend the claim to say the single-JVM implementation is also safe in a distributed environment.

### 10.2 A stream is one request, but it lives long

`SubscribeEvents` can stay open for a long time after the connection is established once. If the unary RPC rate limiter counts only the single opening request, the problem of a tenant opening many streams and holding connections and observers remains separately.

So request rate and concurrent stream count must be different quotas.

- Request rate: how many calls in a period of time
- Concurrency: how many connections and jobs are held right now

As of main at publication, the per-tenant request rate limit is merged, but a concurrent stream cap is not part of what this post counts as done.

---

## 11. Self-check checklist

When I check whether an existing SaaS is tenant-safe, I don't just look for a `tenant_id` column in the tables.

1. Confirm that the tenant ID is decided from the authentication result, not from a request parameter.
2. Look for whether cache keys, in-memory maps, and background jobs also include a tenant namespace.
3. Confirm that DB reads, updates, deletes, and checkpoints all use a tenant condition.
4. Check real-time event emit, subscribe, and historical audit queries separately.
5. Confirm that an existence lookup does not run before the permission check and expose a 403/404 difference.
6. Even after splitting per-tenant state, list the heap, CPU, threads, connections, and queues that are still shared.
7. For each shared resource, decide whether it needs a global safety limit or a tenant fairness limit.
8. Confirm that incremental counters follow restart, restore, delete, and rollback.
9. Confirm the limiter runs after authentication, and record whether it fails open or fails closed on error.
10. Confirm you haven't described a single-process guarantee as a whole-deployment guarantee.
11. Confirm one tenant's restore or checkpoint failure doesn't stop the whole loop.
12. Confirm failures are isolated and still observable through metrics and alerts.

### Decision matrix

| Situation                                              | Response to consider first                                   |
| ------------------------------------------------------ | ------------------------------------------------------------ |
| Another tenant's rows or cache could be exposed        | Auth-based tenant context + a namespace on every state key   |
| One tenant can grow the heap without bound             | Global memory budget + a tenant ceiling if needed            |
| One tenant's request flood takes over the CPU          | Per-tenant token bucket + rejection and error metrics        |
| Each tenant needs guaranteed throughput                | Reserved quota, weighted fairness, or a dedicated tier       |
| Long streams or jobs hold execution resources for long | Per-tenant concurrency semaphore and lifecycle cleanup       |
| Many tenants increase shared DB contention             | Tenant sharding, partitioning, or deployment stamps          |
| Regulation requires physical isolation                 | A silo model with a DB and instance per tenant               |
| Must scale to several application instances            | Decide pool state ownership before a distributed limiter     |

---

## 12. Limitations

This post is based on the actual implementation and merged PRs, but it does not prove the following.

1. **I did not measure the right caps under production traffic.** 100,000 resources, 500,000 cells, and a rate of 10 req/s with a burst of 50 are starting hypotheses, not values measured to be safe in production.
2. **It does not guarantee per-tenant memory fairness.** The global budget prevents OOM but allows the first tenant to monopolize it.
3. **It does not provide guaranteed per-tenant amounts of CPU, DB, or connection pool.** The request rate limit is an indirect defense and does not reflect differences in the actual cost of each operation.
4. **Control plane RBAC is not complete.** Some lifecycle operations currently follow a single operator model.
5. **Multiple instances are not supported.** Counters, token buckets, pools, and fencing tokens are process-local.
6. **Concurrency quotas for every stream and background task are not done.**
7. **The concurrency tests are evidence of finding counterexamples under the stated conditions.** They do not prove every possible scheduler execution.

Writing "I solved noisy neighbors" without measuring these limits would be a stronger claim than the current code supports. What I can say now is limited to this: a memory explosion now leads to rejecting new creation instead of a total OOM, and one tenant's request burst no longer drains another tenant's bucket.

---

## 13. FAQ

### Q. If each tenant has its own `ResourcePool`, isn't it fully isolated?

**A.** The state objects are logically isolated, but physical resources are shared. Pools A and B are different Java objects, but they use the same JVM heap and CPU. Even with separate DB rows, they use the same connection pool and DB instance. Isolation is not one boolean. It has to be defined separately for state, memory, throughput, storage, and operational permissions.

### Q. Why not set a fixed per-tenant quota from the start?

**A.** The requirement at the time was that a lone tenant must be able to use 100% of the JVM's capacity. A fixed quota leaves capacity idle. So I chose a global budget that prevents a total OOM first. But this choice gives up per-tenant fairness. If a real product needs guaranteed capacity, a tenant ceiling or reserved quota has to be added on top of the global budget.

### Q. Doesn't a global budget solve noisy neighbors?

**A.** No. If A takes the whole budget, the JVM stays alive but B's new resources are rejected. The blast radius is smaller, but the service isn't fair. Request rate has a per-tenant token bucket, but it also has the limit of counting expensive and cheap requests alike as 1.

### Q. Why not block every request, including existing ones, when the budget is exceeded?

**A.** Acquiring an existing resource and reporting on an existing cell don't grow the pool. The purpose of the OOM barrier is to limit creation of new state, so there is no reason to block normal use of existing state. Rejecting requests unrelated to the purpose of the limit would stop the whole service the moment the cap is reached.

### Q. Why does the rate limiter fail open?

**A.** Authentication and permissions must block access when they fail, but the rate limiter is an aid to availability. I judged that blocking every normal request because of an internal limiter error would do more harm. In exchange, it leaves an error counter, an ERROR log, and an alert, to tell apart "no rejections because everything is normal" from "no rejections because the limiter is broken".

### Q. Wouldn't Redis immediately solve the multi-instance problem too?

**A.** Moving just the rate counter to Redis would give you a distributed rate limit. But the current pool, leases, and fencing tokens are instance-local too. Distributing only the limiter still leaves double grants of the same resource and checkpoint split-brain. First decide which instance owns each tenant's state, then place the budget and limiter to fit that model.

### Q. Wouldn't it be simpler to put the tenant ID in every event object?

**A.** That's a valid option. Right now, to avoid polluting core's `PoolEvent` with the SaaS tenant concept, the cloud wiring attaches the tenant based on which pool emitted the event. This keeps core neutral, but the wiring for emit, subscribe, and audit all has to line up exactly. If other hosts come to need a shared tenant concept too, the public event envelope can be revisited.

---

## 14. Closing: isolation was a list of shared resources, not a table column

At first I thought that adding a tenant ID to DB rows and splitting the pool would complete multi-tenancy.

In reality, more boundaries to isolate kept showing up.

- The authentication boundary that decides which tenant an API key belongs to
- The routing boundary that decides which pool a request goes to
- The persistence boundary that decides which rows checkpoint and delete change
- The stream boundary that decides who emitted an event and who subscribes to it
- The total-size boundary of the heap every tenant shares
- The rate boundary that keeps one tenant's burst from taking another tenant's throughput
- The lifecycle boundary that keeps the counter in line with actual state after restart and delete

The idea that changed the most for me in this process was this:

> You can't say tenants are isolated just because their data doesn't mix. If another tenant's behavior can change my availability, one more contract on a shared resource is needed.

That doesn't mean giving every tenant its own server is always the answer. A shared structure gains cost and operational efficiency in exchange for the application taking responsibility for more boundaries.

The current implementation spells out part of that responsibility within a single JVM. State is split per tenant, the heap total and the request rate get different barriers, and restore and delete are included in the accounting.

The next limit is already visible. The moment several instances own the same tenant's state at the same time, the current pool, lease, budget, and rate limit contracts all break together. In the next part, on horizontal scaling, I'll cover exactly where this single-JVM assumption breaks and how to choose among tenant sharding, state externalization, and a single writer.

---

## References

### Project design and implementation

- [reputation-pool-cloud PR #27 — per-tenant pools and PostgreSQL state isolation](https://github.com/PreAgile/reputation-pool-cloud/pull/27)
- [reputation-pool-cloud PR #75 — tenant scope for audit and event stream](https://github.com/PreAgile/reputation-pool-cloud/pull/75)
- [reputation-pool-cloud PR #92 — control plane tenant scope and existence hiding](https://github.com/PreAgile/reputation-pool-cloud/pull/92)
- [reputation-pool-cloud PR #94 — JVM global resource budget](https://github.com/PreAgile/reputation-pool-cloud/pull/94)
- [reputation-pool-cloud PR #95 — tenant lifecycle and delete cascade](https://github.com/PreAgile/reputation-pool-cloud/pull/95)
- [reputation-pool-cloud PR #150 — per-tenant token bucket rate limit](https://github.com/PreAgile/reputation-pool-cloud/pull/150)
- [reputation-pool-cloud PR #151 — rate limiter mutation and concurrency verification](https://github.com/PreAgile/reputation-pool-cloud/pull/151)
- [reputation-pool-cloud issue #31 — control-plane RBAC, still open](https://github.com/PreAgile/reputation-pool-cloud/issues/31)
- [reputation-pool-cloud issue #85 — multi-instance state ownership model, still open](https://github.com/PreAgile/reputation-pool-cloud/issues/85)

### Official concept references

- [AWS SaaS Tenant Isolation Strategies — Isolation: security or noisy neighbor?](https://docs.aws.amazon.com/whitepapers/latest/saas-tenant-isolation-strategies/isolation-security-or-noisy-neighbor.html)
- [Microsoft Azure Architecture Center — Noisy Neighbor antipattern](https://learn.microsoft.com/en-us/azure/architecture/antipatterns/noisy-neighbor/noisy-neighbor)
- [Microsoft Azure Architecture Center — Tenancy models](https://learn.microsoft.com/en-us/azure/architecture/guide/multitenant/considerations/tenancy-models)
- [gRPC — Status Codes](https://grpc.io/docs/guides/status-codes/)
