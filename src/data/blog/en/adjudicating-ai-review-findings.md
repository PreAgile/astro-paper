---
author: Myeonsoo Kim
pubDatetime: 2026-11-03T10:00:00.000Z
title: "Judging 15 AI review findings one by one: checking the code and reproducing defects as failing tests"
featured: false
draft: true
depth: deep-dive
translationKey: adjudicating-ai-review-findings
series: delayed-job-platform
seriesOrder: 3
tags:
  - AIAgents
  - CodeReview
  - Testing
  - Reliability
description: |
  I asked a different AI tool to review a booking-cancellation notification change three times. I did not apply what the review said. For each finding I reopened the code and decided to apply it, reject it, or accept the risk, and I reproduced each defect as a failing test before fixing it. This is a record of one change. I have not measured team-level effects.
---

<!--
Before publishing (not rendered)
- [ ] Company approval
- [ ] No partner names, internal service or table names, or internal codes
- [ ] Update the section 5 table and section 7 limits once later pull requests are measured
-->

## Table of contents

> TL;DR
>
> Our service notifies the sales channel that sold a flight booking (the partner) whenever the booking changes. In the previous post I changed how we notify partners when an unpaid booking is cancelled after its payment deadline. If that change is wrong, the partner's page shows the wrong status, the same cancellation is announced twice, or a booking that could still be paid gets cancelled. So I asked an AI tool, different from the one that helped me write the code, for three independent reviews: after the design, after the implementation, and before rollout.
>
> The reviews raised 15 findings. Some were real defects, some misread the code, and some were real risks we chose not to fix. All three kinds were written in the same confident tone.
>
> So I set one rule: two AI tools agreeing is not evidence. I reopen the code for each finding and decide, and I reproduce each defect I apply as a failing test before I fix it. The result: 7 applied, 4 rejected, 1 deferred, 2 accepted as risks, and 1 written into the deployment steps to avoid.
>
> This is one change, so I make no claims about team productivity or fewer defects.

### Evidence card

| Item | Evidence |
| --- | --- |
| Reviewed change | The payment-deadline expiry notification decision (previous post in this series) |
| Reviews | One after the design, one after the implementation, one before rollout |
| Outcomes | Design, 7 findings: 5 applied, 1 rejected, 1 deferred. Implementation, 5 findings: 2 applied, 3 rejected. Rollout, 3 findings: 2 accepted as risks, 1 avoided through the deployment steps |
| Reproduction | The 2 applied implementation defects were reproduced by 3 failing tests first, and the full suite passed after the fix |
| Not verified | Defects the reviews missed, comparison with no review, team-wide use |

---

## 0. Two findings in the same confident tone: one wrong, one right

I wrote the code for this change with an AI coding tool. I gave the review to an AI tool from a different company. A tool that reviews its own work can miss the same mistakes it made.

The first review said, "A partner-requested cancellation is recorded in two separate writes, so two notifications can go out." It was stated as fact. When I opened the code, no such write path existed. The second review said, in the same tone, "The decision uses the wrong time." That one was a real defect.

The tone of the sentence could not tell the two apart. This post is about how I did.

### 0.1 Terms used in this post

| Term | Meaning |
| --- | --- |
| Partner | The sales channel that sold the booking to the customer. It receives our notifications and shows the status on its "my bookings" page |
| Regression | Breaking behavior that used to work while fixing something else |
| Independent review | A review where the reviewer gets the goal, the rules, and the changed code, but not my conclusion |
| Judging | Checking one finding against the code and deciding to apply it, reject it, or accept the risk |
| Invariant | A rule that must hold regardless of processing order or retries. Here: one notification per cancellation |
| Processing batch | The unprocessed rows for one order that the notification worker reads and handles together |
| Reproduce as a failing test | Write a test that fails if the defect exists, and watch it fail before fixing anything |

## 1. The mission: use the review without being led by it

If this change is wrong, three things go wrong.

- The partner's page shows "cancelled" for a booking that should show "expired".
- The same cancellation is announced twice, and the page changes state twice.
- A booking that could still be paid gets cancelled. That cannot be undone.

That is why I added independent reviews. I also decided not to apply review results as they came. Applying a wrong finding adds an unnecessary change and can break code that worked.

## 2. Why review results need judging

The findings in these reviews came in three kinds.

- A defect. The code breaks a rule and needs a fix.
- A misreading. The reviewer read the code wrong. Applying it can add an unnecessary change or a regression.
- A risk to accept. The finding is right, but cost or scope means we do not fix it now. If we do not fix it, we write down why.

These reviews wrote all three kinds in the same tone. So I, on the receiving side, had to judge each one.

## 3. The judging procedure

| Step | What | Why |
| --- | --- | --- |
| Hand over | Goal, invariants, reproduction conditions, repository paths, commit id, the target diff | The reviewer looks at the same thing I do |
| Hold back | My conclusions and the long conversation | The reviewer does not lean toward confirming my answer |
| Permissions | Read-only. No edits, commits, or remote access | The review cannot change what it reviews |
| Rounds | One initial review, plus one round that checks only the fixed defect | The scope stays fixed instead of going back and forth |
| Judge | Reopen the code for each finding and decide: apply, reject, or accept the risk | Agreement is not used as evidence |
| Reproduce | Write a failing test first for each defect I apply | The standard for "fixed" exists before the fix |
| Check the target | Compare the commit and the diff hash at the start and the end | The target did not change during the review |

## 4. Why I judged three cases differently

### 4.1 Rejected: "a partner cancellation is recorded in two writes"

The design review claimed this: a partner-requested cancellation stores the status change and the notification record separately. If they land in different processing batches, two notifications go out.

I reopened the function that records that cancellation. This is a public post, so the code is not included. It stores one history row that already carries the notification type, in a single write. There is no split. I rejected the finding and recorded the reason and the code location in my work log.

Part of the same finding was right, though. Notifications come from two paths. One is a row that already names the notification type, such as a partner request. The other is the state comparison noticing that the status became "cancelled". If the partner's row and an unrelated row land in one processing batch, both paths could create a `CANCELED`. So I added a condition: if the batch holds a partner-requested notification, the state comparison does not create `CANCELED`.

### 4.2 Applied and reproduced: "the decision uses the earliest row in the batch"

The implementation review claimed this: if the decision time is the earliest row in the processing batch, an unrelated row from before the deadline turns an expiry into an ordinary cancellation.

Before fixing anything, I wrote three tests for that situation. Then I confirmed that they failed for the reason the review gave.

```
Expecting actual: []  to contain exactly: [TL_EXPIRED]
Expecting actual: [TL_EXPIRED, CANCELED]  to contain exactly: [TL_EXPIRED]
```

The first line means no notification went out where an expiry was expected. The second line means an expiry and an ordinary cancellation went out together. That second case is the other defect I applied from the implementation review. The failure has to match the finding before the test can be said to measure the defect. Then I fixed the code and reran the full suite and the local end-to-end checks.

### 4.3 Accepted as risk: "the batch does not check the latest deadline right before cancelling"

The rollout review claimed this: if a payment deadline is extended and that news arrives late, the batch job, still working from the old deadline, cancels a booking that could still be paid.

The code confirmed it. Neither the batch job nor the cancel function compares the deadline again right before cancelling. The first post in this series designed "a conditional update on business data" as the last line of defense, but this cancel path does not have that check yet.

Preventing it means asking the airline about the booking before every cancellation. That adds external calls, which cost time and money. So we accepted the risk for now. I wrote the reason in the rollout notes, and we decided not to test deadline-extension scenarios in the test environment. That is not an operational safeguard. In production, the risk remains.

## 5. Scenario comparison

| Scenario | Finding | Decision | Basis | Result |
| --- | --- | --- | --- | --- |
| baseline | No review | Not applicable | Not measured | Unknown when the defects would have been found without review |
| S1 | Partner cancellation recorded in two writes | Rejected, partly applied | One history row carries the notification type | One extra decision condition |
| S2 | Decision time is the earliest row | Applied | Counterexample reproduced as failing tests | Switched to the cancellation history row's time |
| S3 | No check of the latest deadline before cancelling | Accepted as risk | Confirmed in code, cost judgment | Risk and scenarios to avoid recorded in rollout notes |
| S4 | Did the target change during the review? | Checked | Start and end commit and diff hash compared | Same. The review looked at the same target |

This table compares cases. It does not measure the effect of reviewing.

## 6. When to add an independent review

### 6.1 Decision Matrix

| Kind of change | Independent review | Why |
| --- | --- | --- |
| Contracts and event ordering between services | Yes | Ordering problems do not show up in one file |
| Irreversible external actions (cancel, pay, refund) | Yes | Mistakes are expensive |
| Retries, timeouts, calls with unknown outcomes | Yes | The number of possible paths grows quickly |
| Names, comments, documentation | No | Little to gain for the cost |
| A small change in one file | Depends | Yes when the impact of being wrong is high |

### 6.2 Self-check list

- [ ] I reopened the code myself for every finding
- [ ] I reproduced every applied defect as a failing test first, and it failed for the reason the finding gave
- [ ] I recorded code evidence for every rejection
- [ ] I turned every accepted risk into a scenario to avoid or an operating condition
- [ ] The target commit did not change during the review
- [ ] "Both AI tools agreed" does not appear in the evidence column

## 7. Limits of this post

- This is one change. I did not count defects the reviews missed, or compare against working without review.
- I did not measure cost. I did not record the time or tokens per review, or the time spent judging.
- This is not a team process yet. It is how I worked on this change. It becomes a standard only after later pull requests record per-finding decisions and post-merge defects.
- The accepted risk in S3 is not solved. It is only recorded.
- The one finding avoided through the deployment steps is written into those steps. I have not yet confirmed that every environment followed them.

## 8. FAQ

### Q. Wouldn't the review finish faster if I gave the reviewer my conclusion?

It might. But I expected the review to lean toward confirming it. So I gave the goal, the invariants, and the diff, and held back my conclusion. I did not compare against a review that had my conclusion, so this is an intention, not a measured effect.

### Q. Do many rejections mean the review was useless?

The implementation review had 5 findings: 2 applied and 3 rejected. The 3 rejections treated existing, intended behavior as defects. Both applied findings were real defects. Keeping the reasons for rejections means the same claim can be answered quickly in the next review.

### Q. Do you really need the failing test first?

A fixed version passing a test does not show that the test measures the defect. Watching it fail in the way the finding predicted, before the fix, is what makes the test evidence.

### Q. What about design findings that cannot be reproduced yet?

At design time there was no new code to test. So I followed the existing write paths to check whether each finding's premise held. If it held, I changed the design and wrote the test during implementation. If it did not, I recorded the evidence and rejected the finding.

## 9. Wrapping up

The three reviews raised 15 findings. After checking the code, I applied 7 to the design or the code, rejected 4, and deferred 1. I accepted 2 as risks and wrote 1 into the deployment steps to avoid it. The 7 applied findings include the timing defect and the duplicate-notification defect. From the next pull request on, I plan to keep per-finding decisions and post-merge defects in one table, to see how these ratios vary between changes.

## References

### Reference practices for testing and review

- [Test-Driven Development, Martin Fowler](https://martinfowler.com/bliki/TestDrivenDevelopment.html)
- [Code Review Developer Guide, Google](https://google.github.io/eng-practices/review/)

### Same series

- [Telling a partner a booking expired, not cancelled](/en/posts/outbox-event-meaning-single-decider/)
