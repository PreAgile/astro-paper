---
author: Myeonsoo Kim
pubDatetime: 2026-08-01T00:20:00.000Z
title: "Where should a request go so the session isn't lost? Affinity and per-account serialization"
featured: true
draft: false
depth: deep-dive
translationKey: at-least-once-reply-idempotency
series: heterogeneous-workload-pipeline
seriesOrder: 2
tags:
  - Backend
  - Session
  - Redis
  - Concurrency
  - BrowserAutomation
  - DistributedSystems
  - Architecture
description: |
  A browser session lives in one instance's memory, and login, lookups and comment posting for the same account affect each other. This post covers how I used Redis affinity to send requests to the instance that already holds the session, serialized the REST, messaging and admin paths with a per-account lock, and, when the owning instance fails, set up a new session based on a health check.
---

## Table of contents

> **TL;DR**
>
> With several scraper instances, if any instance may handle a request for the same account, it may fail to find the existing browser session and log in again, and several requests may manipulate the same page at once.
>
> At first I thought it was enough to coalesce logins with single-flight. But the lookups, comment posting and admin work after login also shared the same browser and session. Coalescing only the login did not stop concurrent work on the shared page.
>
> So this design separates two boundaries.
>
> 1. Affinity in Redis sends `platform + account` to the **instance** that holds the existing session.
> 2. An account lock inside the instance runs the same account's **session work** one at a time, across the REST, messaging and admin paths.
>
> When the owning instance disappears, the location left in Redis is not trusted on its own. A health check confirms whether the existing session can still be served, and if not, the session is set up again on a new instance. This is not moving a dead process's L1 in-memory session elsewhere. It is a failover that stops sending requests to the wrong place.

### What this post verified

| Item | Evidence |
| --- | --- |
| Starting problem | Even after coalescing only the login, follow-up work per account ran concurrently on the shared browser/page |
| Routing key | `platform + account ID` → `instanceId`, `sessionId`, TTL stored in Redis |
| Reuse path | If the affinity target instance passes the health check, the existing session is used through an HTTP proxy |
| Serialization boundary | REST, messaging and admin work share the same account lock |
| Lock scope | Not just login, but the whole boundary of work that uses the session: lookups, comment posting, verification |
| Failover | If the existing instance is unhealthy, a new session is set up in the local fallback |
| Not verified | Moving a dead instance's in-memory session itself to another instance |

---

## 0. Where it started: the session was not in Redis but in the worker's memory

A browser-automation session is not just a cookie string. It is tied to a browser process, context, page and the screen state after login. So when a request comes in for an account that is already logged in on some instance, using that instance is much safer and faster than creating a new browser and a new login.

The problem is that the load balancer doesn't know where the session lives.

```text
Account A's first request → logs in on instance blue → session lives in blue's L1 memory
Account A's next request  → routed to instance green
                            → green doesn't know A's session
                            → new browser / new login / possible conflict with the existing session
```

What was needed here was not serializing every session into Redis. The browser object and page have to stay in process memory. What was needed was **a small directory that says which instance a session is on**.

## 1. Redis affinity is a locator, not a session store

The instance that logs in successfully writes per-account location info to Redis like this.

```text
key:   instance-affinity:{platform}:{accountId}
value: { instanceId, sessionId, lastSeenAt }
TTL:   time limit matched to the session reuse policy
```

Whichever instance the next request lands on, it looks up this key first.

```mermaid
flowchart LR
    Request["Account A request"] --> Lookup["Look up Redis affinity"]
    Lookup -->|"missing or expired"| Local["Set up session on this instance"]
    Lookup -->|"this instance"| Reuse["Reuse L1 browser/session"]
    Lookup -->|"another instance"| Health["Check target health"]
    Health -->|"can serve existing session"| Proxy["Proxy to owning instance"]
    Proxy --> Reuse
    Health -->|"instance gone or not ready"| Local
```

The Redis value here is not the session body. `instanceId` and `sessionId` are a pointer to "where the current session is likely to be found". The actual browser and the fastest session cache are in that instance's L1 memory.

This distinction matters most during failures. If blue has shut down, blue's L1 memory is gone with it. Green reading the Redis pointer does not let it take over blue's browser session. If the health check fails, green does not proxy to the bad pointer; it sets up account A's session fresh in its own browser.

> Affinity is not a mechanism for replicating sessions. It keeps sending requests to the same place while the session is alive, and gives up on a place that is dead.

## 2. I thought coalescing just the login with single-flight would be enough

Single-flight, which merges concurrent login requests for the same account into one, looked reasonable at first.

```text
10 requests arrive at once
→ only the first one runs the login
→ the rest wait on the first login's Promise
→ after login completes, each request does its follow-up work
```

The problem was the last line. Review lookups, order lookups, comment posting and verification after login all use the same account session and browser page. If 10 requests share one login Promise and then run their follow-up work at the same time, page navigation, cookie updates and screen state get mixed up.

In the actual change, I removed login single-flight and serialized the **entire work boundary** that uses the session, keyed by account ID. With many requests arriving at once, coalescing only the login did not stop the surge of follow-up work on the shared page, and some lookup flows also had unbounded fan-out.

## 3. The lock went on the entry boundary, not the login function

If session serialization is attached to just one service method, it is easy to bypass. The HTTP API takes the lock, but if a message consumer or an operational admin API calls the same account directly, the page can again be manipulated concurrently.

So I applied the lock at the entry boundary of session work, not inside the domain implementation.

```text
REST request ───────┐
message consumer ───┼─→ accountId lock → session/browser work → release
admin/verify request┘
```

The same account is serialized into one queue, and different accounts don't block each other. This hurts parallelism far less than a single global mutex.

| Request combination | Result |
| --- | --- |
| Account A review lookup + account A comment posting | Run sequentially |
| Account A review lookup + account B comment posting | Can run in parallel |
| Account A request via REST + account A request via messaging | Share the same lock, run sequentially |
| Account A request proxied to the owner instance | Handled at the same boundary on the owner |

### 3.1 In long work, a timeout is not a cancellation

Session work can take a long time because of browser login, page loads and external responses. A timeout backstop is needed so the lock is not held forever, but the timeout cannot actually cancel the browser work already in progress.

```text
worker A: holds account A lock, waiting for an external response
timeout:  lock forcibly released
worker B: acquires account A lock, starts the next job
worker A: the actual browser work is still not finished
```

So forced release is not normal concurrency control. It is a last resort for availability. The implementation distinguishes the owner per acquisition generation so that A's late release cannot wipe B's lock bookkeeping or state, and it records forced releases as a metric.

This is not "it's safe because there is a timeout". The moment a timeout fires is an operational signal that the serialization guarantee has weakened. If this number persists, the answer is not just a longer timeout; the timeouts, cancellation and capacity of the browser work need another look.

## 4. Affinity and serialization do not replace each other

Both use the account ID, but their roles differ.

| Design | Question it answers | What happens if it fails |
| --- | --- | --- |
| instance affinity | Which instance holds this account's existing session? | Session reuse is missed and a new login costs extra |
| account lock | Who is running this account's session work right now? | Work on the shared browser/page can collide |
| L1 session cache | Can the owner instance find the session as fast as possible? | Falls back to Redis or a new browser path, adding latency |

With only affinity, two requests inside the same owner instance can manipulate the browser at once. With only the lock, requests can go to a different instance every time and keep throwing away the existing browser session. With only the L1 cache, other instances can't even know the cache exists.

The reason for keeping all three layers is that none of them can do the next layer's job.

```text
Redis affinity:     where should this go?
account lock:       who uses it first once it's there?
L1 session cache:   how do I find the session I already built, quickly?
```

## 5. What failover guarantees and what it doesn't

When the owning instance disappears, the goal is not "keep using the original browser". That is an impossible promise. The goal is to keep stale affinity from sending new requests to a dead instance.

| Situation | Handling | Result |
| --- | --- | --- |
| Owner healthy, can serve existing session | Proxy to owner | L1 session reused |
| Owner healthy but no room for a new browser | Proxy only existing-session requests to owner | Admission for existing sessions separated from new launches |
| Owner health check fails | Local fallback | Session set up on a new instance |
| Affinity key missing or expired | Handle locally | New session and new affinity recorded if needed |

Redis TTL and refresh are important on this path. Only the owner whose `instanceId + sessionId` matches can refresh the TTL or delete the key, which keeps a former owner from wiping the new owner's pointer.

## 6. Why this post does not center on a request token

Request-level idempotency, so that message redelivery doesn't execute the same external write twice, is a separate problem. Explaining it here as the core of the session lock would mix up the two roles.

- Account affinity and the account lock deal with **session and browser reuse, and conflict prevention**.
- Request idempotency deals with **duplicate external effects of the same business request**.

The bottleneck that showed up first in the current production path was multiple requests touching the same session at once, and the core of the fix was affinity and per-account serialization. It is more accurate to keep the request token not as this post's claim but as a secondary safety net to consider for narrower failure windows such as broker redelivery.

## 7. If I were explaining this in an interview

Describing this as "I added a Redis cache to reuse sessions" loses the important decisions. This order is more accurate.

1. A browser session is process-local state, so picking an instance at random made reuse impossible.
2. Redis stores only the owner location, not the session body, and requests are sent to the instance with the existing session.
3. Login single-flight alone did not stop concurrent page work afterward.
4. The REST, messaging and admin paths were funneled into one account lock to serialize the session work boundary.
5. When the owner dies, I don't claim to move L1 elsewhere; after a failed health check, the session is set up again on a new instance.
6. Forced release on lock timeout is treated not as a normal solution but as a backstop that needs observation and investigation.

## 8. Closing: I didn't share the session, I shared ownership of the session

Trying to replicate browser sessions across instances brings consistency problems for cookies, pages, proxies and login state. This design did not try to share the session itself.

Instead, it shares "where the current session is" per account, and serializes work on the same session inside the owning instance. Even when the owner disappears, it does not try to revive dead memory; the failure boundary is made explicit so a healthy instance sets up a new session.

The next post covers the problem that remains even with session ownership in place: the real capacity boundary created by browser processes and proxies.

## References

### Implementation and verification records

- Per-account Redis instance affinity and proxying based on the owner's health check
- The change that applied the per-account session lock at the REST, messaging and admin boundaries
- Removing login single-flight and serializing the follow-up work boundary
- Lock generation guard, mutex pruning, force-release metric

### References

- [Redis key expiration](https://redis.io/docs/latest/commands/expire/): expiry policy for the TTL-based location pointer
- [Redis Lua scripting](https://redis.io/docs/latest/develop/programmability/eval-intro/): atomic refresh and clear with an owner-match condition
