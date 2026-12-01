---
author: Myeonsoo Kim
pubDatetime: 2026-08-01T01:00:00.000Z
title: "A browser worker is neither a CPU worker nor an I/O worker: the capacity boundary set by the tail of job duration"
featured: true
draft: false
depth: deep-dive
translationKey: browser-worker-capacity-boundary
series: heterogeneous-workload-pipeline
seriesOrder: 3
tags:
  - Backend
  - BrowserAutomation
  - CapacityPlanning
  - Queue
  - Observability
  - Operations
description: |
  The bottleneck of a browser worker could not be explained by CPU or network alone. Starting from an operational signal, 1,129 force-releases of the per-account session lock over 60 days, this post traces how the long tail of browser processes, pages, proxies and external responses turns into queue backlog, and lays out the criteria for judging capacity.
---

## Table of contents

> **TL;DR**
>
> It is tempting to think a browser worker, like an ordinary CPU worker, can be fixed by adding more of them. But browser work is governed by CPU, memory, page lifecycle, proxies, login state and external response time together. If any one of them takes long, the worker slot stays occupied and the work behind it waits in the queue.
>
> In the production logs, the per-account session lock was force-released 1,129 times over the last 60 days. That does not directly mean the number of browser crashes or incidents. But it is a strong signal that work longer than a normal completion kept recurring, and that the lock timeout was acting as a backstop rather than as part of the normal flow.
>
> The conclusion of this post is not to add more workers. You have to decide together **which work holds a slot for a long time, what debt the work waiting for that slot builds up in the queue, and when to stop accepting new work**.

### What this post verified

| Item | Evidence |
| --- | --- |
| Observed signal | 1,129 session lock force-releases over the last 60 days |
| Nature of the work | Browser process, page, login, proxy and external response together decide when a slot finishes |
| Reading of the bottleneck | A force-release signals long work; it is not on its own evidence of CPU saturation |
| Existing measures | Per-account serialization, fan-out cap, timeout backstop, browser/process cleanup |
| Link to the queue | When slot occupancy gets longer, the consumer drain rate drops and the backlog grows |
| Not verified | An absolute maximum number of concurrent browsers computed from per-host CPU and RSS alone |

---

## 0. Where it started: the timeout did not make the worker faster

Settling session ownership does not make the work faster. Running one job at a time per account reduces page conflicts, but while an earlier job takes long, the later ones have to wait.

In production, this wait showed up as lock force-releases: 1,129 in 60 days. On some days there were more than 100 in a single day.

This number must not be read as "the browser died 1,129 times". A force-release is the count of times the backstop fired, which exists so that long work does not leave a permanent wait line. The work can keep running in the real browser even after the forced release.

So this metric says one thing.

> Work that lived longer than the timeout happened often enough, and the time a slot was occupied could not be judged by the average alone.

## 1. A browser worker's capacity is set by its slowest resource

A plain HTTP worker gives back its socket and CPU time fairly predictably when a request ends. Browser work is different.

```text
One job
 → wait for the account session lock
 → acquire a browser/page
 → assign a proxy
 → log in or verify the session
 → wait for navigation / external API response
 → parse the result
 → clean up the page and return the slot
```

If any one of these steps slows down, the worker's effective throughput drops. With `W` workers and an actual job duration of `T`, the ideal throughput is roughly `W / T`, but for browser work `T` is dominated by the long tail, not the average.

| Resource | Symptom when saturated | Effect on the queue |
| --- | --- | --- |
| CPU | Slower rendering, encryption, JS execution | Jobs take longer, consumer drain falls |
| Memory | Browsers/pages pile up, GC and OS pressure | Process restarts or new launches fail |
| page/context | Navigation conflicts, slow cleanup | Account lock held longer |
| Proxy and external response | Timeouts, retries, block classification | The same slot is held for a long time |
| Account lock | Requests for the same account wait | Workers may be free overall, but a given account can't make progress |

## 2. So instead of increasing fan-out, I limited it

When one account looks up several sub-targets, running them all with `Promise.all` looks faster for a moment. But if the work shares the same session and page, navigations open at the same time change each other's state and eat up browser slots, proxy requests and external calls all at once.

In the actual change, after deciding that login single-flight alone was not enough, I serialized the per-account work boundary and capped the fan-out of sub-lookups. That is not giving up throughput. It is a choice to stop unbounded parallelism of work with shared state from making the long tail longer.

```text
Unbounded fan-out
 → concurrent navigation on the same browser/page
 → some work slows down and times out
 → lock held longer
 → follow-up requests for the same account wait
 → consumer throughput drops
 → queue backlog grows
```

## 3. Looking only at queue depth leads to the wrong prescription

When the queue backs up, adding workers is the natural reaction. But if the account lock, proxies and browser launches are already the bottleneck, new workers send more contenders to the same bottleneck instead of raising throughput.

So capacity decisions have to look at least at the following together.

| Metric | Question | What an alert means |
| --- | --- | --- |
| Queue depth and age | How many wait, and for how long? | Whether the backlog is losing its product meaning |
| Job duration distribution | What do P95/P99 look like, not P50? | Whether the long tail is eating up slots |
| Lock held time / force-release | Is per-account serialization within normal range? | Whether the timeout backstop has become the normal path |
| Browser launches and restarts | Are new slots created reliably? | Whether it is a process/page lifecycle problem |
| Proxy results | Is an external dependency stretching worker time? | Whether it is a proxy policy problem rather than a scale-out problem |

Without separating these metrics, the only prescription left is "the queue backed up → start more workers". In reality the queue may not be the cause at all, but the result of browser slots not coming back.

## 4. A timeout is not admission control

When a force-release happens, the next job can proceed. But if the existing job can't be cancelled, the two can overlap. So force-release must not be used as a throughput booster.

The right order is closer to this.

1. Observe the maximum duration of normal work and set the timeout from it.
2. Investigate work that keeps running past the timeout through a separate metric and logs.
3. Fix browser shutdown, page cleanup and external timeouts first.
4. If inflow still exceeds the drain rate after that, reject or reschedule new publishes at the bounded queue.

This connects to the bounded queue in Part 1. The queue cap is not a feature that makes browser workers faster. It keeps the promises of future work created by slow slots from growing without limit.

## 5. Limits of this post

This record does not produce an absolute number like "this many browsers" from one host's CPU usage alone, because the job-duration distribution changes with the browser version, platform, proxy and login conditions.

Instead, it leaves this judgment.

> A browser worker's capacity is decided not by the number of processes, but by how long the slowest session work holds a slot, and by an operating policy that can absorb that long tail.

The next post covers what separate contract to use for external writes and result state in an environment where the broker can redeliver the same message.

## References

### Implementation and operations records

- Timeout backstop of the per-account session lock and force-release observation
- Removing login single-flight, serializing the session work boundary, fan-out cap on sub-lookups
- Part 1's operations record on queue-full rejections and stale recovery

### References

- [Queue Length Limit](https://www.rabbitmq.com/docs/maxlength): queue backlog cap and publish rejection policy
- [Consumer Prefetch](https://www.rabbitmq.com/docs/consumer-prefetch): the consumer's in-flight delivery boundary
