---
author: Myeonsoo Kim
title: "Why test metadata didn't end with a single Map: the mutability boundary of a public API"
description: "While contributing a type-safe test metadata API to Kotest, I split mutability at registration time, immutability at execution time and the precedence of configuration layers. This post explains how, through the PR review and the code."
pubDatetime: 2026-08-01T13:00:00+09:00
draft: false
translationKey: kotest-test-metadata-api-design
tags:
  - Kotlin
  - Kotest
  - OpenSource
  - API Design
  - Kotlin Multiplatform
series: kotest-contributions
seriesOrder: 1
---

Sometimes you want to attach information to a test: an issue number, the owning team, a feature name, a severity. The easiest place to start is an annotation.

```kotlin
@Issue("PAY-123")
class PaymentSpec : FunSpec()
```

In a Kotlin Multiplatform library, though, that choice immediately becomes a boundary. JVM reflection can read annotations, but JS, Native and Wasm can't read them the same way. And if you add `issueUrl`, `owner`, `story` to `TestConfig` one at a time, the framework itself has to change every time a new kind of metadata appears.

This post covers the type-safe test metadata API that started from Kotest [issue #5103](https://github.com/kotest/kotest/issues/5103) and was merged as [PR #5905](https://github.com/kotest/kotest/pull/5905). The point is not that a `Map` was added. The point is that **who can change values and when, and from when on everyone can only read them**, became part of the public API.

![The problem statement and merge status of PR #5905](/images/kotest/pr-5905-review-feedback.png)

*Figure 1. PR #5905 proposed separate roles for the metadata key, the registration-time container, the execution-time snapshot and the resolver, and was merged on April 14, 2026. The original text and the full change are in [PR #5905](https://github.com/kotest/kotest/pull/5905).*

## 1. Where metadata has to flow in Kotest

Kotest is a Kotlin test framework. Users register tests with DSLs such as `FunSpec` and `DescribeSpec`, and the engine runs the registered tests hierarchically. Extensions and listeners receive the running `TestCase` to build reports or integrate with external tools.

The metadata in question has to follow the same flow.

```text
spec defaults ──┐
spec DSL ───────┼─> TestConfigResolver ─> ResolvedTestMetadata ─> extension / listener
container config┤
test config ────┘
```

There are two different times here.

- **Registration time**: the spec body runs and containers and tests are created. The DSL naturally wants to add values like `metadata[Issue] = ...`.
- **Execution time**: many tests and extensions read the metadata. If the object changes at this point, the same test can show different values to different readers.

Handling both with the same `MutableMap` from the start keeps usage short, but it hands the problem of shared state during execution to the API's users.

## 2. Why I didn't expose `Map<String, Any>` directly

String keys are a quick way to start.

```kotlin
metadata["owner"] = "payments"
metadata["owner"] = User("kim") // what if another module writes this?
```

If two modules use the same name with different types, the cast fails late, on the reading side. So I put the type into the key itself.

```kotlin
val Issue = MetadataKey<String>("Issue")
val Owner = MetadataKey<String>("Owner")

metadata[Issue] = "PAY-123"
val issue: String? = resolved[Issue]
```

The identity of `MetadataKey<T>` is not just `name` but `name + type`. So `MetadataKey<String>("Owner")` and `MetadataKey<User>("Owner")` are different keys. `Any` inside the storage can't be avoided, but input and lookup in the public API are constrained through the generic key.

This choice has a cost too. Two keys with the same string name but different types become distinct metadata instead of a "collision". But I judged that, for a library API, preserving the type contract each caller chose is better than silently allowing ambiguous global string collisions. The initial design and the alternatives I left on the issue are in the [issue comment](https://github.com/kotest/kotest/issues/5103#issuecomment-4240979525).

## 3. Mutability and immutability did not get the same type

The model I first proposed had three roles.

| Type | When it is used | What it allows |
| --- | --- | --- |
| `TestMetadata` | spec registration | Adding key-value pairs |
| `TestConfig.metadata` | test/container config | Passing configuration |
| `ResolvedTestMetadata` | execution and extensions | Type-safe lookup |

The core of this split is not "let's use a concurrent collection". It is making **mutation itself unnecessary** at execution time. The resolver merges all configuration layers and then builds a `ResolvedTestMetadata` snapshot, and extensions and listeners receive only this snapshot.

```kotlin
// Registration time: the spec DSL can add.
metadata[Issue] = "PAY-123"

// Execution time: an extension reads the resolved snapshot.
val issue = testConfigResolver.metadata(testCase)[Issue]
```

This way there is no path where an extension accidentally does `metadata[Issue] = ...` and changes even another test's report. Instead of patching parallel-execution safety with a lock after the fact, the lifetime during which state can change is closed off at the registration stage.

## 4. The decision the review changed: why `TestConfig` has no mutable container

In the first version of the PR, I proposed test/container configuration like this too.

```kotlin
test("refund").config(
   metadata = TestMetadata().also { it[Owner] = "payments-team" }
) { /* ... */ }
```

In the review, the maintainer pointed out that "it looks like replacing the framework-created metadata instance with a new object, which can be hard to predict". The exact question is in the [review comment](https://github.com/kotest/kotest/pull/5905#issuecomment-4241135445).

This feedback was not a matter of syntax taste. The existing `tags` and `extensions` in `TestConfig` are all immutable settings that pass values. Putting a mutable container into test configuration mixes these two models.

```text
spec DSL          : accumulates registration state owned by the framework
test.config(...)  : declares one test's configuration value
```

If both models are expressed with the same `TestMetadata`, users have to work out every time "am I adding to the existing values, or replacing the object?" So after the review I split the roles more sharply.

```kotlin
// spec registration: add to the mutable container owned by the framework
metadata[Issue] = "PAY-123"

// test/container config: declare an immutable value
test("refund").config(
   metadata = mapOf(Owner to "payments-team")
) { /* ... */ }
```

As I stated in my [follow-up reply](https://github.com/kotest/kotest/pull/5905#issuecomment-4241457176), `TestMetadata` stayed in spec-level registration and `TestConfig.metadata` became `Map<MetadataKey<*>, Any>`. This decision gave up one convenience method in exchange for **making ownership and mutability visible just from where the call is made**.

## 5. Inheritance reused the existing config resolution instead of a new algorithm

Metadata needs precedence, because you need to be able to put a common issue on a spec and specify a different issue on a particular test.

```kotlin
spec default      : Issue = "COMMON-1"
spec DSL          : Issue = "PAY-123"
container config  : Owner = "payments"
test config       : Issue = "PAY-456"

resolved test     : Issue = "PAY-456", Owner = "payments"
```

The rule I chose is **child wins per key**. If a more inner test specifies the same key, its value wins. The important point is that I did not build a new parent traversal just for metadata. I reused the test parent chain of `TestConfigResolver`, which Kotest already used to resolve settings such as `tags`, and overwrote values in order from lowest precedence up.

```kotlin
spec defaults → spec DSL → outer container → inner container → test
```

The trade-off of this choice is clear too. If the same key is specified at several levels, the last value stays without a warning. I could have made a merge conflict an error, but aligning with Kotest's existing model, where a closer scope overrides a general setting, was more predictable for test configuration. Instead, the resolver tests pin down inheritance and override separately.

## 6. What I deliberately did not do

This change did not replace `tags` and `severity` with metadata wholesale. That migration would broadly change the existing APIs, the docs and even extension behavior. The goal of this PR was to build **common infrastructure** for custom metadata, and redesigning the existing domain-specific APIs was left as a later decision.

I also did not take the option of keeping JVM annotations and adding a reflection fallback. That approach first builds an API that is convenient only on the JVM and makes it mean something different on other targets. Putting a key-value model that works in `commonMain` at the center means extension authors don't have to split their metadata collection path per target.

## 7. A public library change doesn't end with implementation tests

PR #5905 changed not only the engine source but also the public API dump and the resolver tests. The invariants it verified are these.

- Keys with the same name and the same type are equal. If the name or the type differs, they are different.
- During registration, values can be added, but execution-time readers only see an immutable snapshot.
- Parent metadata is inherited, and a child overrides the same key.
- The existing engine tests keep passing, and only the newly added public surface shows up in the API dump.

In other words, rather than just "the new tests passed", this change also checked **which source and binary contract users see when they upgrade to the next version**. The final merge commit and the 12 changed files are in the [PR's files changed](https://github.com/kotest/kotest/pull/5905/files).

## FAQ

**Why not use a concurrent map?**

A concurrent data structure only makes mutation safe; it doesn't decide whether metadata may be changed during execution. I provided a mutable API at the registration stage and passed an immutable snapshot at the execution stage, removing the range in which mutation was needed at all.

**Why `MetadataKey<T>` rather than `Map<String, Any>`?**

Because extension libraries can independently use the same string. Making name and type the key identity and wrapping it in a generic lookup moved the error from a cast failure while an extension runs to the boundary where the API is used.

**What changed in the review?**

At first, a mutable `TestMetadata` was passed to `TestConfig` as well. After the review, I separated the accumulated state of spec registration from the declarative value of test config, and changed the latter to an immutable `Map`. It was a fix that made state ownership clearer rather than one that changed the amount of code.

## Wrapping up

The judgment this contribution leaves is simple. In a framework API, `mutable` is not a data-structure choice but a declaration of **who owns the state, and until when**. That is also why the metadata was not made into a single map but split into a registration container, a configuration value and an execution snapshot.

The next post covers why a type-safe assertion that passed on the JVM caused a linker failure in a Kotlin/Native consumer, and which fix path I took while keeping the public API.

## References

- [Kotest issue #5103 — Store arbitrary test metadata](https://github.com/kotest/kotest/issues/5103)
- [Kotest PR #5905 — type-safe test metadata API](https://github.com/kotest/kotest/pull/5905)
- [Maintainer review on mutable config metadata](https://github.com/kotest/kotest/pull/5905#issuecomment-4241135445)
- [Review response and final `Map` decision](https://github.com/kotest/kotest/pull/5905#issuecomment-4241457176)
