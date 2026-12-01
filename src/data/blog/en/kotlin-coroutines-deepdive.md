---
author: Myeonsoo Kim
pubDatetime: 2026-01-10T10:00:00Z
title: "Kotlin Coroutines deep dive: from internals to production patterns"
featured: true
draft: false
translationKey: kotlin-coroutines-deepdive
tags:
  - Kotlin
  - Coroutines
  - Backend
  - Async
description: "Digs into how the state machine hidden behind the suspend keyword works, and compares the trade-offs against RxJava, CompletableFuture and Project Loom. Also covers the error handling, testing and debugging patterns you run into in real production code."
---

## Executive Summary

When I first met Kotlin Coroutines, honestly, I was lost. People said that adding a single `suspend` keyword made code asynchronous like magic, but I had no feel for what that magic actually was. I'd heard "they're lightweight" many times, and it frustrated me that I couldn't clearly explain why they're lightweight or how they differ from threads.

This post is the record of digging in to clear up that frustration.

**Key points:**

- **What coroutines really are**: a `suspend` function compiles into a state machine. Instead of occupying a thread, it saves its state and gives the thread back.
- **Why they're 6x lighter than threads**: instead of a 1MB stack, only a Continuation object of a few hundred bytes is allocated. Context switching is also relatively cheap compared with an OS-level switch.
- **RxJava vs Coroutines vs Project Loom**: each has trade-offs. RxJava's strength is powerful operators, Coroutines' is readability, and Loom's is compatibility with existing code.
- **Easy mistakes in production**: swallowing a `CancellationException` breaks cancellation propagation. `GlobalScope` breaks structured concurrency.

---

## Wait, what is a coroutine?

When I first ran into coroutines, all I heard was "it makes async easy." But hearing that without clearly knowing what async is, or how it differs from a thread, only confused me more.

So I started by sorting out the most basic things.

### Coroutines in everyday life

Imagine you're making pasta.

**If you cook sequentially:**
1. Boil the water (wait 10 minutes)
2. Cook the pasta (wait 8 minutes)
3. Make the sauce (5 minutes)
4. Plate it (2 minutes)

That takes 25 minutes in total. You stand there doing nothing for the 10 minutes while the water boils.

**If you cook concurrently:**
1. Put the water on, and prepare the sauce ingredients while it boils
2. Make the sauce while the pasta cooks
3. Plate it

In practice it's done in about 15 minutes. While one task is "waiting", you work on another.

Programming is the same. If the CPU sits idle while waiting for an external API response, that's waste. That time could be spent handling other requests.

**That's exactly what coroutines do:** "do something else while waiting, then come back and continue when it's ready."

```kotlin
// Without coroutines, it looks like this
val user = api.fetchUser(id)     // the thread stops until the network responds
val orders = api.fetchOrders(id) // stops again
return UserData(user, orders)

// With coroutines
val user = api.fetchUser(id)     // gives the thread back while waiting; other work can run
val orders = api.fetchOrders(id) // same here
return UserData(user, orders)    // the code looks the same, but the efficiency is different
```

### Concurrency vs parallelism

These two ideas confused me a lot at first. They're often used interchangeably, but they're different.

**Concurrency:** handling several tasks by **taking turns**

Imagine a coffee shop with one barista and three orders:
- Start pulling the espresso for order 1 → while it runs
- Put ice in the cup for order 2 →
- Start steaming milk for order 3 →
- Finish order 1 once the espresso is ready →
- And so on, taking turns

One person makes several tasks look like they're "in progress at the same time".

**Parallelism:** handling several tasks **literally at the same time**

With three baristas, each can make one drink at the same time. They physically run at once.

```mermaid
graph LR
    subgraph "Concurrency"
        direction TB
        T1["1 thread"]
        T1 --> A1["part of task A"]
        A1 --> B1["part of task B"]
        B1 --> A2["part of task A"]
        A2 --> B2["part of task B"]
    end

    subgraph "Parallelism"
        direction TB
        T2["thread 1"]
        T3["thread 2"]
        T2 --> AA["all of task A"]
        T3 --> BB["all of task B"]
    end
```

**Coroutines mainly provide concurrency.** Several coroutines can take turns on a single thread. Of course, with several threads, such as `Dispatchers.Default`, they also run in parallel.

### How are threads and coroutines different?

Both let you "do several things at once". But they work differently.

**Thread:**
- Managed by the operating system (OS)
- Each thread needs about 1MB of memory (stack)
- Switching between threads (context switch) is expensive
- Create 10,000 of them? The system can't cope

**Coroutine:**
- Managed by the Kotlin runtime
- Each coroutine needs only a few hundred bytes
- Switching costs almost nothing
- 100,000 of them is fine

As an analogy:
- **Thread**: hiring a new employee. Salary, a desk, benefits... expensive.
- **Coroutine**: giving an existing employee several jobs. When one job is waiting, they work on another.

```kotlin
// 10,000 tasks with threads
repeat(10_000) {
    Thread {
        Thread.sleep(1000)
        println("Thread $it done")
    }.start()
}
// Result: OutOfMemoryError, or the system slows to a crawl

// 100,000 tasks with coroutines
runBlocking {
    repeat(100_000) {
        launch {
            delay(1000)  // key point: a non-blocking suspend function
            println("Coroutine $it done")
        }
    }
}
// Result: runs without problems
```

> **Caution**: the coroutine example above works because `delay()` is a **non-blocking suspend function**. If you use `Thread.sleep()` or blocking I/O instead of `delay()`, the thread pool runs dry and you get problems. "Coroutines are lightweight" assumes that they can give the thread back at a suspension point.

---

## Java vs Kotlin: comparing async code

I'd heard "Kotlin Coroutines are great" many times, but it didn't sink in until I compared them myself. I implemented the same feature in Java and in Kotlin.

### Scenario: call two APIs in parallel and combine the results

A simple job: fetch user info and the order list at the same time and combine them.

**Java - using Thread:**

```java
// Java Thread approach
public UserData loadUserData(Long userId) throws InterruptedException {
    AtomicReference<User> userRef = new AtomicReference<>();
    AtomicReference<List<Order>> ordersRef = new AtomicReference<>();
    AtomicReference<Exception> errorRef = new AtomicReference<>();

    Thread userThread = new Thread(() -> {
        try {
            userRef.set(api.fetchUser(userId));
        } catch (Exception e) {
            errorRef.set(e);
        }
    });

    Thread ordersThread = new Thread(() -> {
        try {
            ordersRef.set(api.fetchOrders(userId));
        } catch (Exception e) {
            errorRef.set(e);
        }
    });

    userThread.start();
    ordersThread.start();
    userThread.join();  // wait for completion
    ordersThread.join();

    if (errorRef.get() != null) {
        throw new RuntimeException(errorRef.get());
    }

    return new UserData(userRef.get(), ordersRef.get());
}
```

**Java - using CompletableFuture:**

```java
// Java CompletableFuture approach
public CompletableFuture<UserData> loadUserData(Long userId) {
    CompletableFuture<User> userFuture = CompletableFuture
        .supplyAsync(() -> api.fetchUser(userId), executor);

    CompletableFuture<List<Order>> ordersFuture = CompletableFuture
        .supplyAsync(() -> api.fetchOrders(userId), executor);

    return userFuture
        .thenCombine(ordersFuture, (user, orders) -> new UserData(user, orders))
        .whenComplete((result, error) -> {
            if (error != null) {
                // only log; the exception propagates automatically
                logger.error("Failed to load user data", error);
            }
        });
}
```

**Kotlin - using Coroutines:**

```kotlin
// Kotlin Coroutines approach
// Assume fetchUser and fetchOrders are suspend functions.
// (They do their I/O internally with withContext(Dispatchers.IO).)
suspend fun loadUserData(userId: Long): UserData = coroutineScope {
    val user = async { api.fetchUser(userId) }
    val orders = async { api.fetchOrders(userId) }

    UserData(user.await(), orders.await())
}
```

### Comparing the code

| Aspect | Java Thread | Java CompletableFuture | Kotlin Coroutines |
|------|-------------|------------------------|-------------------|
| Lines of code | ~25 | ~15 | ~5 |
| Error handling | Manual AtomicReference | exceptionally chain | try-catch |
| Readability | Complex | Need to learn functional chains | Similar to synchronous code |
| Cancellation | Manual interrupt handling | Limited | Propagates automatically |
| Debugging | Complex stack traces | Unclear through lambda chains | Clear stack traces |

The coroutine code is by far the shortest and easiest to read. It reads top to bottom like synchronous code, yet it actually runs asynchronously.

### A more complex scenario: sequential + parallel

Let's look at a harder case: authenticate → (fetch user info + orders in parallel) → return the result

**Java CompletableFuture:**

```java
public CompletableFuture<UserData> loadUserDataWithAuth(String token) {
    return authService.validate(token)
        .thenCompose(authResult -> {
            if (!authResult.isValid()) {
                return CompletableFuture.failedFuture(
                    new AuthException("Invalid token")
                );
            }

            CompletableFuture<User> userFuture = CompletableFuture
                .supplyAsync(() -> api.fetchUser(authResult.getUserId()), executor);
            CompletableFuture<List<Order>> ordersFuture = CompletableFuture
                .supplyAsync(() -> api.fetchOrders(authResult.getUserId()), executor);

            return userFuture.thenCombine(ordersFuture, UserData::new);
        })
        .exceptionally(error -> {
            if (error.getCause() instanceof AuthException) {
                throw (AuthException) error.getCause();
            }
            logger.error("Failed", error);
            throw new RuntimeException(error);
        });
}
```

**Kotlin Coroutines:**

```kotlin
suspend fun loadUserDataWithAuth(token: String): UserData {
    val authResult = authService.validate(token)

    if (!authResult.isValid) {
        throw AuthException("Invalid token")
    }

    return coroutineScope {
        val user = async { api.fetchUser(authResult.userId) }
        val orders = async { api.fetchOrders(authResult.userId) }
        UserData(user.await(), orders.await())
    }
}
```

The more complex it gets, the wider the gap. With coroutines you can write code "in the order you think".

---

## Why Kotlin is pushing coroutines

Kotlin has kept emphasizing coroutines since introducing them in 2017. On Android in particular, they became the officially recommended approach. Why?

### Why Android officially recommends them

I looked up why Google recommends coroutines on Android in the [official documentation](https://developer.android.com/kotlin/coroutines):

1. **Main-thread safety**: async work without blocking the UI thread
2. **Structured concurrency**: automatic cancellation tied to the Activity/Fragment lifecycle
3. **Jetpack integration**: official libraries such as Room, Retrofit and WorkManager support coroutines

> The Android Developers documentation states that "coroutines are the recommended solution for asynchronous programming on Android". See the [Kotlin coroutines on Android](https://developer.android.com/kotlin/coroutines) guide for details.

```kotlin
// Safe use in an Activity
class UserActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // lifecycleScope: cancelled automatically when the Activity is destroyed
        lifecycleScope.launch {
            val user = userRepository.getUser(userId)
            binding.userName.text = user.name
        }
    }
}
```

With `lifecycleScope`, the coroutine is cancelled automatically when the Activity is destroyed. There's less to worry about in terms of memory leaks and crashes.

### Learning curve compared with RxJava

RxJava is also a powerful async library. But the barrier to entry is high.

**What you need to know to use RxJava:**
- The difference between Observable, Single, Maybe, Completable and Flowable
- 200+ operators (map, flatMap, switchMap, concatMap...)
- The Scheduler concept
- Backpressure handling
- Hot/Cold Observables

**What you need to know to use coroutines:**
- The suspend keyword
- launch, async
- CoroutineScope
- Dispatcher

Of course coroutines get complicated too once you go deep. But basic use is much easier.

```kotlin
// RxJava: flatMap? concatMap? switchMap?
api.fetchUser(id)
    .flatMap { user -> api.fetchOrders(user.id) }
    .subscribeOn(Schedulers.io())
    .observeOn(AndroidSchedulers.mainThread())
    .subscribe(
        { orders -> showOrders(orders) },
        { error -> showError(error) }
    )

// Coroutines: just write it in order
// (The code below runs inside a suspend function or a coroutine scope.
//  Because fetchUser and fetchOrders are suspend functions, they run
//  on an appropriate Dispatcher internally and don't block the main thread.)
val user = api.fetchUser(id)
val orders = api.fetchOrders(user.id)
showOrders(orders)
```

### The benefits of structured concurrency

"Structured concurrency", the core philosophy of coroutines, makes error handling and cancellation systematic.

```kotlin
// Structured concurrency example
suspend fun processUserData(userId: Long) = coroutineScope {
    val user = async { fetchUser(userId) }       // child 1
    val orders = async { fetchOrders(userId) }   // child 2
    val prefs = async { fetchPreferences(userId) }  // child 3

    // If orders throws:
    // 1. user and prefs are cancelled automatically
    // 2. the exception propagates to the parent (coroutineScope)
    // 3. the caller receives the exception

    UserData(user.await(), orders.await(), prefs.await())
}
```

RxJava and CompletableFuture don't cancel automatically like this. When one fails, the rest keep running, or you have to write the cancellation logic by hand.

---

## Coroutine basics

Now let's see how to actually use them. This is a basic tutorial for first-time users.

### What is the suspend keyword?

`suspend` marks that "this function may be suspended".

```kotlin
// a regular function
fun normalFunction(): String {
    return "Hello"
}

// a suspend function
suspend fun suspendFunction(): String {
    delay(1000)  // wait 1 second (without blocking the thread)
    return "Hello"
}
```

A `suspend` function can be called **only from inside another `suspend` function**. That looks inconvenient at first, but it's a safety net that lets the compiler track async code.

```kotlin
// Compile error: a suspend function can't be called from a regular function
fun main() {
    delay(1000)  // error!
}

// OK: called from a suspend function
suspend fun myFunction() {
    delay(1000)  // OK
}

// OK: called inside a coroutine builder
fun main() {
    runBlocking {
        delay(1000)  // OK
    }
}
```

### launch vs async

Two ways to start a coroutine.

**launch: when you don't need a result**

```kotlin
runBlocking {
    launch {
        delay(1000)
        println("World")
    }
    println("Hello")
}
// Output:
// Hello
// World
```

`launch` returns a `Job`. All it tells you is whether the work is running, completed or cancelled.

**async: when you need a result**

```kotlin
runBlocking {
    val result: Deferred<Int> = async {
        delay(1000)
        42
    }

    println("Computing...")
    println("Result: ${result.await()}")  // wait for the result
}
// Output:
// Computing...
// Result: 42
```

`async` returns a `Deferred<T>`. Call `await()` to get the result.

**Running in parallel:**

```kotlin
suspend fun loadUserData(): UserData = coroutineScope {
    // start both tasks at the same time
    val userDeferred = async { fetchUser() }      // takes 1 second
    val ordersDeferred = async { fetchOrders() }  // takes 1 second

    // wait until both finish
    UserData(
        user = userDeferred.await(),
        orders = ordersDeferred.await()
    )
}
// Total time: about 1 second (not 2!)
```

### When do you use runBlocking?

`runBlocking` is the "bridge" from a regular function into the coroutine world.

```kotlin
// start coroutines from main
fun main() = runBlocking {
    val result = async { fetchData() }
    println(result.await())
}

// use in a test
@Test
fun testSomething() = runBlocking {
    val result = myService.doSomething()
    assertEquals(expected, result)
}
```

**Caution:** `runBlocking` blocks the current thread. Don't use it in production code, especially on the Android main thread.

```kotlin
// Bad: on Android
class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // blocks the main thread! causes an ANR!
        runBlocking {
            val user = fetchUser()
        }
    }
}

// Good: on Android
class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        lifecycleScope.launch {  // non-blocking
            val user = fetchUser()
        }
    }
}
```

### A simple example: downloading files

I made one example of the kind you might actually write.

```kotlin
// download several files in parallel
suspend fun downloadFiles(urls: List<String>): List<File> = coroutineScope {
    urls.map { url ->
        async(Dispatchers.IO) {
            downloadFile(url)
        }
    }.awaitAll()  // wait for every download to finish
}

// usage
fun main() = runBlocking {
    val urls = listOf(
        "https://example.com/file1.pdf",
        "https://example.com/file2.pdf",
        "https://example.com/file3.pdf"
    )

    println("Starting download...")
    val startTime = System.currentTimeMillis()

    val files = downloadFiles(urls)

    val elapsed = System.currentTimeMillis() - startTime
    println("Downloaded ${files.size} files! (${elapsed}ms)")
    // 3 seconds if sequential; about 1 second in parallel
}
```

---

## Why I started studying coroutines

In backend development you can't avoid async work. External API calls, database queries, file I/O... handled synchronously, threads spend far too long waiting.

At first I solved it with `CompletableFuture`. But as the code grew, the `.thenApply().thenCompose().exceptionally()` chains went on forever. Readability hit rock bottom, and when debugging, stack traces were full of meaningless lambdas.

I tried RxJava too. It's powerful, but just learning 200+ operators took a long time. Every time a new teammate joined, the question "what is this?" came up again.

Then I met Kotlin Coroutines. It was refreshing that async code read like synchronous code. But I wanted to know how it worked inside. If I just called it "magic", I wouldn't be confident handling it when something went wrong in production.

---

## Coroutine internals: what the magic really is

### How does a suspend function "stop and resume"?

The secret of the `suspend` keyword is the **Continuation Passing Style (CPS)** transformation.

When the compiler meets a `suspend` function, it implicitly adds a `Continuation` parameter. It's a way of explicitly passing "what to do next when this function finishes".

```kotlin
// the code we write
suspend fun fetchUser(id: Long): User {
    delay(1000)
    return api.getUser(id)
}

// what the compiler turns it into (conceptually)
fun fetchUser(id: Long, continuation: Continuation<User>): Any? {
    // returns the actual result or COROUTINE_SUSPENDED
}
```

Here's the `Continuation` interface:

```kotlin
public interface Continuation<in T> {
    public val context: CoroutineContext
    public fun resumeWith(result: Result<T>)
}
```

It has only two members. `context` is the coroutine's execution environment, and `resumeWith` is the method that says "the result is ready, carry on".

### State machine: what the transformation actually produces

When a `suspend` function calls another `suspend` function, the compiler turns it into a **state machine**. This is the key.

```kotlin
suspend fun loadUserData(userId: Long): UserData {
    val user = fetchUser(userId)      // suspension point 1
    val orders = fetchOrders(userId)  // suspension point 2
    return UserData(user, orders)
}
```

This code becomes the following state machine:

```mermaid
stateDiagram-v2
    [*] --> State0: function called
    State0 --> State1: fetchUser() called
    State1 --> State2: fetchUser() done
    State2 --> State3: fetchOrders() called
    State3 --> [*]: fetchOrders() done, result returned

    note right of State0: label = 0
    note right of State1: user saved, label = 1
    note right of State2: label = 2
    note right of State3: orders saved, final result
```

The conceptual decompiled code makes it clearer:

```kotlin
// The state machine the compiler generates (conceptual)
class LoadUserDataStateMachine(
    completion: Continuation<Any?>
) : ContinuationImpl(completion) {
    var label = 0
    var user: User? = null   // local variable promoted to a field
    var userId: Long = 0

    override fun invokeSuspend(result: Result<Any?>): Any? {
        when (label) {
            0 -> {
                // initial state
                label = 1
                val fetchResult = fetchUser(userId, this)
                if (fetchResult == COROUTINE_SUSPENDED) {
                    return COROUTINE_SUSPENDED  // give the thread back
                }
                user = fetchResult as User
            }
            1 -> {
                // re-entry after fetchUser completes
                user = result.getOrThrow() as User
                label = 2
                val ordersResult = fetchOrders(userId, this)
                if (ordersResult == COROUTINE_SUSPENDED) {
                    return COROUTINE_SUSPENDED
                }
                return UserData(user!!, ordersResult as List<Order>)
            }
            2 -> {
                // re-entry after fetchOrders completes
                val orders = result.getOrThrow() as List<Order>
                return UserData(user!!, orders)
            }
        }
        throw IllegalStateException()
    }
}
```

The important points:

1. **Local variables become class fields.** `user` and `userId` are stored as fields of the state machine.
2. **The `label` field tracks the current state.** On re-entry it knows where to continue from.
3. **Returning `COROUTINE_SUSPENDED` gives the thread back.** It hands control back instead of blocking.

### Why are they 6x lighter than threads?

Now the substance behind "lightweight" becomes visible.

**Creating a thread:**
- Allocates a default 1MB stack
- Allocates OS-level resources
- The Thread object + ThreadLocal variables

**Creating a coroutine:**
- A state machine object (a few hundred bytes)
- A Continuation object (tens of bytes)
- Space to store local variables as fields

The following are experiment results often cited in the Kotlin community. The numbers vary by environment, but the rough ratio shows up consistently:

| Concurrent tasks | Thread memory | Coroutine memory | Ratio |
|--------------|---------------|------------------|------|
| 100 | ~12 MB | ~2 MB | ~6:1 |
| 1,000 | ~125 MB | ~21 MB | ~6:1 |
| 10,000 | Thread creation fails | ~208 MB | - |

> **Note**: Vasiliy Zukanov's [Kotlin Coroutines vs Threads Memory Benchmark](https://www.techyourchance.com/kotlin-coroutines-vs-threads-memory-benchmark/) measured a similar ratio. The absolute values change with JVM version, OS and heap settings, but the trend that coroutines are more memory-efficient than threads holds.

Handling 10,000 concurrent tasks with threads is more than the system can take. Coroutines handle it easily.

Context switch costs differ a lot too:

```kotlin
// Thread context switch: on the order of microseconds
// - OS-level work (switch to kernel mode)
// - save/restore registers and stack

// Coroutine switch: relatively much lighter
// - re-enter the state machine in user space
// - includes Dispatcher scheduling + context capture costs
// - less overhead than a thread switch
```

The coroutine switch cost is sometimes simplified to "just changing the label field", but in reality it includes the cost of the Dispatcher scheduling the next run and capturing the CoroutineContext. Even so, it's relatively light compared with an OS-level thread context switch.

---

## Context, Job, Dispatcher: how the three pillars relate

To understand coroutines you need three core concepts. Their relationship confused me at first, but it became clear once I sorted it out.

### CoroutineContext: a collection of execution settings

```kotlin
public interface CoroutineContext {
    public operator fun <E : Element> get(key: Key<E>): E?
    public operator fun plus(context: CoroutineContext): CoroutineContext
    public fun minusKey(key: Key<*>): CoroutineContext
}
```

A `CoroutineContext` is a set of elements. Like a Map, you combine them with the `+` operator and pull elements out by key.

```kotlin
// combining contexts
val context = Dispatchers.IO + Job() + CoroutineName("DataLoader")

// extracting elements
val dispatcher = context[ContinuationInterceptor]
val job = context[Job]
val name = context[CoroutineName]
```

### Job: the lifecycle manager

A Job controls a coroutine's lifecycle. It handles cancellation, tracking completion, and parent-child relationships.

```mermaid
graph TD
    subgraph "Job states"
        A["New"] --> B["Active"]
        B --> C["Completing"]
        C --> D["Completed"]
        B --> E["Cancelling"]
        E --> F["Cancelled"]
    end
```

What matters is the **parent-child relationship**:

```kotlin
val parentJob = Job()
val scope = CoroutineScope(parentJob + Dispatchers.Default)

scope.launch {          // child1
    launch {            // grandchild
        delay(10000)
    }
}

scope.launch {          // child2
    delay(5000)
}

// cancel the parent → all children are cancelled recursively
parentJob.cancel()
```

Cancelling the parent Job cancels every child coroutine. That's the heart of **structured concurrency**.

### Dispatcher: which thread runs it

The Dispatcher decides which thread a coroutine runs on.

| Dispatcher | Use | Thread pool size |
|------------|------|----------------|
| `Dispatchers.Default` | CPU-intensive work | Number of CPU cores |
| `Dispatchers.IO` | Blocking I/O work | Up to 64 |
| `Dispatchers.Main` | UI thread | 1 |
| `Dispatchers.Unconfined` | No constraint | The calling thread |

```kotlin
suspend fun loadData(): String {
    println("Start: ${Thread.currentThread().name}")  // main

    val data = withContext(Dispatchers.IO) {
        println("IO: ${Thread.currentThread().name}") // DefaultDispatcher-worker-1
        fetchFromNetwork()
    }

    println("After: ${Thread.currentThread().name}")  // main
    return data
}
```

When you switch Dispatchers with `withContext`, that block runs on the given thread pool and returns to the original Dispatcher when it finishes.

### Putting the three together

```mermaid
graph TB
    subgraph "CoroutineScope"
        CTX["CoroutineContext"]
        CTX --> JOB["Job: lifecycle"]
        CTX --> DISP["Dispatcher: thread"]
        CTX --> NAME["Name: debugging"]
        CTX --> EH["ExceptionHandler: exceptions"]
    end

    SCOPE["launch / async"] --> CHILD["Child Coroutine"]
    CHILD --> CTX2["new Job + inherited Context"]
```

```kotlin
val scope = CoroutineScope(
    SupervisorJob() +
    Dispatchers.Default +
    CoroutineName("MyApp") +
    CoroutineExceptionHandler { _, e -> log.error("Uncaught", e) }
)

scope.launch {
    // This coroutine's Context:
    // - Job: a new child Job (with the SupervisorJob as parent)
    // - Dispatcher: Dispatchers.Default (inherited)
    // - Name: CoroutineName("MyApp") (inherited)
    // - ExceptionHandler: inherited
}
```

One thing to watch: **the Job is not simply inherited, it's "replaced".** Starting a new coroutine creates a new Job and sets the parent's Job as its `parent`. The other Context elements (Dispatcher, CoroutineName, ExceptionHandler) are inherited as they are.

The example above uses `SupervisorJob()`, which behaves differently from a plain `Job()`:

- **Plain Job**: when a child fails with an exception, the failure propagates to the parent, and the parent cancels all its other children.
- **SupervisorJob**: a child's failure doesn't propagate to the parent or its siblings. Each child fails independently.

In both cases, **cancelling the parent cancels all children**. The difference is **the direction of propagation when a child fails**:

```kotlin
// Plain Job: one child fails → everything is cancelled
val scope = CoroutineScope(Job())
scope.launch { throw Exception("Boom") }  // child1 fails
scope.launch { delay(10000) }             // child2 is cancelled too

// SupervisorJob: one child fails → the others keep going
val scope = CoroutineScope(SupervisorJob())
scope.launch { throw Exception("Boom") }  // only child1 fails
scope.launch { delay(10000) }             // child2 keeps running
```

In production you choose based on the situation. For a server handling independent requests, `SupervisorJob` fits. When the result only means something if every task succeeds, a plain `Job` is right.

---

## Comparison with other async patterns

### RxJava vs Coroutines

Implementing the same scenario both ways makes the difference clear.

**Scenario: call two APIs and combine**

```kotlin
// RxJava
fun loadUserData(userId: Long): Single<UserData> {
    return Single.zip(
        api.fetchUser(userId).subscribeOn(Schedulers.io()),
        api.fetchOrders(userId).subscribeOn(Schedulers.io()),
        BiFunction { user, orders -> UserData(user, orders) }
    )
    .observeOn(AndroidSchedulers.mainThread())
    .doOnError { logger.error("Failed", it) }
}

// Coroutines
suspend fun loadUserData(userId: Long): UserData = coroutineScope {
    val user = async { api.fetchUser(userId) }
    val orders = async { api.fetchOrders(userId) }

    try {
        UserData(user.await(), orders.await())
    } catch (e: Exception) {
        logger.error("Failed", e)
        throw e
    }
}
```

The coroutine version reads more familiarly. Errors are handled with an ordinary try-catch, and parallel execution with `async/await` is intuitive.

**Trade-offs:**

| Aspect | RxJava | Coroutines |
|------|--------|------------|
| Learning curve | Steep (200+ operators) | Gentle |
| Readability | Functional chains | Procedural style |
| Error handling | `onError`, `onErrorReturn` | try-catch |
| Cancellation | Manual `Disposable` management | Structured concurrency |
| Backpressure | Built into `Flowable` | `Flow` + `buffer()` |
| Memory | Heavy (Observable chains) | Light (state machine) |

**Migration strategy:**

You can move from RxJava to coroutines gradually:

```kotlin
// add the kotlinx-coroutines-rx3 dependency

// Observable → Flow
val flow: Flow<User> = observable.asFlow()

// Single → suspend function
suspend fun getUser(): User = single.await()
```

### CompletableFuture vs Coroutines

```kotlin
// CompletableFuture
fun loadUserData(userId: Long): CompletableFuture<UserData> {
    val userFuture = CompletableFuture.supplyAsync(
        { api.fetchUser(userId) }, executorService
    )
    val ordersFuture = CompletableFuture.supplyAsync(
        { api.fetchOrders(userId) }, executorService
    )

    return userFuture.thenCombine(ordersFuture) { user, orders ->
        UserData(user, orders)
    }.exceptionally { error ->
        logger.error("Failed", error)
        throw error
    }
}

// Coroutines
suspend fun loadUserData(userId: Long): UserData = coroutineScope {
    val user = async { api.fetchUser(userId) }
    val orders = async { api.fetchOrders(userId) }
    UserData(user.await(), orders.await())
}
```

Problems with CompletableFuture:
- Readability drops as `thenCombine`, `thenCompose` and `exceptionally` chains grow
- The `cancel()` method is weak (cancellation doesn't propagate properly)
- You have to manage the Executor by hand

### Project Loom (virtual threads) vs Coroutines

Will the virtual threads introduced in Java 21 replace coroutines? Here's what I noticed using both.

```java
// Java Virtual Threads
void loadData() {
    try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
        var userTask = executor.submit(() -> fetchUser());
        var ordersTask = executor.submit(() -> fetchOrders());

        var user = userTask.get();
        var orders = ordersTask.get();
        return new UserData(user, orders);
    }
}
```

```kotlin
// Kotlin Coroutines
suspend fun loadData(): UserData = coroutineScope {
    val user = async { fetchUser() }
    val orders = async { fetchOrders() }
    UserData(user.await(), orders.await())
}
```

**Performance comparison (I/O bound, 1 million requests):**

| Metric | Virtual Threads | Coroutines |
|------|-----------------|------------|
| Throughput | Very high | Slightly higher |
| Memory | Low | Lower |

Under extreme I/O load, coroutines come out slightly ahead. But the practical difference isn't large.

**Key differences:**

```mermaid
graph LR
    subgraph "Project Loom"
        VT["Virtual Thread"]
        VT --> |"existing code"|CODE1["synchronized, Thread.sleep"]
        VT --> |"pro"|ADV1["Full Java compatibility"]
        VT --> |"con"|DIS1["Weak structured concurrency"]
    end

    subgraph "Kotlin Coroutines"
        CO["suspend function"]
        CO --> |"required"|CODE2["suspend keyword"]
        CO --> |"pro"|ADV2["Language-level safety"]
        CO --> |"pro"|ADV3["Structured Concurrency"]
        CO --> |"pro"|ADV4["Multiplatform support"]
    end
```

| Aspect | Virtual Threads | Coroutines |
|------|-----------------|------------|
| Learning curve | Low (existing Thread API) | Medium (`suspend` keyword) |
| Safety | Synchronization problems possible | Safer (`suspend` enforced) |
| Cancellation | Weak (interrupt) | Strong (cancellation propagation) |
| Java compatibility | Full | Medium |
| Multiplatform | JVM only | KMP support |

**Conclusion:** even if Loom is widely adopted, coroutines keep their value. Elegant structured concurrency, language-level `suspend` safety and multiplatform support are hard for Loom to replace.

---

## Production-level patterns

These are patterns you run into in real production. I focused on the places where I made mistakes at first.

### Error handling: don't swallow CancellationException

I thought about this one a lot. The usual try-catch habit becomes a problem with coroutines.

```kotlin
// Wrong
try {
    someCoroutineWork()
} catch (e: Exception) {  // also catches CancellationException!
    logger.error("Error", e)
    // coroutine cancellation is ignored → cancellation propagation is broken
}

// Right
try {
    someCoroutineWork()
} catch (e: CancellationException) {
    throw e  // must be rethrown
} catch (e: Exception) {
    logger.error("Error", e)
}
```

`runCatching` has the same problem:

```kotlin
// Problem: runCatching also catches CancellationException
runCatching { someCoroutineWork() }
    .onFailure { logger.error("Error", it) }  // logs cancellation as an error!

// Fix: a custom extension function that supports suspend functions
suspend inline fun <T> runCatchingCancellable(
    block: suspend () -> T
): Result<T> {
    return try {
        Result.success(block())
    } catch (e: CancellationException) {
        throw e  // cancellation must always propagate
    } catch (e: Exception) {
        Result.failure(e)
    }
    // Note: this deliberately catches only Exception.
    // Errors (OutOfMemoryError and the like) are fatal and unrecoverable,
    // so the right handling is to let them propagate instead of catching them.
    // The standard runCatching catches Throwable,
    // but in business logic it's safer to handle only Exception.
}

// usage
suspend fun loadData(): Result<User> = runCatchingCancellable {
    api.fetchUser()  // can call suspend functions
}
```

### coroutineScope vs supervisorScope

It took me a while to understand the difference between these two scopes.

```kotlin
// coroutineScope: if any one fails, all are cancelled
suspend fun loadAllData(): UserData = coroutineScope {
    val user = async { fetchUser() }
    val orders = async { fetchOrders() }
    val prefs = async { fetchPreferences() }

    // if orders fails → user and prefs are cancelled too
    UserData(user.await(), orders.await(), prefs.await())
}

// supervisorScope: other work continues even when one fails
suspend fun loadAllDataSafe(): UserData = supervisorScope {
    val user = async { runCatching { fetchUser() } }
    val orders = async { runCatching { fetchOrders() } }
    val prefs = async { runCatching { fetchPreferences() } }

    UserData(
        user = user.await().getOrNull() ?: User.guest(),
        orders = orders.await().getOrElse { emptyList() },
        prefs = prefs.await().getOrElse { defaultPrefs }
    )
}
```

**How to choose:**
- If all the data is required → `coroutineScope`
- If partial failure is acceptable → `supervisorScope`

### Testing: inject a TestDispatcher

Hard-coding the Dispatcher makes testing hard. I struggled with this at first because I didn't know it.

```kotlin
// Bad
class UserRepository(private val api: UserApi) {
    suspend fun getUser(id: Long): User {
        return withContext(Dispatchers.IO) {  // can't be tested!
            api.fetchUser(id)
        }
    }
}

// Good
class UserRepository(
    private val api: UserApi,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    suspend fun getUser(id: Long): User {
        return withContext(ioDispatcher) {
            api.fetchUser(id)
        }
    }
}

// test
@Test
fun testGetUser() = runTest {
    val testDispatcher = StandardTestDispatcher(testScheduler)
    val repository = UserRepository(mockApi, testDispatcher)

    val result = repository.getUser(1L)
    assertEquals("John", result.name)
}
```

### Debugging: name your coroutines

When something went wrong in production, it was hard to find which coroutine was the problem. Adding a `CoroutineName` makes debugging much easier.

```kotlin
// add the JVM option
// -Dkotlinx.coroutines.debug

launch(CoroutineName("UserLoader")) {
    println("Running in ${Thread.currentThread().name}")
}

// Output:
// Running in DefaultDispatcher-worker-1 @UserLoader#1
```

### Practical pattern: retry with backoff

When network requests fail intermittently, you need a retry pattern:

```kotlin
suspend fun <T> retryWithBackoff(
    times: Int = 3,
    initialDelay: Long = 100,
    maxDelay: Long = 1000,
    factor: Double = 2.0,
    block: suspend () -> T
): T {
    var currentDelay = initialDelay
    repeat(times - 1) { attempt ->
        try {
            return block()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            logger.warn("Attempt ${attempt + 1} failed", e)
        }
        delay(currentDelay)
        currentDelay = (currentDelay * factor).toLong().coerceAtMost(maxDelay)
    }
    return block()  // last attempt
}

// usage
suspend fun fetchUser(id: Long): User {
    return retryWithBackoff(times = 3) {
        api.getUser(id)
    }
}
```

### Practical pattern: applying a timeout

When you can't wait forever:

```kotlin
suspend fun loadWithTimeout(userId: Long): UserData? {
    return try {
        withTimeout(5000) {  // 5-second timeout
            coroutineScope {
                val user = async { fetchUser(userId) }
                val orders = async { fetchOrders(userId) }
                UserData(user.await(), orders.await())
            }
        }
    } catch (e: TimeoutCancellationException) {
        logger.warn("Timeout loading user data")
        null
    }
}
```

---

## Cautions and anti-patterns

The places where it's easy to make mistakes in production.

### Don't use GlobalScope

```kotlin
// Never do this
class UserRepository {
    fun loadUser(id: Long) {
        GlobalScope.launch {  // who cancels this coroutine?
            val user = api.getUser(id)
        }
    }
}

// Good: inject the scope
class UserRepository(private val scope: CoroutineScope) {
    fun loadUser(id: Long) {
        scope.launch {
            val user = api.getUser(id)
        }
    }
}
```

`GlobalScope` breaks structured concurrency. Its coroutines can live until the app shuts down, and it's unclear who is responsible for cancelling them.

### Don't run blocking code on the Default dispatcher

```kotlin
// Bad
suspend fun readFile(path: String): String {
    return withContext(Dispatchers.Default) {
        File(path).readText()  // blocking I/O!
    }
}

// Good
suspend fun readFile(path: String): String {
    return withContext(Dispatchers.IO) {
        File(path).readText()
    }
}
```

`Dispatchers.Default` has as many threads as there are CPU cores. Doing blocking I/O there can clog the whole Default pool.

### An exception in async blows up at await

```kotlin
val scope = CoroutineScope(SupervisorJob() + exceptionHandler)

scope.launch {
    val deferred = async {
        throw Exception("Error in async")
    }
    // no exception up to this point!
    // it doesn't go to exceptionHandler either

    try {
        deferred.await()  // throws here
    } catch (e: Exception) {
        // you have to handle it here
    }
}
```

`async` doesn't throw the exception right away; it defers it until `await()` is called. `CoroutineExceptionHandler` can't catch exceptions from `async` either.

---

## Wrapping up

Digging deep into coroutines, I learned they're not "magic" but a carefully designed system. The state machine transformation, continuation-passing style, structured concurrency... each one is a design with a reason behind it.

The parts that felt overwhelming at first now feel natural. Of course there's still a lot I don't know, such as span propagation breaking in APM integrations, or optimization under extreme load. I'll have to keep studying those.

I hope this post helps anyone who, like me, wondered what goes on inside coroutines.

**Key takeaways:**

1. **Coroutines are state machines.** At every `suspend` point they save their state and give the thread back.
2. **They're 6x lighter than threads.** A Continuation object of a few hundred bytes instead of a 1MB stack.
3. **Keep structured concurrency.** No `GlobalScope`; inject the scope.
4. **Don't swallow CancellationException.** It breaks cancellation propagation.
5. **Inject the Dispatcher.** It gives you testability and flexibility.

---

## References

- [Kotlin Coroutines official documentation](https://kotlinlang.org/docs/coroutines-overview.html)
- [kotlinx.coroutines API Reference](https://kotlinlang.org/api/kotlinx.coroutines/)
- [KEEP Proposal - Coroutines](https://github.com/Kotlin/KEEP/blob/master/proposals/coroutines.md)
- [The Beginner's Guide to Kotlin Coroutine Internals - DoorDash Engineering](https://doordash.engineering/2021/11/09/the-beginners-guide-to-kotlin-coroutine-internals/)
- [Kotlin coroutines on Android - Android Developers](https://developer.android.com/kotlin/coroutines)
- [Best practices for coroutines in Android](https://developer.android.com/kotlin/coroutines/coroutines-best-practices)
- [Testing Kotlin coroutines on Android](https://developer.android.com/kotlin/coroutines/test)
- [Java Virtual Threads vs Kotlin Coroutines](https://dev.to/devsegur/java-virtual-threads-vs-kotlin-coroutines-4ma8)
- [Kotlin Coroutines vs Threads Memory Benchmark](https://www.techyourchance.com/kotlin-coroutines-vs-threads-memory-benchmark/)
