---
author: Myeonsoo Kim
pubDatetime: 2026-11-05T11:00:00.000Z
title: "Airbnb Dynein cut the scheduler's job down to one thing: \"send it to SQS when the time comes\""
featured: false
draft: false
depth: deep-dive
translationKey: airbnb-dynein-dynamodb-scheduler
series: delayed-job-case-studies
seriesOrder: 4
tags:
  - DynamoDB
  - SQS
  - DistributedSystems
  - Scheduler
  - CaseStudy
description: |
  I read Dynein, the delayed job system Airbnb published in 2019, through the original post and the public code. I follow how Airbnb dropped Quartz, which used seven queries to schedule one job, and cut the scheduler's job down to one thing: "find rows past their time and send them to SQS". I then compare, against my MySQL timer ledger, where the boundaries of unscheduling and duplicate dispatch fall in that reduced structure.
---

<!--
Before publishing (not rendered)
- [ ] Reopen the original and re-check the numbers (2019-12-10 post)
- [ ] Re-check public code line numbers against commit 2b3164a
- [ ] Check that "possible path derived from the code" and "my interpretation" markers don't read as facts from the original
- [ ] Check that both the text and the table say the cost figure uses assumed numbers
-->

## Table of contents

> TL;DR
>
> Airbnb ran its job queue on Resque and ran into job loss, the limits of a single Redis, and interference between services. So it built Dynein, which uses SQS as the queue and has a separate scheduler for delayed jobs. The first scheduler was Quartz. But in Airbnb's setup, Quartz used 4 SELECTs and 3 INSERTs to schedule one job, and one r4.8xlarge RDS instance topped out at 1,000 jobs per second (500 scheduled, 500 dispatched).
>
> Instead of fixing Quartz, Airbnb cut the scheduler's job down to two steps: on every cycle, find jobs that are due; send the jobs found to that service's SQS queue. A job becomes one DynamoDB row, and only the partition worker that changes its state from `SCHEDULED` to `ACQUIRED` with a conditional update sends that job.
>
> The public code has conditions that aren't in the original post. Unscheduling succeeds only while the row is `SCHEDULED`. Stuck jobs are recovered based on the "scheduled time", not the "time it was acquired". If recovery runs while a job whose scheduled time is older than the recovery threshold is being sent, the same job can be sent again. Dynein promised at-least-once from the start, so this duplication does not contradict that promise.

### Evidence card

| Item | Basis |
| --- | --- |
| Primary source | Airbnb tech blog "Dynein: Building an Open-source Distributed Delayed Job Queueing System" (Andy Fang, 2019-12-10) |
| Public code | [github.com/airbnb/dynein](https://github.com/airbnb/dynein) commit `2b3164a` (2020-01-07). The repository is now archived |
| Nature of the numbers | All values as of the original's publication. The original says the cost figure uses "assumed numbers". A p95 deviation under 10 seconds is a requirement, not a measurement |
| Not published | Production traffic, the actual latency distribution, actual cost, the migration period, differences between the public code and Airbnb's internal code |

This post distinguishes three kinds of statements. **The original's description** is what Airbnb's post says. **The public implementation** is what I confirmed in the public code. **Possible paths derived from the code** and **my interpretation** are things I worked out myself; I don't know whether they actually happened in Airbnb's production.

---

## 0. Seven queries to schedule one job

Dynein's first scheduler was Quartz. Airbnb ran important jobs on Quartz for years, and the original says Quartz ran jobs at their set times well. The problem was scale.

```text
More services use Dynein
  └─ scheduler DB load grows
       └─ one r4.8xlarge RDS instance tops out at 1,000 jobs per second (500 scheduled + 500 dispatched, excluding immediate jobs)
            └─ coped by running several instances. Operational burden and cost grow
                 └─ the cause is query amplification. Scheduling one job takes SELECT 4 + INSERT 3
                      └─ each query is useful, but Dynein doesn't use those features
```

The last line is where this case starts. Quartz features such as recurring schedules were never used in Dynein. All Dynein needed was one thing: "send a set message to SQS at a set time".

These numbers are the limits of a setup where Airbnb ran Quartz with most of its locking turned off. They should not be read as a general performance limit of Quartz.

I built a timer that cancels bookings past their payment deadline as a MySQL ledger ([Part 1](/en/posts/delayed-job-ledger-design/)). In this post I compare how Dynein and my ledger handle unscheduling and duplicate dispatch.

### 0.1 Terms used in this post

| Term | Meaning |
| --- | --- |
| Immediate job | The original's category for a job to run within 15 minutes. Dynein passes it straight to SQS |
| Delayed job | The original's category for a job to run later than that. It goes through the scheduler |
| Inbound queue | An SQS queue that holds delayed jobs briefly before they go into the scheduler |
| Service queue | The SQS queue read by the service that actually processes the job. Each service has its own |
| Scheduler pod | A pod that finds due jobs and sends them to service queues. Inside it, partition workers work per partition |
| Partition | The unit the schedule table is split into. One value of the DynamoDB partition key |
| Conditional update | A DynamoDB write that does "change to Y only if the state is X" in one step. The original calls it Compare-And-Set |
| `SCHEDULED`, `ACQUIRED` | The two states of a schedule table row: waiting, and taken by a partition worker and being sent |
| Unscheduling | Removing the scheduled dispatch of a job registered in the schedule table. The original's "unscheduling". Different from what my ledger calls an airline booking cancellation |

## 1. The constraints at the time

### 1.1 Why Resque stopped fitting

Airbnb ran jobs on a Resque cluster and Resque Scheduler, built long ago for the monolith. As it moved toward splitting into services (SOA), the original lists four problems.

- **It is at-most-once.** There is no guarantee that a job gets delivered.
- **It is tied to one Redis.** Resque can't use Redis cluster mode, so the memory and network of a single Redis are the limit.
- **Services interfere with each other.** Most jobs run on the monolith's worker cluster. One bad job can stall a large share of the workers.
- **Unscheduling in Resque Scheduler is expensive.** All scheduled jobs are kept in Redis, and deleting one scheduled job means searching through all pending jobs. So Airbnb tightly limited data size and delay, and restricted use of the unscheduling API.

There was also an in-house MySQL system for long delays. It gave stronger delivery guarantees and audit records, but in the original's words it was built "for consistency rather than scalability".

### 1.2 Seven requirements agreed with the teams

| Requirement | What the original says |
| --- | --- |
| Reliability | No data loss when the system dies or restarts. Every job delivered at least once |
| Scalability | Must scale horizontally |
| Isolation | One service's queue overflowing doesn't affect other services' processing |
| Timing accuracy | Deviation from the scheduled time under 10 seconds at p95 |
| Queue features | Per-message success/failure acknowledgment, dead letter queue, per-service worker pools |
| Ease of use | Developers don't need to know which scheduler or queue is used |
| Unscheduling | A schedule can be unscheduled "at any time" with a unique ID issued by the queue |

The last row is a requirement. As Section 5 shows, in the public code "at any time" comes with a condition.

### 1.3 Published numbers

| Number | Value | Nature |
| --- | --- | --- |
| Quartz throughput limit | 1,000 jobs per second on one r4.8xlarge RDS instance (500 scheduled + 500 dispatched, excluding immediate jobs) | The limit of the setup at the time, as reported by Airbnb |
| Quartz scheduling cost | SELECT 4 + INSERT 3 per job | Airbnb's analysis |
| DynamoDB scheduling cost | One PUT (1 WCU) | Capacity estimate given in the original |
| DynamoDB dispatch cost | Read, state update, delete (in the original's words GET, SET, DELETE. 2 WCU + 1 RCU) | Capacity estimate given in the original |
| Cost comparison | The same 1,000 jobs per second at less than a third of the cost | Calculated from AWS public pricing. The figure uses "assumed numbers", not production usage |
| Timing accuracy | p95 deviation under 10 seconds | A requirement. Whether it was met was not published |
| Immediate job boundary | 15 minutes | The path split described in the original |

Dynein's overall production throughput was not published. The original only says the "transactions per second are very high".

## 2. The scheduler only sends

### 2.1 The whole flow

```mermaid
graph LR
    S["Service (client library)"] --> API["Dynein service"]
    API -->|"immediate job"| SQ["Service queue (SQS)"]
    API -->|"delayed job"| IN["Inbound queue (SQS)"]
    IN -->|"read at a steady rate"| API2["Dynein service"]
    API2 -->|"write row (SCHEDULED)"| DB[("DynamoDB schedule table")]
    DB -->|"query due rows"| SCH["Scheduler pod"]
    SCH -->|"send"| SQ
    SQ --> W["Service workers"]
```

SQS handles the queue, and the scheduler handles only "when to send". The original quotes a sentence from Quartz's official documentation: "Quartz is not a job queue, although it can act like one at small scale." Bundling the scheduler and the queue into one system causes trouble with things like long-running jobs. Ownership is a problem too. If Quartz workers also run service logic, either the queue team has to own the whole cluster, or each service has to run its own cluster.

The original gives four reasons for choosing SQS. Creating a new queue costs almost nothing, so each service can have its own queue. They had never actually hit a throughput limit. It guarantees at-least-once. Dead letter queues, per-message acknowledgment, access control and encryption at rest come built in. In exchange, they accepted weak ordering guarantees and the fact that it is not a product meant to be used as storage, like Kafka.

### 2.2 Immediate jobs just wrap SQS

Jobs to run within 15 minutes are passed straight to SQS by Dynein. There were three reasons not to let services write to SQS directly: metrics can be collected broadly, it can be tied into Airbnb's rate-limiting and backpressure systems, and it uses the same API as delayed jobs.

In the public implementation, "passed straight" does not mean "run right away". The policy-selection function `TimeUtils.getPreferredSchedulePolicy` picks immediate send when the delay is 0, SQS's message delay feature (`SQS_DELAYED`) when it is above 0 and under 15 minutes, and the scheduler when it is 15 minutes or more. The server rejects `SQS_DELAYED` requests over 15 minutes (`Scheduler.java`).

### 2.3 The inbound queue is a write buffer in front of the scheduler

Delayed jobs go into the inbound queue first. The Dynein service reads this queue at a steady rate and writes to the schedule table. The original lists two roles for this queue: it absorbs small write spikes, and when something goes wrong it shows up immediately as a backlog metric.

The original includes one graph from a real incident. When the Dynein service briefly lost its connection to Quartz, a backlog built up in the inbound queue, and when the connection came back it drained quickly. The original says no human intervention was involved and no jobs were lost. This incident is a single case from the Quartz era, before the move to DynamoDB. It is not proof that nothing is lost across storage failures in general.

The idea of a durable buffer between accepting and running jobs is the same as in the [Slack case](/en/posts/slack-job-queue-kafka-in-front-of-redis/). Dynein put that buffer in front of the scheduler.

### 2.4 One row in the schedule table is one delayed job

One row in the schedule table is one delayed job.

| Field | The original's description | Public implementation |
| --- | --- | --- |
| Partition key | A random ID attached to each job | `floorMod(associatedId, 1024)` with `floorMod(..., maxShardId)` applied again |
| Sort key | Scheduled time + UUID | `scheduledTime(ms)#jobToken`. The token contains a UUID |
| State | Starts as "Scheduled" | `SCHEDULED` or `ACQUIRED` |
| Body | Job content | Serialized `DyneinJobSpec` |

Because the sort key starts with the scheduled time, "rows in this partition earlier than now" are queried by partition key and scheduled-time range. If the result exceeds the query limit, it queries again right away. A row's state changes as follows.

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED: PUT (read from the inbound queue and written)
    SCHEDULED --> ACQUIRED: due. Only the partition worker whose conditional update succeeds
    ACQUIRED --> [*]: after a successful SQS send, delete only if ACQUIRED
    ACQUIRED --> SCHEDULED: try to revert after a failed SQS send
    ACQUIRED --> SCHEDULED: stuck job recovery (public implementation)
    SCHEDULED --> [*]: unscheduling (delete only if SCHEDULED)
```

The key sentence in the original is short: before sending a due job, change its state to `ACQUIRED` with a conditional update, and send it only if that update succeeds. The original calls this optimistic locking. Even if two partition workers query the same row at the same time, only one succeeds in changing the state.

Scheduling one job uses one PUT, fewer than the seven queries Quartz uses to schedule. But this compares the number of storage operations; it is not a comparison of the total cost of processing one job.

### 2.5 Repartitioning to match the number of pods

Quartz needed the list of schedulers written into a configuration file at startup. That made it hard to add or remove schedulers, and harder still on Kubernetes, where pods change far more often than EC2 hosts. Running it as a StatefulSet was an option, but the original explains that StatefulSets are hard to operate and didn't solve the dynamic scaling problem at the time either.

The Dynein scheduler runs as an ordinary Deployment (ReplicaSet). The original describes it like this: each pod watches the ReplicaSet it belongs to and computes its own partitions from the list of pods and their names alone. When pods are added or removed, it switches to the new partition list.

The public implementation is slightly different. Instead of a "watch", it queries again 30 seconds after the previous query finished (`WorkerManager.start`). Pods don't coordinate their query times. It sorts the names of Ready pods and takes the contiguous range that matches its own position (`K8SConsecutiveAllocationPolicy`). When the partition list changes, it stops all partition workers and starts them again.

## 3. Which constraints led to this choice

The original's reasons for dropping Quartz come down to four.

| Reason | What the original says |
| --- | --- |
| Query amplification | SELECT 4 + INSERT 3 per schedule. Each query has a purpose, but Dynein doesn't use those features |
| Static scheduler list | The number of schedulers is hard to change, which makes capacity planning hard |
| Coupling of queue and scheduler | If jobs run on Quartz workers, both organizational options are bad |
| Broad API | Lots of repetitive configuration, and it's hard to make every service follow best practices |

Airbnb did not just use Quartz as is. It turned off most of the locking, attached several schedulers to one table, and scaled out to several RDS instances. What remained as the bottleneck after all that was query amplification. The features Airbnb needed and the features Quartz provided were different. The original says it judged that adapting Quartz to these needs would take considerable time.

So it built a new scheduler with fewer features but able to scale a lot. The original says this query pattern works on any database with a single index on the scheduled-time column. It explains that DynamoDB fits this query pattern well, and adds that any key-value store with prefix range queries, such as RocksDB or MySQL, could also be used.

In my interpretation, the biggest lesson in this case is "writing down the job you need in one sentence". Because few features were needed, the features of a general-purpose scheduler could be cut.

## 4. What was gained and what was lost

### 4.1 Gained (per the original)

- **Cost.** It calculated that the same 1,000 jobs per second could be handled at less than a third of the cost of RDS. The comparison is based on AWS public pricing, and the figure uses assumed numbers, not production usage.
- **Scaling.** It says it can scale without manually splitting data across multiple tables or instances. This is the original's claim; no load test results were published.
- **Seasonal adjustment.** Instead of sizing large instances for the peak, DynamoDB throughput is adjusted to seasonal load. Changing RDS instance types was seen as "too complex and error-prone".
- **No change for users.** It says the user interface stayed the same during the move from Quartz to the DynamoDB scheduler, and internal users kept the same delivery guarantees.

### 4.2 Conditions on ordering and duplicates

- **Ordering.** SQS has weak ordering guarantees. The original chose SQS knowing this.
- **Duplicates.** Dynein is at-least-once. The same job can arrive twice, so the processing side must be idempotent. That this is a necessary condition of the design is my interpretation; the original doesn't say whether Airbnb's services were made idempotent.

Ordering and duplicates are not the price of dropping Quartz. Both are conditions already accepted when SQS was chosen as the queue. Airbnb left those conditions as they were and slimmed down the scheduler.

## 5. Making the original concrete with the public code

The original and the public code mostly agree. Below are the places the original doesn't mention, or where the public code is more specific. Whether the public code is the same as Airbnb's internal version can't be known.

| Topic | The original's description | Public implementation |
| --- | --- | --- |
| Partition key | A random ID, so load is equal across all partitions | Determined by the `associatedId` the caller passes. The default is `-1`, so every job that doesn't pass one lands in the same partition (`PrepareJobRequest`, `JacksonTokenManager.generateToken`) |
| Unscheduling | Unschedule at any time (requirement) | `deleteJob` deletes only when the state is `SCHEDULED`. It fails in the `ACQUIRED` state. Once recovery makes it `SCHEDULED`, it can be deleted again (`DynamoDBScheduleManager.deleteJob`) |
| Send failure | Not mentioned | If the SQS send fails, it tries to revert `ACQUIRED` to `SCHEDULED` (`PartitionWorker.dispatchToDestination`) |
| Stuck jobs | Not mentioned | `recoverStuckJobs` reverts `ACQUIRED` rows to `SCHEDULED`. When a partition worker starts, it targets rows whose scheduled time is earlier than `now + L`; after that, every L, rows earlier than `now - L`. In the example configuration, L (`recoverStuckJobsLookAheadMs`) is 60 seconds |
| Partition reassignment | Watches the ReplicaSet | Re-queries the list of Ready pods 30 seconds after the previous query finished |

The public table has no acquired time, owner, or attempt number. So the recovery function checks only the scheduled time and the state.

## 6. Walking through each failure point

| Where it broke | Result | Basis |
| --- | --- | --- |
| The connection to the scheduler's store drops | Delayed jobs pile up in the inbound queue and are processed when the connection returns | The original (a single case from the Quartz era) |
| Two partition workers query the same row at the same time | Only the one whose conditional update succeeds sends it | The original, public implementation |
| The pod dies after changing to `ACQUIRED`, before sending | If recovery succeeds, it returns to `SCHEDULED` and is sent again | Public implementation |
| The pod dies after sending, before deleting the row | It can be sent once more after recovery | Public implementation (within the scope of at-least-once) |
| Unscheduling comes later than the `ACQUIRED` update | That unscheduling request fails and does not stop delivery | Public implementation |
| Periodic recovery runs while a job whose scheduled time is older than L is being sent | Recovery reverts it to `SCHEDULED` first, and if it is still in that state when the first send tries to delete it, the delete fails because of the "only if `ACQUIRED`" condition. The remaining row can be sent again on the next query | Possible path derived from the code |
| A partition worker restarts because of partition reassignment | If the recovery at startup reverts to `SCHEDULED` an `ACQUIRED` row that another worker (or its own worker before it stopped) is still sending, it can be sent again | Possible path derived from the code |

The last two rows of the table happen like this. The periodic recovery threshold is "scheduled time older than L". If an outage delays jobs by more than L, even a row that was just acquired meets this threshold. Recovery during partition reassignment uses `now + L` as its threshold, which is even wider. In both cases, the recovery function can't tell whether a row is stuck or being sent. When a partition worker stops, it waits for the executor to terminate, but it neither waits for in-flight SQS sends to complete nor cancels them.

I don't know whether these paths actually happened in Airbnb's production. Duplicate dispatch is possible on both paths, and that does not contradict the at-least-once that Dynein promised. Whether this behavior was chosen as a deliberate tradeoff can't be told from the code alone.

## 7. Comparison with my ledger design

This lays out, side by side with the timer ledger from [Part 1](/en/posts/delayed-job-ledger-design/), only the four questions where this case diverges.

| Question | Airbnb Dynein (public implementation) | My MySQL timer ledger |
| --- | --- | --- |
| A job that has already been taken | Unscheduling fails in the `ACQUIRED` state | When the deadline changes, only the waiting row is closed. A running row is left alone |
| The basis for judging a job stuck | Scheduled time (no record of acquired time or owner) | The lease. Extended periodically while running |
| The result of a run that comes back late | Delete if `ACQUIRED` at the end. Send attempts aren't distinguished, so it can also delete a row a new attempt has taken | Reject the ledger write if the attempt number and `RUNNING` state don't match (fencing). The result is dropped and a person checks |
| Who absorbs duplicates | The processing service (at-least-once) | The cancellation API rejects bookings already cancelled, and a request with an unknown result is not sent again |

The front half of the two designs is the same: one job is one row, and the state is changed conditionally so that only one executor takes it. What differs is how recovery and late results are handled.

What Dynein sends is an SQS message. If the processing side handles duplicates safely, sending once more doesn't repeat the same effect. Whether Airbnb's services were built that way was not published. The public implementation decides what to recover from the scheduled time alone. What my timer calls is an airline booking cancellation, and an airline booking cancellation can't be undone. So a request with an unknown result was not sent again automatically.

In my case, the risk of a duplicate call was high. So I judged stuck runs by the lease, and blocked late ledger writes with the attempt number and the state (my interpretation).

## 8. If you want to borrow this design

To slim down a scheduler the way Dynein did, three things need checking first (my interpretation).

1. Is the job you need really just "send a message to a queue at a set time"? If you need recurring schedules, dependencies between jobs, or tracking of run results, you have to build that much back.
2. Is it fine for the processing side to receive the same message twice? If not, you have to design deduplication and a resend policy on the processing side separately.
3. Is it fine for unscheduling to work "only in the `SCHEDULED` state"? If execution must be stopped even after delivery to SQS, the processing side needs a mechanism that checks validity before running.

If you use the public code as is, you need to check that `associatedId` values spread evenly, so jobs are split across partitions. If you don't pass one, or pass only values with the same remainder, jobs land in one partition.

## 9. What was not published, and the limits of this post

The following are not in the original.

- Dynein's overall production throughput and job counts
- The actual distribution of deviation from the scheduled time (p95 under 10 seconds is a requirement)
- Actual billed costs (the figure uses assumed numbers)
- How long the move from Quartz to the DynamoDB scheduler took, and the procedure
- How the internal code differs from the public code, and how `associatedId` is actually passed
- Whether Dynein is still in use (the public repository is archived)

The limits of this post:

- The analysis relies on one original post and the public code as of a January 2020 commit.
- The last two rows of Section 6 are possible paths derived by reading the code. I did not run and reproduce them.
- The last paragraph of Section 3, the idempotency condition in Section 4.2, the interpretive paragraph in Section 6, and Sections 7 and 8 are my interpretation.

## 10. FAQ

### Q. Can't schedules longer than 15 minutes be done with SQS alone?

SQS message delay is [at most 15 minutes](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-delay-queues.html). The policy-selection function in the public code picks immediate send when the delay is 0, SQS delay when it is under 15 minutes, and the scheduler when it is 15 minutes or more. The public API also lets the caller choose the policy directly.

### Q. Couldn't they have tuned Quartz?

They already had. They turned off most of the locking, attached several schedulers to one table, and scaled out to several instances. What remained as the bottleneck after that was query amplification, and the original judged that adapting Quartz to Airbnb's tradeoffs would take considerable time.

### Q. Why SQS and not Kafka?

The original gives reasons for choosing SQS, but it did not publish any evaluation or experiment comparing it with Kafka. The reasons given are that queues can be created per service at almost no cost, throughput, the at-least-once guarantee, and features like dead letter queues. The original mentions Kafka as "a product used as storage" and says it accepted that SQS is not meant for that.

## References

### External case: primary sources

- [Airbnb: Dynein: Building an Open-source Distributed Delayed Job Queueing System (2019-12-10)](https://medium.com/airbnb-engineering/dynein-building-a-distributed-delayed-job-queueing-system-93ab10f05f99)
- [airbnb/dynein public code (commit 2b3164a)](https://github.com/airbnb/dynein/tree/2b3164a)

### Secondary source

- [InfoQ: Airbnb Releases Dynein (2019-12-31)](https://www.infoq.com/news/2019/12/dynein-job-queue-airbnb/)

### In this series

- [Previous post: Slack put Kafka in front of Redis](/en/posts/slack-job-queue-kafka-in-front-of-redis/)

### Related posts on this blog

- [Payment deadlines that keep moving: why I kept the timers in a MySQL ledger](/en/posts/delayed-job-ledger-design/)
