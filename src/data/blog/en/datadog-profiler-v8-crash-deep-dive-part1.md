---
author: Myeonsoo Kim
pubDatetime: 2026-05-03T22:00:00Z
title: "Production died with one line, 'Check failed: node->IsInUse()' (1): dissecting V8 GlobalHandles"
featured: true
draft: false
translationKey: datadog-profiler-v8-crash-deep-dive-part1
tags:
  - Node.js
  - V8
  - Datadog
  - Observability
  - Profiling
  - Production
  - Debugging
  - Postmortem
description: "A production container died in an ordinary early morning, leaving a single V8 fatal line. A stack without a single line of application code, the Datadog profiler as the last caller, and 'Check failed: node->IsInUse()' from inside V8. This post starts by working out what that means. Part 1: reconstructing the incident and dissecting V8 GlobalHandles."
---

## Table of Contents

## Executive Summary

> **Environment**: Node.js v22.22.2 / `dd-trace` 5.97.0 / `@datadog/pprof` 5.14.1 / running in Docker containers / Datadog Continuous Profiler ON.

At 3 a.m., right after an ordinary review-posting flow finished, the container died. The last normal log line before it exited was a single external API call. From the next line on, it was a panic message from the V8 engine.

```text
# Fatal error in , line 0
# Check failed: node->IsInUse().
```

When I first saw this line, honestly, I didn't know what it meant. Was `node` Node.js, or something inside V8? Why was it blowing up because `IsInUse()` was false? The stack trace had **not a single line** of JavaScript code we wrote. The starting point of the debugging was that helpless feeling: "The application code looks fine, so why did it die?"

This post climbs up from that starting point one step at a time and works out:

1. How our container died (a timeline reconstruction, including a check of the Docker policy)
2. What exactly the term **V8 handle** refers to, from a JS variable down to a single slot inside V8
3. What kind of failure `Check failed: node->IsInUse()` is, translated into everyday terms
4. Why the stack had no JS frames at all

The real culprit, how the Datadog Continuous Profiler created a race with a cleanup routine inside V8 and which new code path in v5.14 widened the race window, is covered in [Part 2](/en/posts/datadog-profiler-v8-crash-deep-dive-part2). Part 1 focuses on two things: **the scene of the incident** and **a V8 vocabulary**.

---

## 1. Introduction: one line at 3 a.m.

It was an ordinary early morning. The scraping server my team runs collects and posts reviews for several external platforms (Company B, Company C, Company Y, Company D and others). It runs 24/7, with Datadog APM and the Continuous Profiler both on, so day to day we operate it by looking at the distributed tracing screens and flame graphs.

That morning the container suddenly died. The last normal log line was:

```text
03:11:12.176  [YOGIYO] addReply (new API) URL: https://ceo-api.yogiyo.co.kr/vendor/.../reviews/.../reply/
```

After this line there is not a single application log line. Instead, V8's panic message was printed.

```text
#
# Fatal error in , line 0
# Check failed: node->IsInUse().
#
#
#
#FailureMessage Object: 0x7fffa5cfd490
----- Native stack trace -----

 1: 0x102a331  [node]
 2: 0x29fa84b V8_Fatal(char const*, ...) [node]
 3: 0x13c8c89 v8::internal::GlobalHandles::Destroy(unsigned long*) [node]
 4: 0x1813181 v8::internal::WeakCodeRegistry::Clear() [node]
 5: 0x17dfbc7 v8::internal::CpuProfiler::StopProfiling(unsigned int) [node]
 6: 0x765d40071bde dd::WallProfiler::StopAndCollectImpl(...) [.../@datadog/pprof/.../node-127.node]
 7: 0x765d400726f2 dd::WallProfiler::StopAndCollect(Nan::FunctionCallbackInfo<v8::Value> const&)
 8: 0x765d4006c894  [.../@datadog/pprof/.../node-127.node]
 9: 0x121c5e9  [node]
10: 0x765d3b5cf655
```

First impressions:

- **`Fatal error in , line 0`**: no line information. Even V8 can't say where in the code it happened.
- **`Check failed: node->IsInUse()`**: something called `node` was in a false state. Was this a V8 internal variable, Node.js itself, or a variable in our code? The word is so common that it was confusing.
- **No JS frames in the stack**: not a single V8 JIT frame like `at Function (...)`.
- **Frame 6, `dd::WallProfiler`**: Datadog's profiler is somewhere in the call chain.

With these four clues, the first two questions I asked were:

> 1. **What on earth does `node->IsInUse()` mean?**
> 2. **If there's not a single JS frame, does that mean our application code didn't trigger it?**

Before answering them, it's worth laying out the scene of the incident.

---

## 2. The incident: the last normal log and the silence after it

### 2.1 Timeline reconstruction

I lined up the last normal log while the container was alive (03:11:12) and the V8 abort after it, using the Docker metadata.

```text
03:10:53  CacheService SET success: key=cookie:ddangyo:...
03:10:54  BAEMIN initializeProxyInfo: DECODO fallback
03:10:55  Trying to acquire lock / lock acquired (ID=2200426316, active locks=1/60)
03:10:56  Lock released normally (active locks=0/60)
03:11:04  [Session closed] NAVER browser session timeout (scheduled cleanup)
03:11:11  [YOGIYO] checkLogin → 200 OK
03:11:12  [YOGIYO] addReply call started   ← last normal log
.... (no application logs, a short gap)
03:11:??  V8 fatal: Check failed: node->IsInUse()
04:01:08  New container started (StartedAt) — we restarted it manually
```

Looking closely at the last normal logs, you can see that the application had **three different flows** running at the same time.

- Posting a review reply for Company B (BAEMIN)
- Acquiring/releasing a lock for Company D (DDANGYO)
- Company Y login → reply (YOGIYO)
- Cleaning up a Company N browser session (NAVER, the timeout trigger in BrowserMonitoring)

There is no particularly "strange" flow. These are the same tasks that always run concurrently, and the lock statistics show an ordinary state using about 1 of the 60-lock limit.

And yet the container died. First, let's look at the Docker state right after it exited.

```bash
$ docker inspect cmong-scrapper-js \
    --format='Status={{.State.Status}} ExitCode={{.State.ExitCode}} OOMKilled={{.State.OOMKilled}}'
Status=running ExitCode=0 OOMKilled=false
```

- **`OOMKilled=false`**: not out of memory. The host OOM killer didn't kill it.
- **`ExitCode=0`**: an abort would normally show 134 (SIGABRT) or a negative signal, but at the container level it's 0. This was because we manually brought up a new instance, which changed the container ID itself (details in Section 2.3).

### 2.2 npm output right after the abort

Right after the V8 panic, the end of the container's stdout had this message.

```text
npm error path /app
npm error command failed
npm error signal SIGTERM
npm error command sh -c xvfb-run --auto-servernum node --max-old-space-size=16384 dist/main
```

The key line is `npm error signal SIGTERM`. When V8 calls `abort()` from `V8_Fatal`, a SIGABRT is raised, but in this log npm recorded the child process's termination signal as SIGTERM. From this log alone, I can't conclude that SIGABRT was converted to SIGTERM. Either way, the point is the same: **the native process itself was killed by a signal; this was not an exception thrown by JS code.**

This matters because Node.js hooks like `process.on('uncaughtException')` and `unhandledRejection` **cannot catch this kind of death.** V8 itself aborted because it could no longer guarantee its own integrity, so the JS runtime running on top of it dies along with it without even receiving a signal.

### 2.3 The RestartCount 0 trap

This was the most confusing part. The Docker inspect result:

```bash
$ docker inspect cmong-scrapper-js --format='RestartCount={{.RestartCount}}'
RestartCount=0
```

**"If RestartCount is 0, doesn't that mean the Docker auto-restart policy didn't work?"** For the first 30 seconds I misread it that way. When I looked at the policy again:

```bash
$ docker inspect cmong-scrapper-js --format='{{json .HostConfig.RestartPolicy}}'
{"Name":"unless-stopped","MaximumRetryCount":0}
```

`unless-stopped` was alive and well. So why RestartCount=0? The answer was simple.

- Right after the container aborted, a teammate on duty **ran `docker compose up` again** and brought up a new container.
- Docker creates a new container with the same name and removes the old instance. **Same name, different container ID.**
- From the new container's point of view, RestartCount naturally starts at 0.

Checking with the Docker event log:

```bash
$ docker events --since '1h' --filter container=cmong-scrapper-js | grep -E 'die|start|restart'
# (no die/restart events during this instance — it never died)
```

Over the last hour there was not a single die / restart event for this container instance. In other words, **the current instance (`StartedAt: 04:01:08Z`) is a new container, and the policy itself is working normally.** If the same abort happens again, `unless-stopped` will restart it automatically. (In the Part 1 incident, you can think of it as the operator being faster and bringing it up by hand before the policy started its work.)

Writing down this one trap can save time the next time a similar situation is confusing.

> **Don't be confused**: `RestartCount=0` does not mean "the policy didn't do its job". It means "this container ID has never been restarted since it started". When a person brings up a new one, the ID changes and the counter resets to 0. Verify the policy itself separately with `HostConfig.RestartPolicy` and `docker events`.

### 2.4 One more thing: the dd-trace / pprof versions in our environment

Frame 6 of the abort message pointed to `@datadog/pprof/.../node-127.node`, so I checked the versions inside the container directly.

```bash
$ docker exec cmong-scrapper-js node --version
v22.22.2
$ docker exec cmong-scrapper-js cat node_modules/@datadog/pprof/package.json | grep version
  "version": "5.14.1"
$ docker exec cmong-scrapper-js cat node_modules/dd-trace/package.json | grep version
  "version": "5.97.0"
$ docker exec cmong-scrapper-js printenv | grep DD_
DD_AGENT_HOST=172.17.0.1
DD_API_KEY=***
DD_ENV=production
DD_PROFILING_ENABLED=true     ← Continuous Profiler is on
DD_SERVICE=cmong-scraper-js-prod
DD_TRACE_ENABLED=true         ← APM tracer is on
```

I note down three facts.

1. It's running on Node 22 (the `127` in `node-127.node` is the V8 module ABI version, the number used by the Node 22 line).
2. `@datadog/pprof` 5.14.1 is a fairly recent release (2026-03)
3. The Continuous Profiler is on (`DD_PROFILING_ENABLED=true`)

That's the scene of the incident. Now let's properly work out **what `node->IsInUse()` actually means**.

---

## 3. The first ladder: so what is a "V8 handle"?

> This section goes the slowest, for readers new to V8 internals. It climbs one concept per rung, so it helps to pin down the vocabulary firmly here to avoid confusion later.

### 3.1 Starting with an analogy: lockers and claim tickets

Let me first set up an analogy that runs through this whole post.

> **V8 heap = a coin-locker room with a huge number of lockers**
>
> Every object created in JS goes into some locker in this room. The lockers are managed by the locker room attendant (the V8 GC).
>
> **handle = a claim ticket that points to that locker**
>
> As long as someone holds the claim ticket, the attendant won't empty that locker. A locker with no claim ticket = a locker nobody is looking for anymore = a locker that can be emptied.

This one analogy explains 90% of the V8 handle system. We'll fill in the details as we go.

### 3.2 From a JS variable to a handle

The kind of JS code we usually write:

```js
const user = { name: 'Gildong', age: 30 };
```

How does this one line look from V8's side?

1. A locker for the object `{ name: 'Gildong', age: 30 }` is allocated in the V8 heap (the locker room).
2. While compiling, the JS engine binds the address of that locker to the identifier `user`.
3. When the function ends, `user` is no longer visible, and the locker is reclaimed in the next GC cycle.

To the JS author it's just a variable. But inside V8, the data structure that points to that locker is called a **handle**. If you've ever embedded V8 in C++, you've seen types like `Local<Value>` and `Persistent<Object>`. Those are the C++ representations of handles.

### 3.3 The three kinds of handles

V8 handles come in three kinds, by **lifetime**.

| Kind | Analogy | Lifetime | Who creates it |
|---|---|---|---|
| **`Local<T>`** | Day ticket | Valid only inside one `HandleScope` | Almost every V8 API call, automatically |
| **`Persistent<T>`** | Long-term ticket | Permanent until `Reset()` / `Reset()` is explicitly called | Native addons, V8 internal subsystems |
| **`Global<T>`** | Modern alias of `Persistent` | Same | Same (modern code should use `Global`) |

`Local` is short-lived and cleaned up automatically, so there's rarely anything to worry about. The culprit we need to track is **`Persistent` (= `Global`)**.

In terms of the analogy, `Persistent` is this:

> A day ticket (`Local`) is valid only during the building's business hours and is collected automatically when business ends. A long-term ticket (`Persistent`), however, stays valid forever until you personally hand it back to the attendant. If you drop it and lose it, it is never collected (= a memory leak).

### 3.4 Who creates `Persistent` handles?

Mainly two parties.

1. **Native addons (NAN, N-API)**: C++ modules like `node-sqlite3`, `bcrypt` and `@datadog/pprof` create them when they need to hold a JS object in their own memory for a long time.
2. **V8 itself**: V8's internal subsystems sometimes need to reference JS heap objects internally too. The prime example is the **CPU Profiler**, which we're about to meet.

The protagonist of today's incident is the second one. **A `Persistent` created by V8's CPU Profiler while doing its job** violated its lifecycle at some point, and an assertion broke.

### 3.5 Where handles are actually stored: GlobalHandles

Now one rung higher. Where are `Persistent` handles actually stored?

V8 keeps every `Persistent` in one place. That data structure is called **`GlobalHandles`**.

```text
[A big array called GlobalHandles]

  ┌───────────────────────────────────────────────────┐
  │ Block #1                                          │
  │ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐  ...           │
  │ │ N0 │ │ N1 │ │ N2 │ │ N3 │ │ N4 │                │
  │ └────┘ └────┘ └────┘ └────┘ └────┘                │
  ├───────────────────────────────────────────────────┤
  │ Block #2                                          │
  │ ┌────┐ ┌────┐ ┌────┐ ┌────┐ ┌────┐  ...           │
  │ │ N0 │ │ N1 │ │ N2 │ │ N3 │ │ N4 │                │
  │ └────┘ └────┘ └────┘ └────┘ └────┘                │
  ├───────────────────────────────────────────────────┤
  │  ... (more blocks added as needed)                │
  └───────────────────────────────────────────────────┘
```

Each slot (= `Node`) is a small data structure holding:

- The address of the JS object it points to
- A 1-bit flag for whether this slot is **in use (IN_USE) or empty (FREE)**
- Extra metadata, such as whether it is weak or strong

**Important**: the name `Node` here has **nothing to do with** Node.js. It's just what V8 GlobalHandles calls its slots. Since it's easy to confuse, in this post I'll deliberately call it a "slot" (except when quoting the original code).

### 3.6 The lifecycle of one slot

Back to the analogy:

```text
[Empty slot, FREE]
        │
        │  ① Someone created a Persistent (= a claim ticket is issued)
        ▼
[In use, IN_USE]   ← IsInUse() == true
        │
        │  ② Persistent.Reset() is called (= the claim ticket is returned)
        ▼
[Empty slot, FREE]    ← IsInUse() == false (back to empty)
```

- `IsInUse()` is a very simple function that reads the slot's 1-bit flag and returns only `true` / `false`.
- When a slot becomes empty, it goes back onto the free list and is reused for the next `Persistent` request (like lending the locker to another customer).

That's the normal flow. So what happens if this flow is violated? The answer is the heart of the incident, covered properly in the next section.

> **A quick ladder check**
>
> ① JS variable → ② a handle inside V8 → ③ among those, the long-lived `Persistent` → ④ where `Persistent` handles gather = `GlobalHandles` → ⑤ one cell = a slot, with two states: IN_USE / FREE.
>
> Once you're here, you're ready to read the V8 assertion message.

---

## 4. The second ladder: `IsInUse()` and V8's promise

### 4.1 Where the assertion actually broke

In the V8 code (`deps/v8/src/handles/global-handles.cc`) there's the function we need to look at.

```cpp
template <class NodeType>
void GlobalHandles::NodeSpace<NodeType>::Free(NodeType* node) {
  CHECK(node->IsInUse());        // ← breaks here
  node->Release(first_free_);    // return the slot to the free list
  first_free_ = node;
  BlockType* block = BlockType::From(node);
  if (block->DecreaseUsage()) {
    block->ListRemove(&first_used_block_);
  }
  global_handles_->isolate()->counters()
                  ->global_handles()->Decrement();
  handles_count_--;
}
```

This function empties one slot (= returns a claim ticket). Line by line:

1. **`CHECK(node->IsInUse())`**: asks "is this slot really in use?"
2. `node->Release(first_free_)`: changes the slot state to FREE and pushes it onto the head of the free list.
3. Decreases the block's usage (if the block becomes completely empty, it's removed from the used list).
4. Decrements the statistics counters.

The key is line 1. **`CHECK` is V8's promise that "if we got here, this must be true."** If it's false, V8 aborts immediately.

### 4.2 `CHECK` vs `DCHECK`: why it blew up even in a release build

V8 (and Chromium in general) has two kinds of assertions.

| Macro | In a release build | Meaning |
|---|---|---|
| `DCHECK` | Compiled out (no-op) | "An assumption checked only when debugging" |
| `CHECK` | **Stays in** | "If this assumption breaks, memory safety itself collapses, so just die" |

`CHECK(node->IsInUse())` is the second kind. Even in a release build (= the Node binary we run in production), **it aborts as is.** It isn't a minor bug that only shows up in debug mode; it's a danger signal V8 treats as "if this breaks, I can no longer guarantee memory safety."

### 4.3 Translated into everyday terms

```cpp
CHECK(node->IsInUse());
```

Taken literally, this line says "this slot must be in use." But look again at the function's name: `Free`. A function that is about to **empty** a slot is checking that it "must already be in use." In other words:

> "The slot I was about to empty turned out to be already empty when I got there."

In C/C++ terms, that's one word.

> **double-free.**

It's exactly the same failure as freeing the same memory region twice. In the C library (`malloc`/`free`) that's immediate UB (undefined behavior); V8 kindly breaks an assertion saying "I found a double-free" and aborts.

> **Key takeaway**
>
> When I answered briefly just before this, I had it backwards and said "IsInUse fails because it found something already in use." The correct meaning is the opposite: **"it came in to empty a slot with the 'must be in use' promise broken = someone had already emptied it = double-free"**.

### 4.4 Back to the locker analogy

Imagine the locker room attendant's day.

> Attendant: "You want this locker emptied? Sure. Let's see... (opens it) Huh? This locker is already empty. Who emptied it already?"
>
> (System panic: the attendant has hit a situation they simply can't trust, so the locker room shuts down)

That's exactly V8's situation. It found that the integrity of an internal data structure was broken, and since it can no longer guarantee safety on top of that, it aborts.

This reveals one part of V8's design philosophy:

> "Once memory safety is suspected to be broken, dying immediately is better than continuing to run and producing strange results."

Thanks to this philosophy, we at least get a clean stack trace at the moment of the abort. (Otherwise it would have kept running with corrupted memory for a long time and produced a mysterious SIGSEGV much later.) Dying quickly makes diagnosis possible.

### 4.5 Visualizing V8 GlobalHandles slots

Laying out the concepts so far on one page (blocks, slots, IN_USE/FREE states, the 1-bit IsInUse() flag) makes the next post much faster to read.

<!--
Excalidraw diagram (two versions: light/dark):
- A big box called GlobalHandles in the center
- Two blocks inside it: Block #1, Block #2
- Five slot boxes in each block
- A small 1-bit flag on each slot (○ = FREE, ● = IN_USE)
- Two arrows:
   ① "Issue Persistent" → a FREE slot transitions to IN_USE (○ → ●)
   ② "Persistent.Reset()" → an IN_USE slot transitions to FREE (● → ○)
- Mark the start of the free list (first_free) at the top right
- Failure-case box: "Reset again on a slot that is already ○ → CHECK fail"
File names:
- /src/assets/images/v8-globalhandles-slots-light.svg
- /src/assets/images/v8-globalhandles-slots-dark.svg
-->

<img src="/src/assets/images/v8-globalhandles-slots-light.svg" alt="V8 GlobalHandles slot structure and state transitions" class="theme-img-light" />
<img src="/src/assets/images/v8-globalhandles-slots-dark.svg" alt="V8 GlobalHandles slot structure and state transitions" class="theme-img-dark" />

With this picture in mind, if you look at the crash stack again, you can trace down from frame 6 and ask "which slot's IsInUse broke?"

<details>
<summary><b>(Deep dive) Why slots aren't plain malloc/free</b> (expand)</summary>

V8 keeps a separate data structure called `GlobalHandles` for two reasons.

1. **Cooperation with the GC**: when the V8 GC cleans the heap, it must be able to walk every live `Persistent` quickly. With slots grouped in blocks, it can sweep through them in one pass in a cache-friendly way.
2. **Lower allocation cost**: for workloads that create and release `Persistent` handles over and over (e.g. a profiler), calling malloc/free every time is expensive. Reusing blocks once allocated and only toggling slots between IN_USE / FREE is overwhelmingly faster.

There's a tradeoff, though. Returning a slot in the pool twice corrupts the free list. For the C library's free, allocators like glibc do some checking, fortunately, but V8 slots only mean something inside V8, so V8 put in its own assertion (`CHECK(IsInUse())`).

This is also the answer to "why is this assertion so sacred". Once the integrity of the slot pool breaks, it's not just one object's problem; **the safety of every `Persistent` issued from then on** is in doubt. So dying is the right call.

</details>

---

## 5. The third ladder: what does it mean that there's not a single JS frame?

Now back to the second question I asked at the start. Let's look at the stack again.

```text
 1: 0x102a331  [node]                                ← signal handler
 2: V8_Fatal(...)                                    ← enter V8 panic
 3: GlobalHandles::Destroy(...)                      ← empty a slot
 4: WeakCodeRegistry::Clear()                        ← empty slots in bulk
 5: CpuProfiler::StopProfiling(unsigned int)         ← turn off V8's built-in CPU sampler
 6: dd::WallProfiler::StopAndCollectImpl(...)        ← @datadog/pprof
 7: dd::WallProfiler::StopAndCollect(...)            ← JS→native entry point
 8: 0x765d4006c894 [pprof native]                    ← NaN callback thunk
 9: 0x121c5e9 [node]                                 ← V8's JS→C++ call site
10: 0x765d3b5cf655                                   ← JIT code address without symbols
```

The top (1) is the most recent and the bottom (10) is the oldest caller. We've identified frames 1 through 7, and they are all native code. And frames 8 through 10 show no JS frame from our application like `cpeats.service.ts:42`. All we see are anonymous addresses.

Why is that?

### 5.1 The trigger is JS; it died in V8's cleanup routine

Let me clear up the most common misunderstanding first.

> ❌ "There are no JS frames, so our application code has nothing to do with this incident."

This conclusion is **half right and half wrong**. Precisely:

- JS code was not running **at the moment it died** → right
- JS code was not **what started this abort** → wrong

dd-trace's Continuous Profiler stops V8's CPU Profiler once a minute and then starts it again. Where does that stop call happen? In JS code. A JS function registered with `setInterval` runs once a minute and calls a method like `wallProfiler.stop()`.

```text
[JS] dd-trace's 1-minute timer callback runs
 │
 ▼
[JS→C++ boundary] NaN callback conversion thunk   ← frames 9 and 10 are here (a JIT-compiled call)
 │
 ▼
[Native] dd::WallProfiler::StopAndCollect   ← 7
 │
 ▼
[Native] StopAndCollectImpl                  ← 6
 │
 ▼ (from here on, V8's internal cleanup routine; the JS interpreter/JIT is paused)
[V8 internal] CpuProfiler::StopProfiling     ← 5
[V8 internal] WeakCodeRegistry::Clear        ← 4
[V8 internal] GlobalHandles::Destroy         ← 3
[V8 internal] V8_Fatal → abort()             ← 1, 2
```

### 5.2 Why no application JS frames show up

One fact in the flow above is decisive. The JIT code in frames 9 and 10 is the last line of **dd-trace's 1-minute timer callback**. Our application code (`cpeats.service.ts`, `baemin.service.ts`, ...) is not part of this callback chain.

dd-trace's timer is queued as a separate macrotask. The timer callback runs **right after our application's microtasks finish, when the JS event loop takes the next macrotask.** So the call sequence is:

- Our application's external API call (YOGIYO addReply) yields at an `await`
- The event loop becomes idle
- On the next tick, dd-trace's 1-minute timer callback runs
- Inside that callback, `wallProfiler.stop()` is called
- It goes down into native code and enters V8's cleanup routine
- The cleanup routine breaks the assertion → abort

The call stack at the moment of the abort is **timer callback → native → V8 cleanup routine**. Our application functions have already yielded behind an `await`, so they aren't on the stack.

### 5.3 So what does this imply?

This gives the diagnosis two implications.

1. **Application logic itself cannot prevent this incident.** No matter what we fix in BAEMIN/YOGIYO/the lock manager, the trigger fires every minute without fail. It's not something you can wrap in a try/catch at the JS level (native aborts can't be caught).
2. **On the other hand, turning off the trigger makes the incident disappear.** Since the Datadog Continuous Profiler is where the 1-minute timer starts, the single line `DD_PROFILING_ENABLED=false` removes the trigger itself. (This is an emergency measure, not a permanent fix; details in Part 2.)

### 5.4 The gap after the last normal log

The stack alone already gives the answer, but the time gap between the last normal log (03:11:12.176, YOGIYO addReply) and the V8 abort points to the same picture.

- YOGIYO addReply is an external HTTP call, so the response takes hundreds of ms.
- Meanwhile, the event loop takes and processes other macrotasks.
- One of the next macrotasks was dd-trace's 1-minute timer, and `wallProfiler.stop()` was called there.
- That reached V8's cleanup routine and aborted.

The short gap after 03:11:12 isn't "the application logs stopping is strange"; it fits the picture that **"the application was normally waiting for an external API response, and the dd-trace timer fired during that idle moment."**

---

## 6. Wrapping up Part 1: the vocabulary so far

In this post we did the following.

1. **Laid out the scene of the incident**: the last normal log, the V8 panic message, npm's SIGTERM, and the Docker RestartCount 0 trap.
2. **Climbed V8 handle ladder 1**: JS variable → handle → `Persistent` → `GlobalHandles` slot → IN_USE/FREE state.
3. **Translated `Check failed: node->IsInUse()`**: in a word, a "double-free assertion".
4. **Explained why there are no JS frames**: the trigger is JS (the dd-trace timer), and it died in V8's cleanup routine. Application logic is unrelated, but turning off the trigger makes the incident disappear.

And the next questions naturally piled up.

> **Then what on earth was V8's cleanup routine (WeakCodeRegistry) cleaning up when it emptied a slot twice?**
>
> **How did dd-trace's 1-minute timer call that cleanup routine? Why do I suspect that a new code path added six weeks earlier widened the race window?**
>
> **Then what do we turn off and how, and what is the permanent fix?**

[Part 2](/en/posts/datadog-profiler-v8-crash-deep-dive-part2) answers these three questions. The vocabulary built in Part 1 (slot, IsInUse, GlobalHandles, the JS→C++ boundary) shows up again there as is.

---

## References

### V8 / Node.js source
- [V8 GlobalHandles — `deps/v8/src/handles/global-handles.cc`](https://github.com/v8/v8/blob/main/src/handles/global-handles.cc)
- [Node.js Embedder Crash: Check failed: node->IsInUse() (#52418)](https://github.com/nodejs/node/issues/52418) — another case that hit the same assertion (Javet, Node 20.12 regression)

### GitHub issues that hit the same assertion
- [vitest #5037 — crash in watch mode](https://github.com/vitest-dev/vitest/issues/5037)
- [ssh2 #1393](https://github.com/mscdex/ssh2/issues/1393)
- [onnxruntime #23794](https://github.com/microsoft/onnxruntime/issues/23794)
- [napi-rs #2555](https://github.com/napi-rs/napi-rs/issues/2555)

### Datadog
- [dd-trace-js (Datadog APM library)](https://github.com/DataDog/dd-trace-js)
- [@datadog/pprof (pprof-nodejs, the profiler's native addon)](https://github.com/DataDog/pprof-nodejs)
- [Datadog Node.js Profiler Troubleshooting (official docs)](https://docs.datadoghq.com/profiler/profiler_troubleshooting/nodejs/)

### Docker
- [Docker Restart Policies (official docs)](https://docs.docker.com/engine/containers/start-containers-automatically/) — the exact definitions of `unless-stopped` and `RestartCount`
