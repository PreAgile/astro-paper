---
author: Myeonsoo Kim
pubDatetime: 2026-11-04T10:00:00.000Z
title: "Meta FOQS used one MySQL row per queue item, and why the queue stopped while the data was still alive"
featured: false
draft: false
depth: deep-dive
translationKey: meta-foqs-mysql-priority-queue
series: delayed-job-case-studies
seriesOrder: 2
tags:
  - MySQL
  - DistributedSystems
  - Queue
  - CaseStudy
  - Architecture
description: |
  I read Meta's 2021 and 2022 posts on FOQS, its distributed priority queue. This post covers the structure where one item is one MySQL row taken out with lease, ack and nack; the problem where queries that find rows by time slowed MySQL down, and its fix; and why the queue stopped during regional outages even though the data was replicated and alive, and how it moved to global routing. I then compare it with my MySQL timer ledger.
---

<!--
Before publishing (not rendered)
- [ ] Reopen the originals and re-check the numbers (2021-02-22, 2022-01-18 posts)
- [ ] Sentences marked "my interpretation" don't read as facts from the original
- [ ] The scope of the Prefetch Buffer merge is not stated as certain
-->

## Table of contents

> TL;DR
>
> FOQS (Facebook Ordered Queueing Service) is Meta's distributed priority queue. As of the 2021 post, it processes close to one trillion items a day, and its backlog has reached hundreds of billions of items. One item is one row in sharded MySQL.
>
> This post has two acts. Act 1 is the inside of the queue: the structure where rows are taken out with a lease, deleted with an ack and deferred with a nack, and how a lower bound on the query range fixed the problem where queries for "rows whose time has passed" slowed MySQL down.
>
> Act 2 is regional outages. MySQL was replicated to three regions and the data was alive, yet the queue, installed separately in each region, could not reach that data during outages. After the team spent days moving traffic by hand during Hurricane Florence in 2018, FOQS became a single global installation that moves shard management to follow the MySQL primary.

### Evidence card

| Item | Basis |
| --- | --- |
| Primary sources | Meta engineering blog "FOQS: Scaling a distributed priority queue" (2021-02-22), "FOQS: Making a distributed priority queue disaster-ready" (2022-01-18) |
| Follow-up source | Meta engineering blog post on the Async redesign (2023-01-31) |
| Nature of the numbers | All values as of publication. The original's approximate wording ("close to", "hundreds of") is kept as is |
| Not published | Implementation language, number of shards and hosts, various thresholds, exact before/after numbers for optimizations |

---

## 0. The data was alive, but the queue stopped

In late 2018, Hurricane Florence caused a disaster that lasted several days. The FOQS team worked by hand throughout. In the original's words, the manual work was "rebalancing traffic, adding capacity to absorb the shifted traffic, and coordinating with customers to avoid major damage".

The strange part is that the data had not disappeared. FOQS's MySQL had been replicated to three regions from the start. The problem was that the queue servers were installed separately per region, so when connectivity to one region was lost, there was no queue server to pick up the MySQL primary that had failed over to another region. The items sat intact in the replicas, but there was no way to take them out; they were "stranded".

This post starts from that scene and reads FOQS in two stages: first how a queue was built from MySQL rows (Act 1), then how that queue was changed to survive regional outages (Act 2). I also built a timer that cancels bookings past their payment deadline as a MySQL ledger ([Part 1](/en/posts/delayed-job-ledger-design/)), so I read FOQS as a case that ran into the same problems on the same storage.

### 0.1 Terms used in this post

| Term | Meaning in FOQS |
| --- | --- |
| item | One message in the queue. One MySQL row |
| topic | One logical priority queue. A string name. It appears when an item is enqueued and disappears when empty |
| namespace | One use of the queue. The unit of multi-tenancy. Capacity is guaranteed as enqueues per minute |
| tier | A group of FOQS hosts and MySQL shards. A namespace belongs to one tier |
| deliver_after | A delay time; the item can't be dequeued until this time passes |
| lease | The deadline by which a dequeued item must be acked or nacked |
| ack / nack | Processing succeeded (don't deliver again) / processing failed (deliver again, deferred if needed) |
| Shard Manager | Meta's internal service that assigns shards to hosts |
| Thrift | The RPC mechanism FOQS uses to expose its API |

## 1. The constraints at the time

### 1.1 Who uses it

Per the original, FOQS supports hundreds of use cases inside Meta. The original gives three examples.

- Async: Meta's general-purpose asynchronous compute platform. It handles notifications, integrity checks, scheduled posts and the like, and uses FOQS's ability to hold a large backlog to defer delay-tolerant work to off-peak hours.
- Video encoding: uploaded videos are split into many chunks, put into FOQS, and processed later.
- Translation: computationally expensive translations are split into many jobs, put into FOQS, and processed in parallel.

The 2022 post also says FOQS is the foundation for delivering "messages telling friends and family you are safe during events like earthquakes". That is why it has to stay up through regional outages.

### 1.2 Published numbers

| Number | Value | Source |
| --- | --- | --- |
| Throughput | About one trillion items per day ("close to one trillion items per day") | 2021 |
| Backlog | Hundreds of billions ("hundreds of billions of items") | 2021 |
| Consumption rate per topic | Tens per minute to over 10 million per minute | 2021 |
| Tolerated latency | Milliseconds to days (depending on priority) | 2021 |
| payload | Up to 10 Kb (as written in the original) | 2021 |
| metadata | Usually a few hundred bytes | 2021 |
| Priority | A user-defined 32-bit integer. Lower goes first | 2021 |
| Replication | Each shard replicated to 2 additional regions | 2021 |
| Recovery from regional outages | Automatic, within seconds ("within a matter of seconds") | 2022 |
| Migration to global installation | Completed mid-2021, zero downtime for internal customers | 2022 |

The original gives the backlog of hundreds of billions as evidence of the "ability to withstand widespread downstream outages". It shows plainly that a queue is a place that piles up work to be done.

## 2. Act 1: building a priority queue from MySQL rows

```mermaid
graph LR
    P["producer"] -->|"Enqueue"| EB["enqueue buffer"]
    EB -->|"a worker per shard inserts"| DB[("sharded MySQL<br/>1 item = 1 row")]
    DB -->|"in-memory index per shard<br/>(ready rows, by priority)"| PB["Prefetch Buffer"]
    PB -->|"Dequeue"| C["consumer"]
    C -->|"Ack / Nack"| AB["ack / nack buffer"]
    AB -->|"ack: delete row<br/>nack: update deliver_after"| DB
```

FOQS has five APIs, Enqueue, Dequeue, Ack, Nack and GetActiveTopics, exposed over Thrift. Each shard is assigned to one host, and the assignment is done by Shard Manager.

### 2.1 Enqueue: put it in a buffer, answer when the insert finishes

```text
An Enqueue request reaches a FOQS host
  └─ the request goes into a buffer and a promise is returned
       └─ one worker per MySQL shard takes from the buffer and inserts
            └─ when the insert finishes (success or failure), the promise is fulfilled and the response goes out
                 └─ a success response carries the item ID: shard ID + 64-bit primary key within the shard
```

The original doesn't explain separately why the buffer is there. What is certain is the order: the response goes out after the insert finishes, and that is where the original's promise "if Enqueue succeeded, the item is stored" comes from. Conversely, the original gives no guarantee that the item was not stored when you get a failure response or no response.

When a shard is unhealthy, a circuit breaker takes it out. The criteria are slow queries (over x ms) or error rate (over x%) averaged over a window. The original writes these values only as "x". The worker for an unhealthy shard takes no new work until it recovers, so items are not pushed into a shard that is already unhealthy.

The fact that the item ID contains the shard ID matters later. The ID tells you which shard an ack or nack has to go to, and the host currently owning that shard is found through Shard Manager.

### 2.2 Dequeue: priority, then deliver_after

Dequeue takes a list of (topic, count) pairs. For each topic it returns up to that many items, ordered first by priority and then, for equal priority, by earliest deliver_after.

Because there are priorities, a host has to pick the highest-priority items among the shards it owns. The Prefetch Buffer does this ahead of time.

```text
What the Prefetch Buffer does in the background
  └─ for each shard, keeps the primary keys of "rows ready to be dequeued" in an in-memory index, by priority
       └─ merges the indexes of several shards with a k-way merge to pick the highest-priority keys
            └─ selects those rows and marks them "delivered" in the DB (so they aren't handed out twice)
                 └─ fills in proportion to each topic's dequeue request rate (more for topics that dequeue faster)
The Dequeue API just takes from the Prefetch Buffer and returns
```

The original describes the scope of the merge in two ways. One sentence says it has to reduce "across the shards the host owns", and the next says the Prefetch Buffer fetches the highest-priority items "across all shards". So this post does not commit to either scope.

### 2.3 lease, ack, nack

The lease starts the moment an item is dequeued. If neither an ack nor a nack arrives within the lease, the item is handled by the retry policy the customer chose.

| Policy | When the lease ends |
| --- | --- |
| at-least-once | Make it deliverable again (within the maximum retry count) |
| at-most-once | Delete it |

There is also a separate TTL: items older than a set time are deleted.

Acks and nacks have to go to the host that owns the shard. The client finds that host in Shard Manager using the shard ID inside the item ID. Acks and nacks that reach the host go into an in-memory buffer per shard, and a worker takes them out and processes them.

- ack: delete the row.
- nack: don't delete the row; set a new deliver_after. This allows exponential backoff for failing items. The client can also leave intermediate results in the metadata when it nacks.

The original also states this buffer's weakness directly. If MySQL goes down or a FOQS node dies and an ack or nack is lost, that item becomes eligible for delivery again after the lease ends. That means processing finished but the item can be delivered again, which is why consumers must be idempotent under the at-least-once policy.

### 2.4 Why pull

FOQS is pull-based: consumers take items out. The original gives the variety of workloads as the reason. Latency requirements (milliseconds to days), processing rates (tens to over 10 million per minute), priorities, and processing location (cases that must process in the region where the data is) all differ.

| | pull | push |
| --- | --- | --- |
| Advantage seen in the original | Gives consumers flexibility and keeps the queue layer simple | Sends data as soon as it is ready, so there is no discovery problem |
| Burden seen in the original | Consumers have to find where data is and dequeue at the right rate | The queue layer has to solve the problem of pushing too fast and overloading consumers |

The original says FOQS chose pull and solved the discovery problem with a routing layer. That routing layer becomes the main character of Act 2.

### 2.5 Queries that find rows by time slowed MySQL down

FOQS has several background jobs that find rows by a time column: making items whose delay has ended dequeueable, handling lease expiry, and deleting items past their TTL. For example, changing the state of items whose time has come needs a query that selects rows with `timestamp_column <= UNIX_TIMESTAMP()` using `FOR UPDATE`.

The original explains the problem with this query as follows. MySQL has to lock updates for all rows with a time earlier than now (not only the rows returned), and to do that it keeps old versions of rows in a linked list called the history list. The longer the history, the slower read queries get.

The fix was to put a lower bound on the query range. The last processed time is remembered as a checkpoint, and the condition is bounded on both sides.

```sql
WHERE <checkpoint> <= timestamp_column AND timestamp_column <= UNIX_TIMESTAMP()
```

The original says that with the range bounded on both sides, fewer rows remain as history, and both reads and updates became faster. The size of the improvement was not published as a number.

## 3. Act 2: from per-region installations to a global installation

### 3.1 What the per-region installation was

FOQS was built in 2018 because of Async's scaling problems. The first version sat on MySQL with semi-synchronous replication across three regions, and the queue servers were entirely separate per region. The 2021 post describes replication in a little more detail: replication between regions is asynchronous, and the binlog is written synchronously to another building in the same region. For a planned switchover, the primary is made read-only briefly, and the replica is promoted after it catches up. Clients picked and talked to the queue servers of the physical region they wanted.

The original also notes the advantages of this structure. Clients carried the complexity of regional outages and global load balancing, so FOQS itself was simple. Each region could scale separately, and latency was low when producers and consumers were in the same region.

### 3.2 The data was replicated, so why was it stranded?

```mermaid
graph TB
    subgraph X["Region X (disconnected)"]
        QX["Queue server X"]
    end
    subgraph Y["Region Y"]
        QY["Queue server Y<br/>(manages only its own region's shards)"]
        PY[("New primary of shard S<br/>(failed over from X)")]
    end
    QX -.->|"can't reach"| PY
    QY -.->|"S is not in my tier"| PY
```

When the primary in region X dies, MySQL promotes a replica in region Y or Z to be the new primary. That caused two problems.

- If connectivity was still up: the queue servers in region X had to send queries to a primary in another region, so cross-region latency grew to hundreds of milliseconds.
- If region X lost connectivity entirely: queue servers in other regions could not pick up that shard, because with per-region installations they couldn't own a primary from another region. The items were stranded until connectivity came back.

So in every outage, customers had to move their traffic to another region themselves, and to receive that traffic, spare capacity always had to be kept in other regions. The original also says this approach made FOQS's resources less utilized.

"The data was alive" here refers to a problem of access. Because cross-region replication is asynchronous, it does not mean every last write at the moment of an unexpected outage was preserved.

In my interpretation, this scene is the most instructive point in the post. Even if the storage's replication and failover work well, if the path to the storage (which server owns which shard) is tied to a region, the availability of the data ends up lower than the availability of the storage.

### 3.3 Following the primary

The first mechanism of the global installation is "follow the primary". Using Shard Manager's global capability, management of a shard that failed over from region X to region Y is handed to the queue servers in region Y. Data is not moved; the server that owns it is. The original says failover and the handover of management usually finish within a few seconds.

This removes both problems, stranded items and cross-region latency, at once. Clients don't have to do anything during an outage. Every shard is always reachable through some queue server, behind a single global service ID.

### 3.4 The routing service

The second mechanism is a routing service between clients and queue servers. Clients state only a "logical region preference" instead of a physical region.

| Component | What it does | When a region dies |
| --- | --- | --- |
| enqueue distributor | Holds in-memory state that maps a logical region preference to nearby MySQL shards, and picks a queue server that can accept | Instead of failing immediately because the physical region is gone, it sends to where that region's shards failed over |
| dequeue distributor | Caches the queue servers that have items to dequeue in a heap per topic, and sends dequeue requests to the right queue server | Keeps watching failed-over shards so their items can be dequeued |

### 3.5 Problems that came up during the migration

The routing service hid outages, but it created new problems when moving the largest customer, Async. The original describes two separately.

| Problem | Cause | Response |
| --- | --- | --- |
| Stale cache | As the queue tier grew, the dequeue distributor couldn't keep its cache fresh. As a result, Async's queueing latency rose and broke its latency SLO | Parallelized the aggregation that refills the cache. Refill latency dropped by almost half |
| Hot spots and starvation | The default algorithm sent requests to the top k queue servers in the cache. As traffic grew, requests piled onto the top servers (thundering herd) and the lower ones starved. Distance was part of the cache order, so it was especially bad for cross-region routing | Choose randomly within the candidates already selected by priority |

The migration itself finished in mid-2021 without downtime for internal customers. The original lists four methods: load and stress tests in a shadow environment, config-driven phased rollout (fast forward and rollback), digging in and running retrospectives as soon as problems appeared, and dashboards showing the migration state.

As a result, the original says human intervention for region-wide events became "virtually zero", and even losing an entire region is recovered automatically within seconds, transparently to clients.

### 3.6 Afterwards (the 2023 post)

In Meta's 2023 post on the Async redesign, FOQS remained as one of the stores Async can choose. Copying jobs into FOQS just for buffering went away, and a separate Delay service that retries after an arbitrary delay was added. Numbers in that post such as "trillions per day" are for Async as a whole and should not be read as FOQS numbers.

## 4. What was gained and what was lost

### 4.1 Gained (per the original)

- A queue that processes about one trillion items a day while withstanding a backlog of hundreds of billions
- Priority, delay, lease, retry policy and TTL on top of a simple storage model where one row is one item
- A structure that rides through regional outages within seconds, transparently to clients, with virtually zero human intervention

### 4.2 Lost, and remaining work (per the original)

- Acks and nacks go through an in-memory buffer, so when a node dies, items that were processed can be delivered again after the lease
- The upkeep cost of queue features: the 2023 post says the lease costs "an internal item lifecycle management system" and priority ordering costs "a secondary index on items". One row as the unit of storage is simple, but the queue features on top of it cost extra
- A new component, the routing service, and the latency and hot-spot problems its cache creates
- Per-region capacity can't be assumed. The 2021 post says failover can create large capacity imbalances between regions, and since rate limits for a specific region can't be guaranteed, per-namespace rate limits are applied globally
- Work left by the 2021 post: simultaneous failures across multiple domains (regions, data centers, racks), better load balancing and item discovery, workflows, timers and strict ordering guarantees

## 5. Walking through each failure point

| Where it broke | Result per the original |
| --- | --- |
| MySQL insert fails during enqueue | The response goes out after the insert finishes (even on failure). A success response means it was stored. The original doesn't say whether it was stored on a failure response or a lost response |
| A shard is slow or has many errors | The circuit breaker stops writes to that shard |
| The consumer dies before ack/nack | When the lease ends, at-least-once redelivers, at-most-once deletes |
| An ack/nack is lost in the FOQS buffer | Becomes eligible for delivery again after the lease ends (duplicates possible) |
| Region X's primary dies (per-region installation) | Queries go to another region's primary, cross-region latency of hundreds of ms |
| Region X loses connectivity entirely (per-region installation) | Items are stranded. Customers have to move traffic themselves |
| Region X loses connectivity entirely (global installation) | Shard management moves within seconds to the region with the new primary |

## 6. Comparison with my ledger design

This puts FOQS's answers side by side with the timer ledger from [Part 1](/en/posts/delayed-job-ledger-design/) for the same questions.

| Question | Meta FOQS | My MySQL timer ledger |
| --- | --- | --- |
| Unit of storage | One item = one MySQL row | One timer = one MySQL row |
| How rows to take are chosen | In-memory index per shard + Prefetch Buffer; taken rows are marked delivered | Take waiting rows past their firing time with `SKIP LOCKED` and mark them running |
| If it doesn't finish in time | A policy choice: redeliver (at-least-once) or delete (at-most-once) | Close as failed and don't run again. A person checks |
| A result that arrives late | Not published | Reject the ledger write by attempt number (fencing) |
| Delay | deliver_after, deferring with nack | Firing time = one second after the payment deadline |
| Cost of time-based queries | Reduced the history list problem with a checkpoint lower bound | Not measured yet |
| Storage failure | Replication to three regions (asynchronous between regions), management moves with the primary | Based on a single DB primary. Regional outages are out of scope |

Two things in this comparison were most useful to me (my interpretation).

First, what happens when a lease ends is a policy. FOQS let customers choose between "redeliver" and "delete". In terms of this table, my ledger closing an expired lease as failed is closer to at-most-once. The difference is that it isn't deleted but left as failed for a person to check. For my case, which deals with irreversible cancellations, neither "delete as if nothing happened" nor "send again" was right.

Second, the cost of queries that find rows by time. My workers also periodically look for "waiting rows whose firing time is earlier than now". I haven't measured whether the history list problem FOQS hit also occurs at my scale and with my query shape. When I measure "the point where lock waits start to bend", listed in the limitations of Part 1, FOQS's method of putting a lower bound on the query range is worth testing alongside.

## 7. Does this design fit my situation?

### 7.1 Decision matrix

The table below is my own judgment drawn from the FOQS case (my interpretation). The original explains its choices in the context of FOQS's workloads and does not present them as general principles.

| Situation | Hint from the FOQS approach |
| --- | --- |
| You already run MySQL well, and the queue needs priorities and delays | The one row = one item model is enough as a starting point |
| Consumers' processing rates and latency requirements vary widely | Pull fits. But item discovery has to be solved separately |
| The queue can build up a large backlog | Check the cost of time-column queries first. Something like a range lower bound (checkpoint) may be needed |
| The storage is replicated across regions | Check that the assignment of servers that reach the storage is not tied to a region |
| Processing results are irreversible | Don't use "redeliver" after lease expiry as is. You need idempotency on the execution side or a different policy |

### 7.2 Self-check

- [ ] If the queue's source-of-truth storage is replicated, can I say which server reaches those replicas during an outage?
- [ ] Is there anything clients have to do themselves during a regional outage? If so, has that procedure been practiced?
- [ ] Did I deliberately choose a policy for when a lease ends: redeliver, delete, or leave as failed?
- [ ] Do consumers know that a lost ack causes duplicate delivery, and are they idempotent?
- [ ] Have I measured how time-column queries slow down as the backlog grows?
- [ ] If there is routing or a cache, are there metrics to observe a stale cache and hot spots on top nodes?

## 8. What was not published, and the limits of this post

The following are not in the original.

- Implementation language, number of shards, hosts and tiers
- Circuit breaker thresholds, lease and retry defaults
- Details of the storage schema and indexes
- Before/after performance numbers for optimizations (only "almost half" for cache refill latency)
- Measured recovery time for regional outages, RTO and RPO
- Why MySQL was chosen, and comparisons with other stores
- Whether there is a mechanism that rejects late acks or results

The limits of this post:

- The analysis relies on the 2021 and 2022 posts. FOQS today may be different.
- The last paragraph of Section 3.2 and the comparison in Section 6 are my interpretation.
- The history list explanation repeats the original's explanation. I did not separately reproduce and verify MySQL's internal behavior.

## 9. FAQ

### Q. Is it really possible to process one trillion items a day with MySQL?

All the original states is the result: "about one trillion items a day on sharded MySQL". The number of shards and the hardware were not published, so this number can't be used to estimate the limit of a single MySQL server.

### Q. If the Prefetch Buffer marks rows delivered, when does the lease start?

The original only says "the lease starts when the item is dequeued". How items that are in the Prefetch Buffer but not yet dequeued are handled was not published.

### Q. If the per-region installation was that bad, why was it built that way at first?

The original also lists its advantages: the structure is simple, each region scales separately, and latency is low within a region. It reads as though at first there was one main customer (Async), and that customer could handle the complexity of outages. This last part is my interpretation.

## References

### Primary sources: design and operation

- [Meta: FOQS: Scaling a distributed priority queue (2021-02-22)](https://engineering.fb.com/2021/02/22/production-engineering/foqs-scaling-a-distributed-priority-queue/)
- [Meta: FOQS: Making a distributed priority queue disaster-ready (2022-01-18)](https://engineering.fb.com/2022/01/18/production-engineering/foqs-disaster-ready/)

### Primary sources: follow-up

- [Meta: Asynchronous computing at Meta: Overview and learnings (2023-01-31)](https://engineering.fb.com/2023/01/31/production-engineering/meta-asynchronous-computing/)

### In this series

- [Previous post: How Dropbox ATF finds lost tasks again](/en/posts/dropbox-atf-next-trigger-timestamp/)
- [Next post: Slack put Kafka in front of Redis](/en/posts/slack-job-queue-kafka-in-front-of-redis/)

### Related posts on this blog

- [Payment deadlines that keep moving: why I kept the timers in a MySQL ledger](/en/posts/delayed-job-ledger-design/)
