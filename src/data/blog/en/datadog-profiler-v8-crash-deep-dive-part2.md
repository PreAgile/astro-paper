---
author: Myeonsoo Kim
pubDatetime: 2026-05-03T22:30:00Z
title: "Production died with one line, 'Check failed: node->IsInUse()' (2): where the Datadog profiler raced V8's cleanup routine"
featured: true
draft: false
translationKey: datadog-profiler-v8-crash-deep-dive-part2
tags:
  - Node.js
  - V8
  - Datadog
  - Observability
  - Profiling
  - Production
  - Debugging
  - Postmortem
description: "Part 1 established that a V8 GlobalHandles assertion broke. This part tracks down what broke it: the V8 CPU Profiler's WeakCodeRegistry, dd-trace's 1-minute timer, and the lazy stop-and-collect path that became the default in v5.14 six weeks earlier. It ends with what my team turned off to stop the bleeding and what the permanent fix should be."
---

## Table of Contents

> This is the second of two posts. [Part 1](/en/posts/datadog-profiler-v8-crash-deep-dive-part1) laid out the scene of the incident and the vocabulary of V8 GlobalHandles slots: `Persistent`, the IN_USE/FREE states, `IsInUse()`, and the double-free assertion. This part assumes you're comfortable with that vocabulary.

## Executive Summary

Part 1 in one line: **V8's `GlobalHandles::NodeSpace::Free` tried to empty a slot that was already empty, and the assertion broke (= double-free).**

Two questions remained.

1. **Who** emptied that slot twice? We track down one cleanup routine inside V8.
2. **Why** did it blow up now? We trace the fact that a new code path in `@datadog/pprof` v5.14 became the default six weeks earlier, and form the hypothesis that it widened the race window.

And finally:

3. What my team turned off to stop the bleeding (`DD_PROFILING_ENABLED=false`), and what we need to check and replace for a permanent fix.

---

## 1. Placing the three cleanup roles: `CpuProfiler`, `WeakCodeRegistry`, `GlobalHandles`

Let's look again at the V8-internal part of the abort stack from Part 1.

```text
3: GlobalHandles::Destroy(unsigned long*)
4: WeakCodeRegistry::Clear()
5: CpuProfiler::StopProfiling(unsigned int)
```

Three V8 internal components were called from top to bottom (3 ← 4 ← 5). Let's put each one's role back onto the locker room analogy.

| Frame | V8 component | Analogy |
|---|---|---|
| 5 | `CpuProfiler` | A **CCTV analyst** working in one corner of the locker room, sampling every ms "which lockers are busy right now" |
| 4 | `WeakCodeRegistry` | **A bundle of claim tickets the CCTV analyst took for reference** (not permanent; held only while the analyst works = weak handles) |
| 3 | `GlobalHandles` | The locker room counter's **claim ticket issuing/collection system** |

When the CCTV analyst (`CpuProfiler`) finishes work and gets up (`StopProfiling`), they take the bundle of claim tickets they kept for reference (`WeakCodeRegistry::Clear`) to the counter and return them all at once (`GlobalHandles::Destroy`). That's the normal flow.

The problem is that one of those tickets **had already been collected by someone else**. The counter found "this ticket points to a locker that's already empty?" and panicked. That's the assertion failure worked out in Part 1.

Now let's unpack it step by step.

---

## 2. Why `CpuProfiler` creates claim tickets: the life of JIT code

### 2.1 Profiling = sampling "which function right now?" every ms

What V8's `CpuProfiler` does is simple.

> Every 1ms (by default) it interrupts and records "which function this isolate is running right now". Collect tens of thousands of those and you can tell which functions consumed a lot of CPU time; that becomes the flame graph we look at.

This "currently running function" is usually represented by the address of a **JIT-compiled code object**. V8 compiles hot JS functions to machine code and places them on the heap as code blobs (Code objects); at the sample interrupt it identifies the function by checking which code blob the PC (program counter) is in.

### 2.2 Code blobs are subject to GC

Here's where it gets tricky. **JIT code blobs are reclaimed by the GC just like ordinary JS objects.**

- When a function is no longer hot, V8's deoptimization detaches its code blob.
- If there are no more strong references to that code blob, the GC reclaims it.

If the profiler held the address of "the code blob sample #12345 points to" only as a plain raw pointer, that raw pointer would become dangling right after the GC cleared the blob. Serializing the profile in that state goes straight to SIGSEGV.

### 2.3 So it holds on lightly with a weak handle

V8 solves this with **weak `Persistent` handles**.

- `CpuProfiler` creates a `Persistent` for each code blob that appears in a sample → a slot in GlobalHandles is marked IN_USE.
- But this `Persistent` is marked **weak**, meaning the GC can reclaim the object if there are no other strong references.
- When reclamation is decided, V8 notifies via a callback, and at that point the slot is removed from `WeakCodeRegistry`.

In terms of the analogy:

> Every ms, the CCTV analyst notes "this locker (= code blob) is busy" and goes to the locker room counter to get "one claim ticket for this locker so I can hold it too".
> But it's a weak kind of ticket: when the original customer comes and empties the locker, the locker room invalidates the analyst's ticket too (that's what weak means).
> The analyst is responsible for removing invalidated tickets from the bundle.

### 2.4 What `WeakCodeRegistry::Clear` does

The collection of these weak `Persistent` handles is `WeakCodeRegistry`. As the name says, it's "a registry of weak code handles".

When `CpuProfiler::StopProfiling` is called, the analyst gets up and takes the whole bundle of tickets to the counter to return them. That's `WeakCodeRegistry::Clear()`: it iterates over the bundle and calls `GlobalHandles::Destroy(handle)` for each entry.

```text
WeakCodeRegistry::Clear()
  for entry in registry:
      GlobalHandles::Destroy(entry.handle)  ← empty the slot
  registry.clear()
```

Normally this works. Every ticket left in the bundle should be IN_USE, and `Destroy` honestly toggles each slot from IN_USE → FREE.

### 2.5 So why did it break? Hypothesis: a race with the GC

The most natural of the possible scenarios:

> One ticket the analyst was holding was **invalidated by the GC just before the analyst got up** (possible, since it's weak). Invalidation turns the slot FREE.
>
> But in the analyst's bundle (`WeakCodeRegistry`), that ticket **hasn't been removed yet** (the weak callback arrived late, or the registry hasn't received the cleanup signal yet).
>
> The analyst gets up, takes the bundle to the counter, and returns everything at once. One of them, pointing to a slot the GC had already emptied, gets returned again.
>
> Counter (`GlobalHandles::NodeSpace::Free`): "This locker is already empty?" → CHECK fail.

That's the hypothesis. It is **not confirmed**. Reproducing the exact race window without a V8 core debug build is very hard; all we know for certain is that V8's assertion never prints a false positive (that is, there really was a double-free).

There is, however, one piece of circumstantial evidence for this hypothesis: **signs that this race window widened six weeks ago** are clearly recorded on the `@datadog/pprof` GitHub.

<details>
<summary><b>(Deep dive) Another hypothesis: a regression in V8 itself</b> (expand)</summary>

Besides the GC race, another possible hypothesis is a regression in V8's own `WeakCodeRegistry` cleanup logic. The V8 version Node 22 uses (late 12.x) received patches related to the code object lifecycle until fairly recently, so a change in some minor version may have changed the order in which weak callbacks arrive.

To verify this hypothesis, we'd need to either (a) reproduce the same load on each Node 22 minor version and compare, or (b) compare commits related to `WeakCodeRegistry`, `CpuProfiler` and `GlobalHandles` in the V8 ChangeLog in chronological order.

In this incident, trying (a) would have put too much burden on operations, so we judged that stopping the bleeding (Section 5.1) was enough. We're keeping this possibility open, though. If the same abort happens again with a different stack shape, we should take the V8 regression hypothesis more seriously.

</details>

---

## 3. Where dd-trace / `@datadog/pprof` sit: what the 1-minute timer is

### 3.1 How the two libraries split the work

There are two packages in the production `node_modules`.

| Package | Role |
|---|---|
| **`dd-trace`** | Datadog APM's main library. Distributed tracing + metrics + profiler integration |
| **`@datadog/pprof`** | The native addon for the profiler part. Wraps V8's `CpuProfiler` in C++ |

If `dd-trace` is the JS-side orchestrator (scheduler), `@datadog/pprof` is the hands and feet that talk directly to V8's native API.

### 3.2 The 1-minute timer flow

When `dd-trace` turns on the Continuous Profiler, the following happens.

```text
1) At startup:
   dd-trace calls @datadog/pprof's wallProfiler.start()
   → V8's CpuProfiler::StartProfiling("wall") is turned on
   → starts accumulating samples every 1ms

2) After 1 minute (repeating):
   dd-trace's setInterval callback runs
   → wallProfiler.stopAndCollect()        ← the trigger point of our abort
   → calls V8's CpuProfiler::StopProfiling
   → WeakCodeRegistry::Clear() returns all slots at once
   → (if all is well) serializes the profile object into .pprof format
   → calls wallProfiler.start() again (a new 1 minute starts)

3) Sends the serialized .pprof to dd-agent
```

This 1-minute timer's callback is where the call chain at the time of the abort begins. If you look again at the flow diagram in Section 5 of Part 1, the unnamed JIT code in frames 9 and 10 is exactly the tail of this setInterval callback.

### 3.3 Two variants of `WallProfiler::StopAndCollect`

Inside `@datadog/pprof`, the profiler stop function actually exists in **two variants**.

1. **`stop()`**: the old path. Immediately converts the V8 profile into a tree of JS objects and returns it.
2. **`stopAndCollect()`**: the new path. Returns the V8 profile in a lazy form and keeps the V8 objects alive until serialization.

These are also the names of the functions that aborted: `dd::WallProfiler::StopAndCollect` and `dd::WallProfiler::StopAndCollectImpl`. In other words, we died on **the new path**. This connects to what happened six weeks earlier.

---

## 4. Six weeks earlier: the lifecycle change in `@datadog/pprof` v5.14

### 4.1 PR #287: a lazy profile tree

`@datadog/pprof` [PR #287](https://github.com/DataDog/pprof-nodejs/pull/287) was merged on 2026-03-10 and released as v5.14.0. Quoting the PR's motivation directly from its description:

> The current `stop()` API recursively translates the entire profile tree into JS objects, creating a full copy in heap memory which can be significant for large applications.
>
> The new `stopAndCollect()` API uses a callback to keep the V8 profile alive while the TS serializer traverses the tree lazily.
>
> Scalar properties are set at creation time, but children are resolved on first access, reducing peak memory usage.

In short:

- **Before**: at the stop call, the entire profile tree is copied into JS objects at once. Heavy on memory.
- **After**: lazy. Only shells of JS objects are created, and the actual child nodes are pulled from the V8-side objects the first time they're accessed during serialization.

Benchmark result: about a **52% reduction** in memory usage.

It's a good optimization. But the key sentence about this laziness is the last one:

> "uses a callback to **keep the V8 profile alive** while the TS serializer traverses the tree lazily."

**It keeps the V8 profile object alive longer than before.** This connects directly to our incident.

### 4.2 PR #305: the new path becomes the default

[PR #305](https://github.com/DataDog/pprof-nodejs/pull/305) was merged on 2026-03-23 and released as v5.14.1. As its title says:

> "Switch time profiling to use lazy load stop and collect method by default"

So from v5.14.1 on, **the time profiler's default path changed from the old `stop()` to the new `stopAndCollect()`.** The version my team runs in production is exactly 5.14.1.

```bash
$ cat node_modules/@datadog/pprof/package.json | grep version
  "version": "5.14.1"
```

### 4.3 How laziness widens the race window (hypothesis)

Now let's draw the hypothesis from Section 2.5 more precisely.

**Old path (`stop`)**:
```text
stop() called
  → enters CpuProfiler::StopProfiling immediately
  → enters WeakCodeRegistry::Clear() immediately
  → returns all slots at once (GC can't invalidate weak handles before this; short race window)
  → copies the whole JS tree
  → returns
```

**New path (`stopAndCollect`, our environment)**:
```text
stopAndCollect() called
  → returns while keeping the V8 profile object alive via a callback
  → (for a while, JS-side serialization runs with the V8 profile alive)
  → a GC cycle may cut in during this time
  → only at the end, inside the callback:
     CpuProfiler::StopProfiling
     → WeakCodeRegistry::Clear()
     → returns slots (= where the race window got longer)
```

The new path deliberately extends the lifetime of V8 objects until serialization ends. If the GC cuts in even once during that extended window, a weak callback can fire and toggle a slot to FREE first, and later the bulk return in `StopProfiling` tries to empty that slot again → CHECK fail.

To say it again, this is a **hypothesis**. We couldn't reproduce the race deterministically with a V8 debug build, and there is no published issue with the same signature from Datadog yet (Section 4.5). But these two facts are strong circumstantial evidence.

1. The function that aborted is exactly `StopAndCollectImpl`, a function on the new path.
2. From the production library's point of view, that new path is **code that first became the default six weeks earlier**.

### 4.4 Has anyone else seen it? A survey of cases with the same assertion

The `Check failed: node->IsInUse()` assertion itself is a **well-known signature** in the world of V8 embedders and native addons. Collecting cases from other libraries that died in similar places makes the pattern clearer.

| Repo | Issue | Component that died | Conclusion on cause |
|---|---|---|---|
| nodejs/node | [#52418](https://github.com/nodejs/node/issues/52418) (Node 20.12 regression) | When an embedder Environment is destroyed | Handle lifecycle bug on the embedder side |
| vitest-dev/vitest | [#5037](https://github.com/vitest-dev/vitest/issues/5037) | Worker in watch mode | Race in handles shared between worker and main |
| mscdex/ssh2 | [#1393](https://github.com/mscdex/ssh2/issues/1393) | Native addon | Same assertion, lifecycle bug |
| microsoft/onnxruntime | [#23794](https://github.com/microsoft/onnxruntime/issues/23794) | Node binding InferenceSession | Same |
| napi-rs/napi-rs | [#2555](https://github.com/napi-rs/napi-rs/issues/2555) | NAPI custom GC | Same |

The common pattern across the five cases: **the same assertion has been observed in handle lifecycle problems at a similar layer**. Whether the *final cause* of each issue is the same contract violation needs separate verification, but the similarity of *assertion location + stack shape* suggests that *our case* belongs in the same category of suspects. Whether `@datadog/pprof` is merely the caller, or whether it combines with another race condition, is an area that needs *reproduction + a core dump + upstream confirmation*.

### 4.5 Has Datadog published anything?

I checked Datadog's official channels in this order (as of writing: **2026-05-03**).

1. **`DataDog/dd-trace-js` issue tracker**: searched for the keywords `IsInUse`, `StopAndCollect`, `WallProfiler`, `SIGABRT`, `V8_Fatal`. *As of writing*, no public issue found.
2. **`DataDog/pprof-nodejs` issue tracker**: same keywords. *As of writing*, no public issue found.
3. **Datadog Profiler Troubleshooting official docs**: general SIGSEGV/SIGABRT possibilities are mentioned, but no entry names this assertion.

So the exact signature we saw had **not been found in the official channels as of writing** (whether it gets reported, patched or filed later is a separate matter). There are two possibilities.

- (a) It's a very rare race, so no reports have come in yet.
- (b) It's being tracked internally but hasn't been exposed as a public issue.

Either way, **this case is worth writing up and reporting to dd-trace-js.** The v5.14 change and the abort stack in this post are clear enough circumstantial material. (The weak point is that it's hard to reproduce, but this is enough for the dd-trace maintainers to pick a starting point for testing the hypothesis.)

---

## 5. Stopping the bleeding and the permanent fix

### 5.1 Immediately: `DD_PROFILING_ENABLED=false`

The fastest and safest measure.

```yaml
# docker-compose.server.yml (abridged)
services:
  scrapper:
    environment:
      - DD_TRACE_ENABLED=true       # keep APM distributed tracing as is
      - DD_PROFILING_ENABLED=false  # ← turn off only the Continuous Profiler
```

Let's be clear about **what this change loses and what it doesn't**.

**Not lost**:
- APM distributed tracing (the service map / spans / latency distributions on the Datadog screens all stay)
- Standard metrics (`runtime.node.*`, `cpu`, `memory`, etc.)
- Log → trace correlation (`dd.trace_id`, `dd.span_id` on each log)

**Lost**:
- The Continuous Profiler's **flame graphs** (1-minute wall-time, CPU, heap profiles)
- Function-level hotspot analysis on the Profiler screen

Operationally, our service didn't have a workflow of looking at flame graphs every day (we've mostly diagnosed with traces and logs), so this tradeoff was acceptable. But **I'm explicitly noting that this is an emergency measure.** The next section is exactly why we shouldn't wrap up with "turned off the profiler, done."

### 5.2 Short term: upgrade pprof / dd-trace, then canary

As of current npm, the latest stable release of `@datadog/pprof` is **v5.14.1**, and after that only **v6.0.0 pre-releases** (e.g. `6.0.0-pre-*`) have been published. At the same time, the latest stable release of `dd-trace` is **v5.99.1**. If this race hypothesis is right, a fix that strengthens weak handle synchronization on the lazy path is something to track in the v6 pre-releases or in Datadog's announcements / issue tracker (for example, part of the related work can be seen in dev releases / dependency bumps such as PR [#311](https://github.com/DataDog/pprof-nodejs/pull/311) and [#313](https://github.com/DataDog/pprof-nodejs/pull/313)).

Operating procedure:

1. Move `dd-trace` to the latest stable patch (v5.99.x), and either keep `@datadog/pprof` at v5.14.1 (the current latest stable) or verify the v6 pre-release *only on a canary*.
2. Turn `DD_PROFILING_ENABLED=true` back on for **one canary instance** (or staging) only.
3. Observe for 7 days; if the abort doesn't recur, expand gradually.
4. If the abort recurs: roll back immediately with `DD_PROFILING_ENABLED=false` and report it as a dd-trace-js issue (attaching the stack, versions, environment and a link to this post).

### 5.3 Long term: observability tools are also a SUT (System Under Test)

This is the biggest single lesson the incident taught us.

> **A tool installed to watch production can kill production.**

In our old mental model, observability SDKs like dd-trace were treated almost like "air". Install them and they just run; the biggest issue we expected was the occasional inaccurate metric. We never assumed they would kill the application itself.

After this case, we updated the mental model as follows.

1. **Observability SDKs are dependencies too.** Major/minor changes, especially to native parts, go through a canary just like any other library.
2. **Watch the observability SDK's health signals separately from application health.** Monitor signals like dd-agent connection failures and profiler upload failures on their own.
3. **Keep advanced features like the Continuous Profiler opt-in.** Not "on by default", but a policy of turning them on only in services that really need them.

### 5.4 The last safety net in operations: `restart: unless-stopped`

One party clearly did its job well in this incident: **Docker's restart policy**.

In Section 2.3 of Part 1, `RestartCount=0` briefly confused us, but the policy itself (`unless-stopped`) was alive. A person (our team) was simply faster and brought up a new container before the policy started its work; the policy is set to restart the container automatically even for a SIGABRT like a V8 fatal.

Operational implications:

- **An automatic restart policy delivers the most value for "deaths JS can't catch" like a V8 fatal.** It catches, at the container level, aborts that hooks like `process.on('uncaughtException')` can't.
- Verify the policy with `HostConfig.RestartPolicy` + `docker events`, not `RestartCount` (Section 2.3 of Part 1).
- In non-container environments (bare metal + PM2, systemd, etc.), guarantee the same effect with PM2's `restart_delay` / systemd's `Restart=on-failure`.

### 5.5 One last thing: keeping core dumps and stacks

This time we were lucky that the whole V8 panic message was printed to the container's stdout, but depending on the environment, a process can **die before flushing all of stdout** at the abort. Then there are almost no clues to diagnose.

Reinforcements for next time:

```bash
# Enable core dumps on the Linux host
ulimit -c unlimited
echo '/tmp/core-%e.%p' > /proc/sys/kernel/core_pattern

# Allow core dumps on the container side
docker run --ulimit core=-1 ...
```

If a core dump is left at the abort, post-mortem analysis with GDB becomes possible. Having just the stack, as in this incident, gets you 80% of the diagnosis, but when moving from the hypothesis stage to a conclusion (especially when testing the V8 regression hypothesis), a core dump makes the decisive difference.

---

## 6. What we'll do differently next time

As a checklist.

- [x] **Immediately**: stop the bleeding with `DD_PROFILING_ENABLED=false`. Keep distributed tracing.
- [ ] **This week**: track the latest `dd-trace` / `@datadog/pprof` patches and prepare a canary environment.
- [ ] **This month**: after 7 incident-free days on the canary, gradually re-enable the Continuous Profiler. If it recurs, report a dd-trace-js issue.
- [ ] **Next quarter**: promote observability tool dependencies to first-class citizens of the canary/staging policy. Apply the same verification procedure as other libraries on major/minor changes.
- [ ] **Next quarter**: build a container core dump pipeline: preserve stacks automatically on abort, store them externally (e.g. S3), and alert on Slack.
- [ ] **Next quarter**: a separate monitor for application aborts: an external ping-based health check that doesn't depend on Datadog `agent.connectivity`.

---

## 7. Closing: the cleanup routine's broom

Over these two posts we did the following:

- looked into V8's locker system called GlobalHandles,
- translated what the assertion means when the 1-bit `IsInUse()` flag breaks,
- followed the daily routine of the cleanup chain that broke the assertion (`CpuProfiler` → `WeakCodeRegistry` → `GlobalHandles`),
- saw how dd-trace's 1-minute timer calls that cleanup routine,
- formed the hypothesis that v5.14's lazy path, six weeks earlier, widened the race window,
- and decided what to turn off and what to keep.

The helplessness I first felt seeing "an abort without a single JS frame" eased a notch once I understood the daily routine of V8's cleanup chain. Not every V8 panic can be unpacked like this. But with the vocabulary in hand, you at least know **"where to start tracing from."**

On the day someone sees a single abort line in production in the early morning, I hope these two posts help as a "vocabulary".

---

## References

### V8 / Node.js
- [V8 GlobalHandles — `deps/v8/src/handles/global-handles.cc`](https://github.com/v8/v8/blob/main/src/handles/global-handles.cc)
- [Node.js #52418 — Embedder Crash at Check failed: node->IsInUse()](https://github.com/nodejs/node/issues/52418)
- [V8 CpuProfiler official header (v8-profiler.h)](https://github.com/v8/v8/blob/main/include/v8-profiler.h)

### Datadog libraries (together with the Part 1 references)
- [`@datadog/pprof` PR #287 — Reduce time profiler memory usage with lazy profile tree](https://github.com/DataDog/pprof-nodejs/pull/287) — v5.14.0
- [`@datadog/pprof` PR #305 — Switch time profiling to use lazy load stop and collect method by default](https://github.com/DataDog/pprof-nodejs/pull/305) — v5.14.1
- [`@datadog/pprof` PR #293 — Unify StopImpl and StopAndCollectImpl via StopCore template](https://github.com/DataDog/pprof-nodejs/pull/293) — an *attempt* to unify the new and old paths (an unmerged refactor PR; not direct evidence for this post, referenced as context for the lazy-path work)
- [Datadog Node.js Profiler Troubleshooting (official docs)](https://docs.datadoghq.com/profiler/profiler_troubleshooting/nodejs/)
- [Datadog Node.js tracing environment variables](https://docs.datadoghq.com/tracing/trace_collection/dd_libraries/nodejs/) — `DD_PROFILING_ENABLED`, `DD_TRACE_ENABLED`

### Other cases with the same assertion
- [vitest #5037](https://github.com/vitest-dev/vitest/issues/5037)
- [ssh2 #1393](https://github.com/mscdex/ssh2/issues/1393)
- [onnxruntime #23794](https://github.com/microsoft/onnxruntime/issues/23794)
- [napi-rs #2555](https://github.com/napi-rs/napi-rs/issues/2555)
