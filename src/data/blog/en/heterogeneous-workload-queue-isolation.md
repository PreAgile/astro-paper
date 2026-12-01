---
author: Myeonsoo Kim
pubDatetime: 2026-07-31T13:00:00.000Z
title: "Not losing work when the queue is full: backpressure lessons from 6,397 rejections"
featured: true
draft: false
depth: deep-dive
translationKey: heterogeneous-workload-queue-isolation
series: heterogeneous-workload-pipeline
seriesOrder: 1
tags:
  - Backend
  - Architecture
  - RabbitMQ
  - Queue
  - Backpressure
  - Idempotency
  - DistributedSystems
description: |
  During a real production stretch where browser work was saturated, 6,397 publishes were rejected as queue-full over three days. This post walks through how a bounded queue, publisher confirms, rescheduling and stale recovery turned "can't accept this now" into a traceable state transition instead of silent loss.
---

## Table of contents

> **TL;DR**
>
> External jobs that drive a browser can fall behind. Login can take a while, the external service can slow down, and the worker's CPU and memory can saturate first. If the producer keeps accepting work without limit at that point, the queue stops being a safety net and becomes **a list of promises with no known execution time**. Jobs that wait too long find their sessions expired, their scheduling conditions changed, and the external state different.
>
> In production, during the three days we hit this limit, 6,397 publishes were rejected. The rejections themselves are not the point. Jobs the broker rejected were moved back to `RESERVED` in the DB so the next dispatch could decide on them again. In the opposite case, such as a connection error, where the broker may already have received the message, I did not republish right away. That choice trades fast recovery for a lower risk of duplicate external writes.
>
> Starting from that production incident, this post explains how I kept "could not accept", "could not confirm delivery" and "consumer stopped" as distinct state transitions so nothing was lost silently. The mock load tests are a secondary check that reproduces this policy before deployment. They are not the evidence for this post.

## 0. Where it started: the queue actually filled up

There is a batch that processes scheduled external jobs. It picks the work from the DB and publishes it to a message broker, and workers take messages one at a time to log in, run a browser, and make the external request.

In production there was a period when the workers could not keep up. The queue's ready-message limit was 10,000, and from June 13 to June 15, **6,397** new publishes were rejected with `queue full`.

| Date | Queue-full publish rejections |
| --- | ---: |
| June 13 | 2,405 |
| June 14 | 3,262 |
| June 15 | 730 |
| Total | **6,397** |

At first it can look better to push all 6,397 into the broker: finish the intake quickly and let the workers drain it later at their own pace. For work bottlenecked on browser logins and external calls, that intuition is dangerous.

```text
Accept unlimited work beyond processing capacity
  → workers drain slower than work arrives
  → time spent waiting in the queue keeps growing
  → scheduled times, sessions and external target state change
  → no way to know whether "run it later" still means the original request
```

A growing queue depth is not just a bigger number. It is accumulated **uncertainty debt** from work that has not run yet. For an idempotent read whose external state does not change over time, that debt can be fairly small. For scheduled external writes or session-dependent work, the longer it waits, the higher the cost of failure and the risk of duplication.

So in this case, refusing to accept more work was not a failure. It was the safe answer. In this incident, rejection was not loss. It was a signal that showed the boundary of the promises the system could keep right now.

<details>
<summary><b>(Intro) Why a queue does not make processing faster on its own</b> (expand)</summary>

A queue briefly absorbs the speed difference between producer and consumer. If a worker handles 100 jobs per second and a producer puts in 1,000 jobs in a short burst, the queue lets the worker process them in order.

But if the producer keeps putting in 1,000 per second and the worker keeps handling only 100 per second, the queue cannot remove the difference. It only keeps growing the wait time. That is why a queue needs a product and operations decision: "how long can a job wait and still be worth accepting?"

</details>

## 1. There were three options at first

Once I decided to cap the queue, there were three possible options.

| Option | When the queue is full | Advantage | Problem for this work |
| --- | --- | --- | --- |
| Unbounded backlog | Keep accepting | Simple producer | The meaning of old jobs and the recovery time degrade without limit |
| Drop old jobs | Discard messages at the head | New requests get in quickly | Scheduled work and external-write results can disappear silently |
| Reject new jobs | Return the new publish as failed | The caller knows immediately that it was not accepted | Needs state transitions for rescheduling and failure handling |

This system chose the third. When the queue exceeds 10,000 ready messages, new publishes are rejected with `reject-publish`.

That does not mean "it's fine to lose work". It means the opposite. The producer knows exactly that the job did not get into the broker, and it must move the DB state back to `RESERVED`, or mark it failed once the retry limit is exceeded.

> It is better to record explicitly that work was not accepted than to record work you could not accept as a success.

RabbitMQ's `x-max-length` applies to ready messages. Unacknowledged messages that a worker has already received and is processing do not count toward the limit. This difference matters. The 10,000 is not the system's total concurrent throughput. It is **the cap on backlog inside the broker that has not yet been delivered to a consumer**.

## 2. State transitions that keep rejection from becoming loss

Once you choose rejection, broker configuration alone is not enough. The job state left in the DB has to match the broker's outcome.

Simplified, the job states covered in this post look like this.

```mermaid
stateDiagram-v2
    [*] --> RESERVED: "scheduled time reached"
    RESERVED --> QUEUED: "job claimed and task recorded"
    QUEUED --> RUNNING: "broker publish confirm"
    QUEUED --> RESERVED: "queue full NACK"
    QUEUED --> RESERVED: "re-decided after stale recovery"
    QUEUED --> FAILED: "retry limit exceeded or bad input"
    RUNNING --> COMPLETED: "completion result applied"
    RUNNING --> FAILED: "terminal result"
```

The most important question here is not "did the publish fail?"

> Do I know for certain, right now, that the broker did not receive the message?

The state transition depends on the answer.

| Publish result | Accepted by broker | What the DB does | Republish immediately |
| --- | --- | --- | --- |
| publisher confirm | Definitely accepted | `RUNNING` | No |
| queue-full NACK | Definitely not accepted | Move back to `RESERVED` | No; re-decided at the next dispatch |
| Bad input | Cannot be sent | `FAILED` | No |
| connection error | Unknown | Leave as `QUEUED` | No; recovered after the stale boundary |

### 2.1 A queue-full NACK is the relatively easy failure

If the queue is full and the broker sends a NACK, the producer knows the message did not enter the queue. In that case the `QUEUED` task does not have to be marked failed. It can be moved back to its original scheduled state.

The next dispatch does not check whether the queue has space. It simply tries a new publish again. If the queue is still full, it gets another NACK and the retry count goes up. Once a fixed limit is exceeded, it is marked as a permanent failure, which prevents an endless re-enqueue loop.

### 2.2 A connection error is the most dangerous failure

A connection error is different from a NACK. After the message was sent, the broker may have accepted it, and then the connection dropped before the confirm came back. If the producer decides "it failed, send it again", the broker can end up holding the same task twice.

For an external read, duplication may be relatively harmless. But for work with side effects, such as posting a comment on an external platform, the same request can run twice. So the current dispatcher stops publishing the rest of the batch after a connection error and leaves the tasks it has already created as `QUEUED`.

If a completion result arrives later, the task moves to a terminal state normally. If no result arrives and enough stale time passes, only then is it rescheduled. The delay is inconvenient, but it is safer than "republish immediately at a moment when you don't know whether it was delivered".

<details>
<summary><b>(Deep) What publisher confirms and consumer acks each confirm</b> (expand)</summary>

A publisher confirm is a contract between the producer and the broker. It confirms whether the broker accepted the publish. It does not confirm whether a consumer ran the job, whether the external service completed the request, or whether the result was written to the DB.

A consumer ack is a contract between the consumer and the broker. It lets the broker delete the delivery only after the consumer decides it has processed the message. If the consumer exits before acking, the broker can deliver the message again.

Neither one substitutes for the other. So broker acceptance, external execution and result persistence must not all be called the same "success".

</details>

## 3. Why I did not retry immediately

When the queue is full or the connection drops, the common reaction is `retry`. But without deciding "when", "which failures" and "who" retries, retry amplifies the pressure.

```text
consumer is slow, queue fills up
  → producer retries immediately
       → publishes to the same queue again
            → same NACK or connection pressure
                 → retry storm
```

This system splits retries into three layers.

| Failure | Who retries | When | Why |
| --- | --- | --- | --- |
| queue-full NACK | The next dispatch | After rescheduling | A definite signal that it can't be accepted right now |
| broker connection error | stale recovery | After enough observation time | It may already have been accepted |
| DB/forwarding error while processing the result | The result consumer | Limited redelivery | The external work is done; only applying the result needs to be redone |
| Malformed input | Nobody retries | Terminal immediately | The same input can never succeed |

This post only goes deep on the first two rows. Retries in the result consumer and idempotency of external side effects are the subject of the next post. Narrowing the scope is what makes the reasons for the current choices visible.

## 4. What the production incident recovered, and what it gave up

What I needed to look at in this incident was not just queue depth. I had to check together whether rows that got `queue full` went back to wait for their next chance, whether rows left in `QUEUED` by an interruption right before publish were not stranded forever, and whether the same external write was not sent twice too eagerly.

### 4.1 First response: rejected jobs went back to the scheduled state

A queue-full NACK is a failure where the broker tells you clearly that it **did not take** the message. So in this case the job was not marked failed but moved back to `RESERVED`. Instead of calling a separate API to check the broker's free capacity, the next dispatch publishes again and lets the broker's confirm decide whether it was accepted.

In the production logs over the same three days, **5,345** jobs were rescheduled through this path.

| Date | Queue-full rejections | Rescheduled |
| --- | ---: | ---: |
| June 13 | 2,405 | 2,020 |
| June 14 | 3,262 | 2,717 |
| June 15 | 730 | 608 |

The two numbers do not have to match. One dispatch handles several jobs, and rescheduling only happens after the retry limit and the row's current state are checked again. The important invariant is simpler: **a job that got a NACK must not disappear as if it succeeded; it must stay in the DB in a state where the next decision can be made**.

### 4.2 Second response: an interruption right before publish was not republished immediately

A connection error is harder than a NACK, because the broker may have accepted the message and only failed to return the confirm. Republishing immediately in that case can duplicate an external write.

So only jobs that stayed in `QUEUED` for a long time became stale recovery targets. This path closes the existing task as failed and then reschedules the reply, applying the retry-count limit as well. Over the same production period, **27,205** jobs were recovered from stale `QUEUED` and dispatched again.

| Date | Stale recovery |
| --- | ---: |
| June 13 | 23,882 |
| June 14 | 2,560 |
| June 15 | 763 |

This number does not mean "27,205 jobs were lost". It is the number of times jobs that stayed in `QUEUED` too long, because of a process stopping before publish, an unconfirmed publish, a deployment boundary and so on, were re-decided under the operational policy. Without this instrumentation, I could not have told whether the work left behind a large backlog was merely delayed or stranded.

### 4.3 The boundaries that keep recovery from becoming a new bottleneck

Stale recovery is powerful but dangerous. If it also revives work that is legitimately taking a long time, it can produce the same external call twice. So the current boundaries are these.

- Jobs in `RUNNING` are never republished automatically, because the broker may already have accepted them.
- Only `QUEUED` jobs are reclaimed after a set time, to close the window where an interruption before publish leaves a job stranded.
- Reclaiming also has to pass the retry limit, so a continuously saturated broker does not cause endless rescheduling.
- A failure while processing the result does not rerun the original external work; the result consumer redelivers it a limited number of times.

This design is less about "rerun it quickly" and more about "know which stage's failure to rerun, and on what grounds".

### 4.4 The mock load tests are a regression harness that reproduces the incident

I did not delete the repository's runbooks for a 3,000-job burst, a 12,000-job queue-full and a consumer crash. But their role is now clear. They are not material that proves the 6,397 production rejections in place of the logs. They are a regression check that the next change does not break this boundary.

- With 12,000 inputs, do publishes over the limit show up as NACKs?
- Do NACKed rows end up rescheduled or in an explicit terminal failure?
- If a consumer stops before acking, does the broker delivery survive?

The production logs say what pressure actually arrived, and the mocks let the same failure be repeated safely on the next code change. One does not replace the other.

## 5. The cost of the current choices

A bounded queue is not a feature that processes work faster. It is a feature that reveals sooner the moment you can't accept more. That brings these costs.

| Choice | What you get | Cost |
| --- | --- | --- |
| Reject new publishes | No unbounded backlog, early overload signal | Needs rescheduling and failure states, plus user feedback |
| publisher confirm | Tells whether the broker accepted it | Publish latency and connection-error ambiguity |
| stale recovery | Fewer immediate duplicate republishes | Recovery from real loss is slower |
| manual ack | Redelivery after a consumer crash | The handler must cope with duplicate deliveries |
| Retry limit | No infinite loop | Produces terminal failures that a person has to investigate |

The stale time in particular must not be an arbitrary timeout. It has to be long enough that, even adding up the slowest normal worker processing time, the external call timeout, the result delivery delay and the consumer restart time, a normal job is not republished. If it is too long, on the other hand, real loss is discovered late. This value is not a code constant; it is a policy that has to be re-tuned from operational measurements.

## 6. Self-check list

1. State explicitly whether a full queue drops messages, drops the oldest ones, or rejects new publishes.
2. Do not treat an explicit broker rejection and a connection error as the same publish failure.
3. Draw, in one state diagram, which state the original DB row is left in on queue-full.
4. Decide separately the retry count, the next retry time and who performs the transition to terminal failure.
5. Don't look only at queue depth; look at queue age, NACK count, stale recovery count and terminal failure count together.
6. Inject consumer crashes both before and after the ack.
7. Decide whether "could not accept" is shown to the user as a result they can retry, or whether the system reschedules it.

### Decision matrix

| Situation | Queue policy | State after publish failure | Retry immediately | Watch out for |
| --- | --- | --- | --- | --- |
| Reads that mean the same even when old | Limit or TTL | Retryable | Possible, with limits | Needs a freshness criterion |
| Scheduled external writes | bounded + reject-publish | Rescheduled or terminal failure | Avoid | Duplicate side effects |
| Broker acceptance confirmed | Running state after confirm | `RUNNING` | No | Handle the result-loss path separately |
| Acceptance ambiguous | Preserve state | Stay `QUEUED` | Avoid | Needs stale recovery |
| Bad input | Validate before entering the queue | `FAILED` | No | Distinguish from the DLQ |

## 7. Limits: this post does not prove a comment was posted exactly once

What the current design proves is the job lifecycle between the broker and the workers. The following are not yet answered by this post.

- Is the same comment posted exactly once on the external platform?
- How do you remove the crash window between the DB state change and the broker publish?
- At how many workers does the browser host saturate?
- Can different platforms share the same queue?
- Do multiple dispatcher instances avoid claiming the same job at the same time?

These limits are not failures. They are scope. The next post covers "if a message arrives twice and the response is lost, can the external effect and the DB state still be left exactly once?" That post has to verify the task ID, compare-and-set on state transitions, the external request identifier and the retry policy separately.

## 8. FAQ

### Q. If I make the queue bigger, won't there be fewer rejections?

You can delay the point of rejection. But if producer inflow stays faster than the consumer's processing rate, the backlog and wait time eventually grow again. Queue size does not create throughput. It should be set to the maximum wait time over which the work can keep its meaning.

### Q. Isn't it faster to retry immediately on queue-full?

If the queue is full because consumers are degraded, an immediate retry adds the same pressure. You need to wait for room through rescheduling and the next dispatch, or through an explicit backoff. Without a cap on repetitions, it becomes a retry storm.

### Q. If there is a publisher confirm, hasn't the job run safely?

No. A confirm is confirmation that the broker accepted it. Worker execution, external call success and writing the result to the DB are separate steps. Without this distinction you end up mishandling connection errors and the risk of duplicate external side effects.

### Q. Doesn't redelivery after a consumer crash cause duplicate execution?

It can. Manual ack is a contract that chooses duplicate delivery over loss. How to prevent duplicate effects is covered in the next post through the task ID and idempotency of external side effects.

### Q. If there is a DLQ, why not send every failure there?

Because they differ. A queue-full is "can't accept now", so it can be rescheduled. A connection error leaves delivery ambiguous, so it needs observation time. A bad input will not succeed no matter how often you retry. A DLQ is the path for investigating terminal failures that do not recover even if the same input is processed again.

## 9. Closing: I limited the size of the promise, not the size of the queue

In this design, 10,000 is not a performance target. It is the cap on how long the system will promise "I'll run this eventually" for work the workers have not taken yet.

An unbounded backlog delays failure. But a delayed failure comes back after sessions, scheduled times and external state have changed, so its cause is harder to find and recovery costs more. An explicit rejection, by contrast, is inconvenient, but it leaves the fact "this can't be accepted now" as a state transition and as an observable metric.

> I limited the queue not to accept less work, but to avoid recording promises I couldn't keep as if they had succeeded.

## References

### Internal implementation and verification records

- Bounded queue and publisher-confirmed publish policy
- State transitions for scheduled-job claim, queue-full rescheduling and stale recovery
- Failure-injection scenarios: 3,000-job burst, 12,000-job queue-full, consumer crash, DLQ audit
- Limited retries and terminal-failure classification in result processing

### RabbitMQ official documentation

- [Queue Length Limit](https://www.rabbitmq.com/docs/maxlength): queue length counted in ready messages, and `reject-publish`
- [Consumer Acknowledgements and Publisher Confirms](https://www.rabbitmq.com/docs/confirms): separating broker acceptance from consumer processing confirmation
- [Consumer Prefetch](https://www.rabbitmq.com/docs/consumer-prefetch): cap on in-flight deliveries before ack
- [Dead Letter Exchanges](https://www.rabbitmq.com/docs/dlx): the dead-letter path for terminal failures
