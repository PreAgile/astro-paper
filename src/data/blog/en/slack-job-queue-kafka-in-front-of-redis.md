---
author: Myeonsoo Kim
pubDatetime: 2026-11-04T11:00:00.000Z
title: "Slack put Kafka in front of Redis: keeping enqueue alive when execution slows down"
featured: false
draft: false
depth: deep-dive
translationKey: slack-job-queue-kafka-in-front-of-redis
series: delayed-job-case-studies
seriesOrder: 3
tags:
  - Kafka
  - Redis
  - DistributedSystems
  - Queue
  - CaseStudy
description: |
  I read Slack's 2017 post on improving its job queue. It covers the outage where one database contention filled Redis memory and stopped even job enqueue, the minimal change of putting Kafka in front of Redis instead of replacing Redis, the possibility of loss that Slack disclosed itself, and the zero-downtime migration procedure. I then compare it, including the run-record table the 2023 cron post put on top of the same queue, with my MySQL timer ledger.
---

<!--
Before publishing (not rendered)
- [ ] Reopen the originals and re-check the numbers (2017-12-06 post, revised 2020-06-25 / 2023-09-28 post)
- [ ] Sentences marked "my interpretation" don't read as facts from the original
- [ ] No comparison computed between the 2017 and 2023 numbers
-->

## Table of contents

> TL;DR
>
> Slack's job queue is used for posting messages, push notifications, URL previews, calendar reminders and billing calculations. As of the 2017 post, it handles over 1.4 billion jobs on busy days, peaking at 33,000 jobs per second.
>
> The year before, there was a major outage. Database contention slowed job execution, Redis hit its memory limit, and it could no longer accept new jobs. Dequeuing also needed free memory, so even after the database problem was resolved, the queue stayed locked and had to be freed by hand.
>
> Slack did not replace Redis; it put Kafka in front of it. Jobs pile up in Kafka first, and a relay service moves them into Redis at a set rate. When execution slows, the backlog stays in Kafka and enqueue continues. In exchange, Slack itself disclosed that it waits only for the leader's acknowledgment when writing to Kafka, so a job can be lost if a broker dies before replication.

### Evidence card

| Item | Basis |
| --- | --- |
| Primary sources | Slack engineering blog "Scaling Slack's Job Queue" (2017-12-06, revised 2020-06-25), "Executing Cron Scripts Reliably At Scale" (2023-09-28) |
| Nature of the numbers | All values as of each post's publication. No growth rate computed from the 2017 and 2023 numbers |
| Not published | Date and scope of the outage, Redis cluster size, number of workers, latency and cost numbers after the migration |

---

## 0. The database recovered, but the queue didn't move

The outage started in the database, not in the queue. Following the original's order:

```text
Resource contention in the database tier
  └─ job execution slows down
       └─ dequeue rate < enqueue rate, jobs pile up in Redis
            └─ Redis hits its configured maximum memory
                 └─ new jobs can't be enqueued → every Slack feature that relies on the job queue fails
                      └─ dequeuing needs free memory to move a job to the "processing list"
                           └─ the queue stays locked even after the DB contention clears → large-scale manual recovery
```

The last two lines are what make this outage special. Even after the cause went away, the system could not recover by itself. The place holding the backlog (Redis memory) and the resource needed to dequeue jobs (the same Redis memory) were the same.

This post follows, through the original, how Slack broke that link. I built a timer that cancels bookings past their payment deadline as a MySQL ledger ([Part 1](/en/posts/delayed-job-ledger-design/)), and I read Slack's case comparing what "the job was accepted" means.

### 0.1 Terms used in this post

| Term | Meaning in this post |
| --- | --- |
| Enqueue | The web app putting a job on the queue and getting back success or failure |
| Delivery | A job being moved from Kafka to Redis |
| Execution | A worker taking a job from Redis and processing it |
| Backlog | Jobs that pile up because the enqueue rate is faster than the dequeue rate |
| Kafkagate | A Go service that writes the web app's jobs to Kafka. A newly built component |
| JQRelay | A Go service that moves jobs from Kafka to Redis. A newly built component |
| Consul | A tool used for service configuration and locks. Here it is used for the locks with which JQRelay divides topics among instances, and for rate-limit settings |
| offset | The position in Kafka recording how far a consumer has read |

## 1. The constraints at the time

### 1.1 The life of a job in the old structure

This is the old flow, which the original introduces as a structure "familiar to anyone who has used a Redis job queue".

1. The web app builds an identifier from the job type and arguments.
2. It picks one Redis host from the hash of that identifier and the logical queue.
3. It does limited deduplication in that Redis: if a job with the same ID is already in the queue, it drops the new one; otherwise it enqueues it.
4. A fleet of workers polls Redis. When one finds a job, it moves it from the pending queue to the processing list and runs it asynchronously.
5. When done, it removes the job from the processing list. On failure, it moves the job to a retry queue and retries a set number of times; if it still fails, the job goes to a permanent failure list, which people look at and fix.

The deduplication in step 3 becomes important again later. The original wrote that many jobs depended on this behavior, so changing it was "very risky".

### 1.2 Problems found by the postmortem

The original's postmortem concluded that "continuing to scale the current system was not sustainable". It found five constraints. The one the original names directly as the cause of the outage is the first (memory); the next three read as structural constraints that can make a backlog worse (my interpretation).

| Problem | Explanation in the original |
| --- | --- |
| Memory headroom | If enqueue outpaces dequeue for long, memory runs out, and since dequeuing also needs memory, it stops |
| Adding workers backfires | More workers mean more Redis polling and load, which can push an already overloaded Redis further |
| Dequeue cost | Because of an old data structure choice, the cost of dequeuing is proportional to queue length. The longer the queue, the harder it is to drain |
| Connection topology | Every client connects to every Redis instance and has to keep that information up to date |
| Unclear guarantees | It was hard to define what the queue guaranteed, so engineers were reluctant to use it |

### 1.3 Published numbers

| Number | Value | Source |
| --- | --- | --- |
| Jobs per day | Over 1.4 billion on busy days | 2017 |
| Peak rate | 33,000 jobs per second | 2017 |
| Job execution time | A few milliseconds to a few minutes | 2017 |
| Kafka | 0.10.1.2, 16 brokers (i3.2xlarge), 32 partitions per topic, replication 3, 2-day retention | 2017 |
| Migration scope | 50 Redis clusters, 1,600 Kafka partitions (50 topics × 32 partitions) | 2017 |
| Job Queue overall | About 9 billion per day | 2023 |

The 2023 number appears in the cron post as part of introducing the Job Queue as a whole. I can't tell whether the two posts measure the same thing, so I don't divide it by the 2017 value to compute a growth rate.

## 2. Structure: breaking the link through which a backlog stops enqueue

### 2.1 What changed and what stayed the same

```mermaid
graph LR
    subgraph before["Before"]
        A1["Web app<br/>(PHP/Hack)"] -->|"enqueue"| R1[("Redis")]
        R1 --> W1["Workers"]
    end
    subgraph after["After"]
        A2["Web app<br/>(PHP/Hack)"] -->|"HTTP POST"| KG["Kafkagate (Go)"]
        KG -->|"waits only for the leader ack"| K[("Kafka<br/>2-day retention")]
        K --> JR["JQRelay (Go)<br/>Consul lock per topic, rate limit"]
        JR -->|"advance offset after a successful write"| R2[("Redis")]
        R2 --> W2["Workers (unchanged)"]
    end
```

| Role | Before | After |
| --- | --- | --- |
| Where enqueue is accepted | Redis | Kafka, via Kafkagate |
| Where the backlog piles up | Redis memory | Kafka (2-day retention) |
| Rate of putting jobs into Redis | As fast as they arrive | At the rate JQRelay is configured with in Consul |
| Execution path | Redis → workers | Unchanged |
| The app's enqueue and dequeue interface | | Unchanged |

The queue structure changed, but Redis, the execution path behind it, and the interface the app sees stayed the same. The original called this the "minimum viable change".

### 2.2 Kafkagate: the boundary of "enqueue succeeded"

Existing tools for efficiently putting jobs into Kafka from the web app (PHP/Hack) didn't fit, so Slack built Kafkagate, a stateless Go service. It accepts a topic, partition and content via HTTP POST, writes them to Kafka with the Sarama driver, and returns success or failure. The original lists three design directions.

- Availability over consistency: when writing to Kafka, it waits only for the leader's acknowledgment, not for replication to other brokers. Latency is the lowest, but there is a small risk of losing a job if a broker dies suddenly before replication. The original says this is the right choice for most of Slack's use cases, and that an option to wait for stronger consistency is being considered for important jobs.
- Simple semantics: it writes to Kafka synchronously, returning success for a job that made it into the queue and an error on failure or timeout. The original says this makes the existing semantics clearer without changing them much.
- Low latency: it sends first to the Kafkagate in the same AWS availability zone (AZ) as the host enqueuing the job, and fails over to another AZ if that doesn't work, because cross-AZ connections have higher latency and transfer costs.

This is where the meaning of "enqueue succeeded" is fixed. A success response means "the Kafka leader received it", not "replication is done". The Kafka cluster also has unclean leader election turned on. That is why the failure tests include "force-kill all three brokers to make an unclean leader get elected".

### 2.3 JQRelay: who owns it, and when is it considered handed over?

JQRelay is a stateless Go service that moves jobs from a Kafka topic to the Redis cluster corresponding to that topic.

| Topic | Explanation in the original |
| --- | --- |
| Who owns it | On start, it takes a lock on the Consul key corresponding to a topic. If it gets the lock, it moves all partitions of that topic; if it loses the lock, it releases its resources and restarts so another instance can take over. An EC2 auto-scaling group replaces dead machines. So there is exactly one relay process per topic |
| When it counts as handed over | It advances the Kafka offset only when the write to Redis succeeds |
| If Redis is unhealthy | It retries indefinitely until Redis comes back (or Redis is replaced) |
| If one job is the problem | It puts that job back into Kafka. One job's error doesn't block the whole queue, and the job is kept rather than dropped |
| Rate | It writes to Redis within the rate limit set in Consul. Consul watch applies config changes immediately |

One property follows from the offset rule (my interpretation). If the relay dies after writing to Redis but before recording the offset, the next relay writes the same job to Redis again. In other words, the Redis write of the same job can be retried. Whether that results in the job entering Redis twice depends on the deduplication below. The original doesn't say whether the limited deduplication of the old enqueue path (step 3 in Section 1.1) applies the same way on this new path.

### 2.4 Same data, different JSON

There was one place where the goal of "keep the interface unchanged" actually got caught. In the old system, the PHP web app encoded jobs as JSON and put them into Redis, and PHP workers decoded them. On the new path, JQRelay, written in Go, decodes and re-encodes the JSON in the middle.

The JSON encoders of the two languages had different defaults. Go converts `<`, `>` and `&` into Unicode escapes, and PHP escapes `/`. So the JSON representation of the same data structure differed between the two runtimes, and the original says this caused a problem that didn't exist in the old PHP-only system. It doesn't say what specific errors this difference caused.

## 3. Why add a front stage instead of replacing everything: the constraints at the time

After the postmortem, Slack named three directions.

1. Replace Redis's in-memory storage with durable storage (e.g., Kafka) to prevent memory exhaustion and job loss.
2. Build a new scheduler to raise the level of guarantees and add features such as rate limiting and priorities.
3. Decouple job execution from Redis so execution capacity can scale separately.

And it decided to go incrementally instead of doing it all at once. The first problem it chose was "write (enqueue) availability is not guaranteed while a backlog builds up".

The original says Slack also considered replacing Redis with Kafka outright, but quickly realized that would require large changes to the application logic around job scheduling, execution and deduplication. Behaviors that many jobs relied on, like the deduplication in Section 1.1, lived on the Redis side. So it chose to add Kafka in front of Redis.

In summary, what Slack solved this time is part of the first of the three directions. It did not turn Redis into durable storage; it put a durable buffer in front of it and made the rate into Redis controllable. Scheduler improvements and decoupling execution remained future goals in the original's conclusion.

## 4. Testing and migration

### 4.1 Load tests and failure tests

Before going live, the Kafka cluster was load-tested at the expected production rate and sized to have headroom even when one broker dies or leadership changes. The following failure tests were run, and the original says all behaved as expected and met the availability goal.

- Shut down one broker, both forcibly and gracefully
- Shut down two brokers in the same AZ, both forcibly and gracefully
- Force-kill all three brokers to make an unclean leader get elected
- Restart the cluster

The original says the purpose of these tests was to understand how Kafka failures show up in the application (connection failures, failed enqueues, missing jobs, duplicate jobs, and so on). It did not publish how many of each actually appeared.

### 4.2 From double writes to rollout by job type

1. Double writes: put jobs on both the old path (Redis) and the new path (Kafka). JQRelay runs in shadow mode and drops every job it reads from Kafka. This safely tests the new enqueue path with real traffic.
2. Correctness check: count the jobs passing each segment, web app → Kafkagate, Kafkagate → Kafka, Kafka → Redis, and compare.
3. Heartbeat canaries: put a canary job into each of the 1,600 Kafka partitions every minute, monitor the flow and the time it takes to arrive end to end, and alert on it.
4. Rollout: after correctness was confirmed, it was turned on only inside Slack for a few weeks, and when there were no problems, turned on for customers one job type at a time.

The initial principle of no "stop the world" cutover and no irreversible migration shows directly in this order.

## 5. What was gained and what was lost

### 5.1 Gained (per the original)

- Protection of the infrastructure from Redis memory exhaustion: even when a backlog builds, the web app keeps a high enqueue rate and jobs pile up in Kafka. Operators can match JQRelay's rate to the dequeue rate or stop putting jobs into Redis entirely.
- Finer-grained operational tools: configurable rate limits, and durable storage for when enqueue exceeds execution capacity
- Clearer enqueue semantics: success if it made it into the queue, an error on failure or timeout

The original reports these results only qualitatively. There are no numbers for latency, cost or outage counts after the migration.

### 5.2 Lost, and remaining work (per the original)

- A loss window: since it waits only for the leader's acknowledgment, a job can be lost if a broker dies before replication. Unclean leader election is also on.
- More components: Kafkagate, Kafka, JQRelay and Consul were added as components job delivery depends on. I see that as more places that can fail (my interpretation). The JSON difference between the two languages is a new problem the original states directly.
- A cap on the backlog: Kafka retention is 2 days. How a longer backlog is handled was not published.
- Remaining work: a stronger consistency option for important jobs, tying JQRelay's rate limit to Redis memory capacity, and improvements on the scheduling and execution side

## 6. Walking through each failure point

| Where it broke | Result stated in the original, or derived from it |
| --- | --- |
| Execution slows and a backlog builds (before) | Redis memory fills, enqueue fails, and dequeuing stops too |
| Execution slows and a backlog builds (after) | The backlog piles up in Kafka and enqueue continues. Operators control the rate into Redis |
| Kafkagate's write to Kafka fails or times out | The web app gets an error |
| The broker dies after the leader received it, before replication | The job can be lost (a risk the original acknowledges) |
| Redis goes down | JQRelay retries indefinitely. The offset does not advance |
| The relay dies after writing to Redis, before recording the offset | The same job can enter Redis again (my interpretation) |
| One job keeps erroring | That job is put back into Kafka so it doesn't block the whole queue |
| A job keeps failing in the worker | Retried a set number of times, then the permanent failure list, a person checks (per the description of the old structure. The original doesn't say whether the new structure is the same) |

## 7. The 2023 follow-up: splitting scheduling, execution and overlap prevention

The 2023 cron post is a case of using the same Job Queue for a different problem. Originally, Slack's cron ran on a single server that held every script and one crontab. As scripts and data grew, it coped by moving to bigger servers, but with one server, a single provisioning, replacement or configuration problem could stop the whole service.

The new structure is split into three components.

| Component | What it does |
| --- | --- |
| Scheduled Job Conductor (Go, on Kubernetes) | Reads cron strings as is and decides when to run. Among several pods, only one schedules, via leader election; the rest stand by |
| Job Queue | Takes one script as one job and actually runs it. Hands the compute and memory load to a system that already handles heavy load |
| Vitess table | Creates one row per run and moves its state through enqueued → in progress → done. Before a new run, it checks for an active run so runs don't overlap, and it is the data behind the run-status view |

Two judgments recorded in the original are interesting. Letting several pods schedule together would remove the single point of failure, but "keeping the nodes in sync would be more of a headache than a help", so only one schedules. And the old system used Linux flock to make sure only one instance of a script ran, but scripts that took longer than their interval could overlap. In the new system, that job belongs to the run-record table, not the queue.

The original doesn't say whether the check and the insertion of the new row are one atomic operation, or how an in-progress row is recovered if a run dies midway.

## 8. Comparison with my ledger design

| Question | Slack | My MySQL timer ledger |
| --- | --- | --- |
| What "accepted" means | The Kafka leader received it. A loss window before replication | MySQL commit |
| Where the backlog piles up | Kafka (2-day retention) | Waiting rows in the ledger table |
| Rule for handing over to execution | Advance the offset only after a successful Redis write | A worker takes rows with `SKIP LOCKED`, marks them running, and commits |
| When the same job arrives twice | The old path does limited deduplication by ID. Whether it applies on the new path was not published | Version comparison; the same deadline doesn't create a new row |
| Failed jobs | Retried a set number of times, then the permanent failure list, a person checks (per the description of the old structure) | Closed as failed without retry, a person checks |
| Preventing overlapping runs (2023 cron) | Check for an active row in the run-record table | One waiting row per booking, guaranteed with a row-range lock |

In my interpretation, the biggest lesson in the Slack case is "deciding what enqueue success means". For latency, Slack defined "the leader received it" as success and wrote down the price, a loss window, in its post. My ledger defines a MySQL commit as success. Neither is the right answer; each is a choice made according to what you can afford to lose.

The 2023 run-record table is similar in shape to my ledger. One run is one row, and its state progresses. But since Slack did not publish the atomicity of the check and insert or how recovery works, I can't say it gives the same guarantees.

## 9. Does this design fit my situation?

### 9.1 Decision matrix

The table below is my own judgment drawn from the Slack case (my interpretation).

| Situation | Hint from Slack's approach |
| --- | --- |
| A memory-based queue stops even enqueue when backlogged | Before replacing the execution store, just putting a durable buffer and rate control in front of it can protect enqueue |
| Many jobs rely on subtle behaviors of the existing queue (deduplication, etc.) | Adding a front stage is less risky than a full replacement. But check whether components in between re-encode the data |
| Enqueue latency matters a lot | Waiting only for the leader's acknowledgment is an option. First check whether the jobs can tolerate a loss window |
| Not a single job may be lost | You need settings that wait for replication, or a different store |
| Periodic runs must not overlap | A run-record table is also better than a lock file at showing state. The atomicity of check and insert has to be designed yourself |

### 9.2 Self-check

- [ ] Is the place holding the queue's backlog the same as the resource needed to dequeue jobs? If so, a backlog can block dequeuing
- [ ] Can I say exactly what "enqueue succeeded" means (commit, leader received, replication complete)?
- [ ] If a component in between re-serializes jobs, have I tested encoding differences between runtimes?
- [ ] Do I know the points where the handover rule between stages (when it counts as handed over) can create duplicates?
- [ ] Is there a shadow mode to test the new path with real traffic, and per-segment count comparison?
- [ ] Have I decided what happens when the backlog outlasts the buffer's retention period?

## 10. What was not published, and the limits of this post

The following are not in the original.

- The exact date, duration and scope of the outage (the original only says "about a year ago")
- Redis memory size and cluster size, number of workers
- Throughput, latency, cost and outage-count numbers after the migration
- How deduplication applies on the new path
- How this queue handles delayed jobs (run at a set time) or unscheduling
- The double-write period and the full rollout schedule
- In the 2023 cron run-record table, the atomicity of check and insert, and how stuck runs are recovered

The limits of this post:

- The analysis relies on the 2017 post (revised 2020) and the 2023 post. Slack's system today may be different.
- The possibility of duplicates in Section 2.3, the marked row in Section 6, and Sections 8 and 9.1 are my interpretation.
- This case is about backlog protection and migration rather than delayed jobs. Some parts are hard to compare directly on the same axis as the other posts in the series.

## 11. FAQ

### Q. Why not just give Redis more memory?

The original says the system had been scaled up every time it hit CPU, memory or network limits. But the postmortem saw that if enqueue outpaces dequeue for long, memory eventually runs out, and the structure itself, where dequeuing also needs memory, was the problem. If enqueue keeps outpacing dequeue, I think more memory only delays that point (my interpretation).

### Q. Doesn't putting Kafka in front mean jobs are never lost?

The original doesn't say that. Kafka prevents enqueue failures caused by memory exhaustion, but Slack itself disclosed that because Kafkagate waits only for the leader's acknowledgment, there is a small risk of losing jobs to a broker failure before replication.

### Q. So did Slack's job queue end up becoming Kafka?

Kafka did go into the front of the enqueue path, but Kafka did not replace Redis. The 2023 post also describes jobs going through Kafka to Redis and then to workers.

## References

### External case primary source: the job queue

- [Slack: Scaling Slack's Job Queue (2017-12-06, revised 2020-06-25)](https://slack.engineering/scaling-slacks-job-queue/)

### External case primary source: follow-up

- [Slack: Executing Cron Scripts Reliably At Scale (2023-09-28)](https://slack.engineering/executing-cron-scripts-reliably-at-scale/)

### In this series

- [Previous post: Meta FOQS used one MySQL row per queue item](/en/posts/meta-foqs-mysql-priority-queue/)

### Related posts on this blog

- [Payment deadlines that keep moving: why I kept the timers in a MySQL ledger](/en/posts/delayed-job-ledger-design/)
