---
author: Myeonsoo Kim
pubDatetime: 2026-09-18T00:40:00.000Z
title: "If AI does the design too, what should a backend developer build up?"
featured: false
draft: false
translationKey: backend-career-in-the-ai-agent-era
tags:
  - Backend
  - AI
  - Career
  - Engineering
description: |
  If AI takes on not just implementation but design and verification too, where will a developer's edge come from? This draft looks at technical depth, business problems, compensation and role choice together, and lays out a learning direction I plan to test.
---

> **Draft · September 18, 2026**
>
> This post starts from a question about careers in the age of AI agents. I have kept what the cited research observed separate from my personal outlook. The order and refund cases below are hypothetical, for illustration, and the six-month plan is a proposal still to be tested. Please don't read it as something I have already carried out or measured.

## Table of contents

## I thought design would be what remains after implementation

When I think about a backend developer's edge, implementation ability comes to mind first: understanding requirements, modeling data, building APIs, resolving incidents. Wanting to become someone who can implement more complex problems accurately is a natural goal.

But as more implementation is handed to AI agents, I wonder whether the direction of study should change too. Should I focus more on design and trade-offs? Should I go deeper into the backend? Should I become a full-stack developer who also handles the frontend? Is it better to aim for the role of architect?

One question keeps coming back.

> If AI gets good at system design and software design too, what becomes the edge after that?

It was hard to answer this with "people are creative and take final responsibility, so it's fine". Defining problems and evaluating designs can also become targets of automation. Even if someone accountable is needed, a small number of people may end up responsible for far more systems than today.

My current thinking is: **keep technical depth in the backend, while widening the range in which I can find important problems, solve them with AI, and confirm the actual results**. That does not mean this role will never be replaced. It is closer to a direction that prepares me to make the next choice across several possible futures.

## What is known now, and the future that isn't

Before talking about the future, three things need to be separated. What work AI can do, how much it is actually used in real organizations, and how employment and compensation change as a result are different questions.

Research Anthropic published on March 5, 2026 analyzed exposure by occupation, considering both theoretical AI capability and actual usage. The researchers found no evidence of a systematic increase in unemployment since late 2022 in occupations highly exposed to AI, but reported evidence suggesting that hiring of younger workers may have slowed. These results are based on the US labor market and Claude usage data. They do not directly explain the Korean backend hiring market or any particular company's workforce plans. [Anthropic source](https://www.anthropic.com/research/labor-market-impacts)

DORA's 2025 report describes AI as a tool that amplifies an organization's strengths and weaknesses. The view is that getting value from AI investment requires looking not only at tool adoption but also at the foundations of how the organization works. This observation, too, guarantees nothing about any individual developer's salary or future employment. [DORA source](https://dora.dev/research/2025/dora-report/)

The judgment I take from these sources is limited. **The automatability of tasks should not be read directly as the rate at which jobs disappear, and the fact that there is no clear rise in unemployment now should not be read as a guarantee of safety in the future.**

The priorities among skills and the career directions I discuss below are not conclusions of the research. They are personal hypotheses formed amid this uncertainty.

## Architecture design can be automated too

The division of labor "AI writes the code and people design" may be useful now. But it is hard to expect it to stay fixed in the long run.

Given enough about requirements, traffic, team size, budget and consistency constraints, much of design is comparable. You can list candidate structures, estimate costs, build failure scenarios and summarize the pros and cons of several alternatives. I think it is reasonable to study on the assumption that AI may take a deeper part in this kind of work.

Take choosing a message queue, for example. Remembering each product's features and building a comparison table may no longer set you apart. Real decisions need other questions too.

- What loss does processing delay cause for customers?
- Which failure costs more: duplicate processing or loss?
- How much operational complexity can the current team handle?
- How will existing data and service contracts be kept during the migration?
- Is investing in this problem now worth more than solving a different one?

I am not claiming AI can't ask these questions. I mean that even if AI proposes good questions and alternatives, checking the answers requires a connection to the real company's data, work and customers. In the future, that connection itself may be automated too.

So, on top of being able to write good architecture documents, I want to build up **experience in checking real-world constraints, carrying out a choice, and revising it based on the results**.

## How far to take the same order problem

For illustration, consider a hypothetical request: "Please make order processing real-time."

If you take this request straight as an implementation problem, you start by thinking about event processing and message delivery structure. But the solution changes depending on whether customers are inconvenienced by delay in order processing itself, by errors in stock display, or by status showing up late on screen.

| Question to check                                         | Choices that change with the answer                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------- |
| At exactly which step does the customer wait?             | Improve backend processing, improve status display, change the procedure  |
| Do all orders need the same speed?                        | Change the whole structure, or a limited fix for certain products/customers |
| Can retries create duplicate orders?                      | Idempotency, duplicate detection, how to check state after a failure      |
| Can the logistics and CS teams handle the changed flow?   | Gradual rollout, operations screens, manual intervention procedures       |
| Is the gain larger than the development and ops cost?     | Go now, run a small experiment, or hold off                               |

The goal in this situation is not just to build the most sophisticated real-time architecture. It is to solve the customer's actual problem while keeping the added cost and failures at a manageable level.

This example makes me ask myself: how much further can I go beyond implementing the request I was given? Can I confirm what is needed, verify it with a small change, and follow it through to operational results?

## Five abilities I want to build up

### 1. Turning a business problem into a question that can be checked

"Let's improve the customer experience" alone makes it hard to choose a good design. You need to know which customers fail in which situations, and which metric has to change before you call it an improvement.

This ability combines domain knowledge, data analysis, basic experiment design and an understanding of revenue and cost structure. I think what matters is not knowing a lot of business vocabulary but being able to explain who actually gets what effect from a technical change.

Practice can start with one feature I currently own: writing down what loss is happening now, what happens if nothing is done, and whether it can be checked with a smaller change. After the feature ships, I look again at whether the expected effect happened.

Even when a measurement improves, I can't conclude it was all the effect of my change. I also have to check whether the traffic mix, seasonality or other deployments changed at the same time. I want the habit to include explaining the comparison conditions, not just the before and after numbers.

### 2. Technical depth that lets me doubt and check results

Handing implementation to AI does not lead to the conclusion that I can study databases, networks, concurrency, transactions, security and operations less. That knowledge is what I use to read results and judge the possibility of failure.

Consider a hypothetical change that adds retries to an external order request. If the external system created the order but the response was lost, the caller may conclude it failed. What happens if the same request is sent again? The external system's idempotency contract and the way to check its state matter more than the shape of the retry code.

Even if AI writes both the implementation and the tests, the two may still share the same wrong assumption. It is also hard to consider independent verification done just because another agent agrees. The result has to be checked against requirements set separately from the implementation, against real failure cases, and against the external system's contract.

In the long run, verification will be automated more too. Rather than relying only on people reading every line of code, I want to move toward deciding which failures need to be checked and building a structure that can check them repeatedly.

### 3. Designing the whole process by which AI does real work

I do need to learn how to write prompts and how to use particular agent tools. But I don't want to count on any one of those skills as a long-term edge.

Take a hypothetical refund automation system. Besides producing natural-sounding answers, there is more to do. It has to identify the customer and order accurately, check access rights, apply the refund rules, prevent duplicate execution and record the result. It also has to decide where to stop and how to recover when a judgment is uncertain or an external call fails.

The topics to study then connect like this.

- Composing data and context that provide exactly the information needed.
- Evaluation data and criteria that check the results in normal and failure cases.
- Permission and approval boundaries that limit which actions can be executed.
- Recovery after timeouts, retries, duplicate execution and partial failure.
- Measuring model cost, external call cost, processing time and actual work quality.

Parts that don't need AI judgment can be handled with ordinary code and explicit rules. Rather than making wider use of AI a goal in itself, I want to find out where using it actually pays off.

### 4. Connecting problem definition all the way to operational results

I don't want "widening responsibility" to mean doing everything alone or being paged for every incident. It means securing the permissions and working relationships I need while widening the range over which I check what my changes lead to.

Along the way, being able to handle frontend, deployment and data analysis gives me more options, because I can build a small screen for operators, query the data myself, or roll a feature out in a limited way to check its effect.

There is no need to become an expert at the same depth in every field. The direction is to keep the backend as my core expertise and add the surrounding skills I need so that problem-solving doesn't stop halfway.

### 5. Bringing different interests together into a decision that can be carried out

Design has organizational constraints as well as technical ones. Sales may care most about launch timing, operations about stability, finance about cost. Each of these is a requirement with a reason.

What is needed here is not only the ability to persuade each team to approve my design. It is the ability to understand the loss each side worries about, explain the cost of the options, and build a scope and transition plan everyone can agree to.

This role is not only for managers. An individual contributor with technical depth can also help several teams decide and connect the execution. I don't think everyone has to become a PM or a manager to broaden their career.

## Backend, full stack or architect: which way to go

For now, I think it is better to look at which problems I can create value on, rather than picking a title first.

| Direction                      | The edge I want to build                                                                       | The state I want to avoid                                              |
| ------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Backend                        | Deep understanding and improvement experience in areas where failure is costly: transactions, data, reliability | Just repeating framework usage and formulaic API implementation        |
| Full stack                     | Checking customer problems and connecting screen to operations through small experiments      | Many kinds of technology, but unclear depth and results               |
| Architect / Staff engineer     | Carrying out choices that span several systems and teams, and verifying the transition results | Staying at writing documents and diagrams, drifting away from operations |
| AI / platform engineer         | Connecting AI use to the organization's work quality, productivity and cost improvements      | Treating the fact of adopting a tool as an achievement in itself       |

This table is not a ranking of future salaries by role. It means that in any direction, value can depend on the results you actually produce.

For now, I want to first consider keeping backend depth, adding as much full-stack ability as I need, and checking the results of designs in operation. Building the grounds to take on bigger problems feels like a more concrete goal than getting the title of architect.

## High pay is not decided by hard technology alone

The question of becoming the engineer companies want also carries a concern about compensation. Expecting good evaluations and high pay in proportion to what I've studied is natural.

But assuming that handling hard technology well is what sets pay can point me the wrong way. I think you have to look together at how much value the company places on solving that problem, how scarce the people who can do it are, whether the company can afford to pay, and whether I can explain and negotiate for that result.

For example, deep knowledge of consistency or system cost has more room to be valued in an environment where it connects to significant profit and loss. When choosing a new technology, I want to ask not only "is this hard technology?" but also "who pays to have this problem solved?"

**Higher productivity from AI and higher individual pay are separate matters.** The gains from higher productivity may go to company profits or lower prices for customers, or be used to reduce the number of people needed.

So I plan to prepare two things together. One is the ability to produce results. The other is expertise that lets me explain and reproduce those results in other environments too. It is worth looking separately at context that only works inside one company and abilities that are recognized outside it.

## The plan I'll test over the next six months

The plan below is a proposal with no results yet. Rather than studying every technology at once, it connects learning and experiments around one real problem.

| Period      | What to do                                                                                          | Evidence to leave                                                        |
| ----------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Months 1–2  | Pick one recurring, costly problem and compare users' and operators' accounts against the data       | Problem definition, baseline, scope of impact, conditions still unknown  |
| Months 3–4  | Apply a small improvement using AI, preparing evaluation and recovery methods alongside it          | Alternatives compared, reasons for the choice, failure cases, verification results |
| Months 5–6  | Check effects and side effects, and revise the original hypothesis                                  | Before/after comparison conditions, actual change, added cost, remaining limits |

I want to set the evaluation metrics by the problem rather than by the amount of work. Before lines of code generated or the number of agents used, I first decide which of failure rate, recovery time, manual work time or processing cost I am trying to improve. If speed improved but errors increased, that has to be recorded too.

Study can deepen by following that problem. If duplicate execution is the problem, I study transactions and idempotency; if job backlog is the problem, queues and load control; if AI judgment errors are the problem, evaluation and data quality.

I also need to practice not losing understanding while handing work to AI. I plan to explain important principles myself, build small reproductions, and predict the result before changing a condition. The aim is to keep apart the fact that I accepted code AI wrote and the fact that I understand how it works.

## Why I want to leave this thinking on the blog and GitHub

I don't think one outlook post can prove ability. But if I record the hypotheses I have now, I can compare them with real experience later.

On the blog, I want to leave the problem, the judgment, the reasons for the choice and the places where my expectations were wrong. On GitHub, I'd like to link reproduction code, experiments and design documents that I can make public. Rather than copying the same text to several places, I want a structure where the writing and the evidence connect.

In follow-up posts, I want to test the idea "verification ability matters" one step further: what work I handed to AI, by what criteria I checked the result, and what failures I actually found. I should also write down the failures I didn't find and the effects I couldn't measure.

## Won't these abilities be automated too, further in the future?

They might. In a future where AI does problem discovery, design, verification and even organizational coordination more cheaply and reliably, there is no basis for promising that demand for highly paid human developers will hold.

"People take final responsibility" is not enough of an explanation either, because the number of accountable people needed may shrink. Domain knowledge or communication skills can't be called a permanent safe zone either.

Change in the opposite direction is also possible. As the cost of building software falls, products and services that didn't pay off before may appear. It isn't known yet which will be larger: the drop in demand for people doing existing work, or the rise in demand to solve new problems.

| Change that may come                                                   | What is worth preparing now                                                           |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Implementation automation speeds up and human verification stays important | Technical depth, organizing requirements, evaluation and operations skills         |
| Design and verification are automated too, and a few people cover a larger scope | Domain understanding, problem selection, system integration, confirming real results |
| Business judgment and coordination are broadly automated too           | Learning ability that doesn't depend on a particular title, customer understanding, options for exploring new roles |

Preparing for what's in this table does not guarantee a high salary in any future. It means building a foundation from which I can make the next choice, whatever the pace of automation.

This is also the most uncertain part of this post. The observation that some work can be automated is not enough to calculate when, at which company, and for how many people roles will change. Research from an AI provider does not represent the whole market either, and this post is not the result of directly analyzing hiring and compensation data for developers in Korea.

## In the next post, I want to compare these thoughts with results

I couldn't conclude that I should leave the backend right now, or that everyone should become full-stack or an architect. For now, I'll keep backend depth while learning about customers and the business, and try to widen the range of problems I can solve with AI.

I want to confirm whether that choice was right not by the number of technologies I studied, but by the problems I become able to take on and the actual results. Rather than guessing the names of future jobs, I'll first try to verify the hypotheses I set here against my next experiences.

## References

### Observations on AI and the labor market

- [Anthropic, Labor market impacts of AI: A new measure and early evidence](https://www.anthropic.com/research/labor-market-impacts): published March 5, 2026. An exposure analysis that separates theoretical capability from actual usage, with early observations on unemployment and hiring of younger workers in the US labor market. It does not directly predict hiring in Korea or individual compensation.

### AI and software development organizations

- [DORA, State of AI-assisted Software Development 2025](https://dora.dev/research/2025/dora-report/): I drew on its view of looking at AI's effects together with an organization's strengths and weaknesses. It is not research that verified the five abilities or the six-month plan proposed in this post.

I checked both sources in the original on September 18, 2026. If later observations change or real experiment results accumulate, I plan to update the judgments in this post.
