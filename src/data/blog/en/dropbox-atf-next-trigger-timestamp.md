---
author: Myeonsoo Kim
pubDatetime: 2026-11-04T09:00:00.000Z
title: "How Dropbox ATF finds lost tasks again: writing the next check time with every state change"
featured: false
draft: false
depth: deep-dive
translationKey: dropbox-atf-next-trigger-timestamp
series: delayed-job-case-studies
seriesOrder: 1
tags:
  - DistributedSystems
  - Scheduling
  - AsyncTask
  - CaseStudy
  - Architecture
description: |
  I read Dropbox's 2020 write-up of ATF, its async task framework. It covers the design where the "next check time" in the store brings a task back even when the queue or an executor loses it, the two mechanisms that prevent concurrent execution and the timing assumption they rely on, and what was not made public. I then compare it with my MySQL timer ledger.
---

<!--
Before publishing (not rendered)
- [ ] Reopen the original and re-check the numbers and the state table (2020-11-11 post)
- [ ] Sentences marked "my interpretation" don't read as facts from the original
- [ ] Reference links
-->

## Table of contents

> TL;DR
>
> Dropbox built ATF (Async Task Framework) to merge the async task systems that each team had built on its own. As of the November 2020 post, it scheduled 9,000 tasks per second and was used by 28 teams.
>
> The core of the design is one sentence: "Every time a task's state changes, also write the next check time to the store." Whether the queue loses a message or an executor dies, if the state hasn't changed by that time, the poller picks the task up again. So the components in between are allowed to lose tasks.
>
> There is a price. Tasks run at least once, so task code must be idempotent. The second mechanism that prevents concurrent execution relies on a timing assumption: "the heartbeat timeout is longer than three failed heartbeats."

### Evidence card

| Item | Basis |
| --- | --- |
| Primary source | Dropbox tech blog, "How we designed Dropbox ATF: an async task framework" (Arun Sai Krishnan, 2020-11-11) |
| Follow-up source | Dropbox tech blog, post on the evolution of the async platform (2025-01-21). The name ATF does not appear |
| Nature of the numbers | All values as of publication. Design requirements, guarantees and operating values are listed separately |
| Not checked directly | Code, configuration values, incident records. Dropbox has not published them |

---

## 0. Where do tasks get lost?

Count the places an async task passes through between being scheduled and being run: the server that accepts the schedule request, the store that keeps the task, the poller that pulls out tasks whose time has come, the queue, the process that takes from the queue and hands to an executor, and the process that actually runs it. If any one of them dies while holding a task, the task can disappear without being recorded anywhere.

Dropbox's ATF post faces this problem head on. Its table lists, for each state, how a task can be lost: "the queue loses data, or the controller dies after taking it from the queue but before claiming it", "the controller dies after claiming", and "the executor dies".

This post follows, through the original, how ATF covered all of these cases with a single rule. I built a timer that cancels bookings past their payment deadline as a MySQL ledger ([Part 1](/en/posts/delayed-job-ledger-design/)), and I read ATF as a case that blocked the same problem at a different place.

### 0.1 Terms used in this post

| Term | Meaning in ATF |
| --- | --- |
| lambda | A callback that implements the work. Example: sending email |
| task | One run of a lambda. One scheduled job |
| collection | A group of tasks within one lambda. Example: password-reset emails within sending email |
| next trigger timestamp | The time written in the store: "look at this task again at this time" |
| claim | Marking a task exclusively as "I'm taking this" just before running it |
| at-least-once | A task runs at least once, but may run more than once |
| RPC (gRPC) | Calling a function on another server across the network. ATF's components call each other with gRPC, the RPC framework made by Google |

## 1. The constraints at the time

### 1.1 Why it was built

The starting point in the original was an organizational problem. ATF was built to replace "the async systems that various engineering teams used on their own", reducing duplicated work, incompatibility and legacy dependencies. The post also says there was no open-source or commercial product that fit their use cases and scale. It does not say which products were compared or by what criteria.

### 1.2 Published numbers

| Number | Value | Nature |
| --- | --- | --- |
| Tasks per second | 10,000 from the start | Design requirement |
| Task types | About 100 from the start | Design requirement |
| Teams using it | At least 24 from the start | Design requirement |
| Scheduled tasks per second | 9,000 | Operating value at publication |
| Teams using it | 28 (elsewhere in the text, "nearly 30") | Operating value at publication |
| Use cases | Over 100 | Operating value at publication |
| Execution latency | 95% start within 5 seconds of the scheduled time | Guarantee |
| Schedule-acceptance availability | 99.9% | Guarantee |
| Polling interval | 2 seconds | Operating setting (the pseudocode in the text says "every second") |

Guarantees are values the system promises, not measurements. The actual latency distribution and failure rates were not published.

### 1.3 What it promised and what it asked of users

ATF lists five guarantees: at-least-once execution, no concurrent execution of the same task, isolation between lambdas, the latency above, and the availability above.

In return, it asks three things of the teams that write lambdas.

- Idempotency: the same task may run more than once.
- Resilience: a running process can die at any time and the task may run again on another host.
- Terminal status signals: report success, fatal failure and retriable failure accurately. Otherwise, infinite retries result.

These three requirements are the premise that kept ATF's design simple. Part of the responsibility for preventing duplicates was handed to the task code.

## 2. Structure

```mermaid
graph LR
    C["Client"] -->|"Schedule RPC"| FE["Frontend"]
    FE -->|"create entity + assoc"| ES[("Edgestore<br/>(task store)")]
    SC["Store Consumer<br/>(polls every 2 seconds)"] -->|"tasks past their next check time"| ES
    SC -->|"one queue per lambda x priority"| Q["SQS"]
    Q --> CT["Controller<br/>(1 per host)"]
    CT -->|"ClaimTask"| HSC["Heartbeat and<br/>Status Controller"]
    EX["Executor"] -->|"NextWork"| CT
    EX -->|"Heartbeat, results"| HSC
    HSC -->|"update state and next check time"| ES
```

There are seven components.

| Component | What it does |
| --- | --- |
| Frontend | Accepts schedule requests and creates tasks in the store |
| Task Store (Edgestore) | The source of truth for tasks. Dropbox's internal metadata store |
| Store Consumer | Polls the store periodically and puts tasks whose time has come onto queues |
| Queue (AWS SQS) | A buffer between the Store Consumer and the Controller. One queue per lambda and priority pair |
| Controller | One per worker host. Takes from the queue, keeps tasks in an in-process priority queue, and answers executor requests |
| Executor | Several threads repeat "get the next work, run it" |
| HSC | Accepts claim, heartbeat and result requests and updates the store |

Both the Controller and the Executor are pull-based. Work is not pushed in; the side that does the work takes it.

All calls between components are gRPC. Collecting the calls that appear in the original:

| gRPC call | From → To | What it does |
| --- | --- | --- |
| Schedule | Client → Frontend | Schedule a task |
| NextWork | Executor → Controller | Ask for the next work |
| ClaimTask | Controller → HSC | Mark this task as taken by me |
| Heartbeat | Executor → HSC | Report that it is still running |
| SetResults (TaskStatus) | Executor → HSC | Record the run's result |

### 2.1 Two kinds of objects in the store

Edgestore stores entities and associations (assocs), and indexes can only be placed on assoc attributes. So ATF stores one task in two parts.

- entity: the task's state and the payload needed to run it
- assoc: scheduling information such as the next check time

The Store Consumer queries the indexed assocs to find tasks whose "next check time is earlier than now". The store's constraint (indexes only on assocs) effectively decided the data model.

## 3. The core: write the next check time with every state change

The sentence in the original that sums up the design is this one.

> Every state update in the lifecycle of a task is accompanied by an update to the next trigger timestamp in the assoc.

Each time the state changes, a time is written along with it: "if the task hasn't moved to the next state by this time, pull it out again." Here is the state table from the original.

| Task state (entity) | Assoc state | Next check time | What is assumed once this time passes |
| --- | --- | --- | --- |
| new | new | Scheduled time | A new task whose time has come |
| enqueued | started | Enqueue time + enqueue timeout | The queue lost data, or the controller died after taking it but before claiming |
| claimed | started | Claim time + claim timeout | The controller died after claiming |
| processing | started | Last heartbeat + heartbeat timeout | The executor died |
| retriable failure | started | Time computed by backoff | Retriable failure. Exponential backoff |
| success | completed | None | Done |
| fatal_failure | completed | None | Done |

```mermaid
stateDiagram-v2
    [*] --> new: Schedule
    new --> enqueued: scheduled time passed, put on queue
    enqueued --> claimed: controller claims
    claimed --> processing: execution starts
    processing --> success
    processing --> fatal_failure
    processing --> retriable_failure
    retriable_failure --> enqueued: backoff time passed, back on queue
    enqueued --> enqueued: enqueue timeout exceeded, back on queue
    claimed --> enqueued: claim timeout exceeded
    processing --> enqueued: heartbeat timeout exceeded
    success --> [*]
    fatal_failure --> [*]
```

What this table does fits in one line: "the components in between are allowed to lose tasks." If the queue loses a message, if the controller dies, if the executor dies, the source of truth for the task stays in the store. And that source of truth records "when to look again". The original also says that even if a task falls off the execution path because of transient RPC failures or outages in Edgestore or SQS, the at-least-once guarantee is unaffected "thanks to timeouts and the Store Consumer's re-polling".

A transient RPC failure is a gRPC call failing briefly: the receiving server is restarting, it is overloaded and responds too late so the call times out, or the network drops for a moment. Applied to the state table, it looks like this (these are not examples given in the original; I applied the state table to them).

- If the Controller takes a task from SQS and then the ClaimTask call fails, the task has left the queue but has not been claimed. The store still says enqueued, so it goes back on the queue after the enqueue timeout.
- If the result-recording call (SetResults) fails, the store stays at processing. After the heartbeat timeout it is pulled out again, and a task that already finished runs one more time.

As in the second case, some failed RPCs are ones where the work already happened on the other server. The sender sees a failure, but the work is done. ATF chose to run again in such cases, and that is why it requires lambdas to be idempotent.

### 3.1 What one line of the poller does

In the original's pseudocode, the Store Consumer's job is three lines.

```text
repeat every second:
1. poll tasks ready for execution from task store
2. push tasks onto the right queues
3. update task statuses
```

"Tasks ready for execution" in line 1 is a mix of three kinds.

```text
assoc query: next check time <= now
  └─ new tasks due for their first run (new)
  └─ tasks whose retry backoff time has passed (retriable failure)
  └─ tasks that fell off somewhere (enqueued, claimed, processing, but past the timeout)
       └─ all three go back on the queue through the same single query
            └─ when queued, the state and next check time are rewritten (line 3)
```

Running new tasks, retrying, and recovering from failures are all handled by the same single query. There is no need for a separate "dead task reaper".

## 4. How concurrent execution is prevented

If at-least-once execution is guaranteed by pulling tasks out again, the opposite risk appears: a task that is still running is assumed dead and pulled out again. ATF also listed "no concurrent execution of the same task" as a guarantee, and uses two mechanisms together.

First, exclusive claims. A task can only be claimed while it is enqueued, and claiming puts it in the exclusive claimed state. A retried task goes back to enqueued when it is put back on the queue.

Second, executor self-termination. The original explains directly when this is needed. If a long-running task is executing but only its heartbeats keep failing, the heartbeat timeout passes, the Store Consumer pulls the task out again, and another worker can claim it and run it at the same time. So an executor process terminates itself after three consecutive heartbeat failures. And the heartbeat timeout is set well longer than three consecutive failures.

```text
Executor A: running ─ heartbeat fails ─ fails ─ fails → terminates itself
Store:      ─────────── heartbeat timeout ─────────────────┤ only after this can it be pulled again
Executor B:                                                 └ claim, run
```

### 4.1 The assumption this mechanism relies on (my interpretation)

The second mechanism holds only if an order is kept: "the executor terminates itself" must happen before "the store pulls the task out again after the timeout". The original guarantees this by setting the timeout long enough.

In my interpretation, this order rests on the assumption that the executor process is alive and moving enough to count heartbeat failures. If the whole process stops because of a long GC pause or a host freeze, it can neither count failures nor terminate itself while stopped. If the timeout passes in the meantime, another worker can take the task. This is the same shape as the problem Martin Kleppmann pointed out in his post on distributed locking. The original does not deal with such pauses, and it does not say whether the store rejects late writes with a number (a fencing token).

I think this gap is better read as a choice than as a flaw in ATF. Because ATF requires idempotency from lambdas, the system as a whole behaves correctly even if a task occasionally runs twice, as long as the result is the same.

## 5. What was gained and what was lost

### 5.1 Gained (per the original)

- Simple recovery from failures in the components in between: failures of the queue, the controller and the executor are all handled by one rule, "pull it out again once the next check time has passed".
- Isolation: each lambda gets its own worker cluster, its own queues and its own scheduling quota. Within one lambda, each priority gets its own queue and scheduling bandwidth.
- Separation of operational responsibility: the worker cluster is owned by the team that owns the lambda, which manages deployment and capacity itself.
- Tunable latency: the polling interval mostly determines latency, so latency can be adjusted by changing the interval.

### 5.2 Lost, and remaining work (per the original)

- A floor on latency: being poll-based, it accepted a few seconds of latency. The original says ATF's use cases didn't need very low latency.
- Infinite retries: when a lambda bug put tasks into infinite retries that took up scheduling bandwidth, the framework owners had to step in by hand. The response was to pause that lambda or drop the tasks. The original lists a dead letter queue, to which tasks would move after the maximum retries, as future work.
- Feature scope: at the time, only one-off runs were supported, and periodic runs were future work. Chaining, scheduling the next task from inside a task, was possible, but with no framework-level visibility or control.

### 5.3 Afterwards (the 2025 post)

In its January 2025 post on the evolution of its async platform, Dropbox wrote that it routes more than 30 million tasks per minute and supports more than 400 product use cases. The same post also says that "some key components, such as the delayed event scheduler, had already reached their throughput limits". However, the name ATF does not appear in that post. So these numbers can't be read as ATF's growth, and that limit can't be taken as a limit of ATF's design.

## 6. Walking through each failure point

This section lays out who brings a task back when it falls off at each point.

| Where it broke | State of the source of truth at that moment | Who brings it back | Result |
| --- | --- | --- | --- |
| The queue loses the message | enqueued | Store Consumer after the enqueue timeout | Back on the queue |
| The controller dies after taking it, before claiming | enqueued | Same | Back on the queue |
| The controller dies after claiming | claimed | Store Consumer after the claim timeout | Returns to enqueued and goes back on the queue |
| The executor dies while running | processing | Store Consumer after the heartbeat timeout | Runs again. Partial results of the run may remain |
| It ran, but died before recording the result | processing | Same | The same task runs once more. Idempotency protects the result |
| The executor is alive but only heartbeats fail | processing | The executor terminates itself after three failures, then re-polling | Runs once more |

The last three rows are the price of ATF choosing "at least once". If a task has external side effects, those side effects can happen twice, and stopping that is left to the lambda's idempotency.

## 7. Comparison with my ledger design

This puts ATF's answers side by side with the timer ledger from [Part 1](/en/posts/delayed-job-ledger-design/) for the same questions.

| Question | Dropbox ATF | My MySQL timer ledger |
| --- | --- | --- |
| Source of truth for a task | An entity and assoc in Edgestore | A row in the MySQL ledger table |
| How tasks to run are found | Poll assocs whose next check time has passed | Take waiting rows past their firing time with `SKIP LOCKED` |
| How a stuck run is handled | Pull it out again after the timeout and rerun | Close it as failed when the lease ends and don't run it again |
| An old executor that comes back late | Claims and executor self-termination. Relies on a timing assumption | Reject the ledger write by attempt number (fencing) |
| Responsibility for duplicate runs | The lambda's idempotency | A policy of not resending, and the cancellation API's state rejection |
| Cancelling an individual task | Not in the post. Pause or drop per lambda and collection | When the deadline changes, close the waiting row and write a new one |

The biggest difference is "does a stuck run get rerun?" ATF reruns it, because it could require idempotency from task code. In my case, the result was an irreversible external cancellation, and the target had no contract to filter duplicate requests. So I chose the opposite. The two answers to the same problem split not on the kind of store but on "can the target tolerate duplicates?"

## 8. Does this design fit my situation?

### 8.1 Decision matrix

| Situation | Does the ATF approach fit? |
| --- | --- |
| Tasks are idempotent and a few seconds of latency is acceptable | It fits well |
| Several teams write their own tasks, and per-team isolation and separation of operational responsibility are needed | It fits well |
| Task results are irreversible and the target can't filter duplicate requests | Using rerun-based recovery as is, is risky. The retry policy has to change |
| Scheduled tasks need to be changed often or cancelled individually | Can't be judged from the published design. A separate design is needed |
| Millisecond-level latency is needed | Being poll-based, it doesn't fit |

### 8.2 Self-check

- [ ] Is the result the same if a task runs twice? If there are external side effects, does that side filter duplicates?
- [ ] For every component a task passes through, can I say where the task's source of truth remains when that component dies?
- [ ] Does the source of truth hold a "time to look again"? If not, who finds tasks that fell off?
- [ ] If preventing concurrent execution relies on a timing assumption, have I considered the case where the whole process stops?
- [ ] Is there something that breaks infinite retries (maximum retries, a dead letter queue)?
- [ ] Do the polling interval and the acceptable latency match?

## 9. What was not published, and the limits of this post

The following are not in the original. I did not fill them in with guesses.

- Implementation language, host and cluster scale
- Configuration values such as each timeout, backoff, and the maximum number of retries
- How the Store Consumer is partitioned to run on multiple machines
- Whether there is an API to cancel an individual task
- The actual latency distribution, incidents, and retry rates
- The procedure for moving from the existing per-team systems to ATF
- Whether there is a fencing mechanism on the store side

The limits of this post:

- The analysis relies on a single 2020 post. Dropbox's system today may be different.
- The comparisons in Section 4.1 and Section 7 are my interpretation. Dropbox did not explain it that way.
- Without access to the code, I reconstructed the behavior from the original's sentences and state table alone.

## 10. FAQ

### Q. Wouldn't it be simpler to put delayed messages on a queue instead of polling?

The original uses the queue only as a buffer, not as the source of truth. That is also why the state table explicitly lists the case where the queue loses a message. If the queue were the source of truth, a task the queue lost would have nowhere to be recovered from.

### Q. Doesn't writing the next check time on every state change increase writes?

It does. Every state change updates the entity and the assoc together. The original does not give a number for this cost. In my interpretation, this cost bought the simplicity of not having to build separate recovery logic for the components in between.

### Q. Why three heartbeats?

The original only gives the value three and the condition that the timeout is well longer than three failures. The reasoning behind the value was not published.

## References

### Primary sources

- [Dropbox: How we designed Dropbox ATF: an async task framework (2020-11-11)](https://dropbox.tech/infrastructure/asynchronous-task-scheduling-at-dropbox)
- [Dropbox: Evolving our infrastructure through the messaging system model in Dropbox (2025-01-21)](https://dropbox.tech/infrastructure/infrastructure-messaging-system-model-async-platform-evolution)

### In this series

- [Next post: Meta FOQS used one MySQL row per queue item](/en/posts/meta-foqs-mysql-priority-queue/)

### Design sources

- [Martin Kleppmann: How to do distributed locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)

### Related posts on this blog

- [Payment deadlines that keep moving: why I kept the timers in a MySQL ledger](/en/posts/delayed-job-ledger-design/)
