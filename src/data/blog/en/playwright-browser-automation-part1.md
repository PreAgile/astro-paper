---
author: Myeonsoo Kim
pubDatetime: 2026-01-08T15:00:00Z
title: "The Delivery Platform Scraping Journey Part 1: From API Calls to Browser Automation"
featured: true
draft: false
translationKey: playwright-browser-automation-part1
tags:
  - Scraping
  - Playwright
  - Browser Automation
  - CDP
  - Node.js
  - Session Pool
description: "How I moved past the limits of plain API calls to Playwright browser automation. From how CDP (Chrome DevTools Protocol) communication works to designing a session pool, this post records what I learned while designing the first architecture of a large-scale scraping system."
---

## Table of contents

## Introduction: "Aren't API calls enough?"

When I first had to collect review data from delivery platform C, I naturally chose plain API calls.

```typescript
// First approach: a plain HTTP request
const response = await axios.get('https://c-eats.example.com/api/reviews', {
  headers: { Cookie: sessionCookie },
});
```

It worked fine for a few weeks. Then one morning, alerts started flooding into Slack.

```log
[ERROR] 403 Forbidden - Access Denied
[ERROR] 403 Forbidden - Access Denied
[ERROR] 403 Forbidden - Access Denied
...
```

The success rate dropped from 95% to **30%**.

"What changed?"

When I opened the network tab, a script that had never been there before was loading:

```html
<script src="https://cdn.antibot-provider.com/loader.min.js"></script>
```

A **global anti-bot solution** had been put in place.

This post records what I learned after recognizing the limits of API calls and moving to Playwright browser automation. It covers the process of designing the first architecture of a large-scale scraping system, from Playwright's internal architecture to session pool design.

---

## 1. Context: why this problem had to be solved

### 1.1 Business requirements

Our service provides a **review management solution** for small business owners. When a review is posted on a delivery platform, we send a notification, AI suggests a reply, and we analyze the statistics.

Key numbers:
- Reviews processed per day: **tens of thousands**
- Supported platforms: B, C, Y, and others
- Freshness requirement: notification **within 5 minutes** of a review being posted

### 1.2 Technical constraints

Delivery platforms don't provide a public API. We have to log in with the owner's account and pull the data.

```
Owner account → Platform login → Open review page → Parse data
```

At first I implemented this flow with HTTP requests:

```typescript
// 1. Login request
const loginResponse = await axios.post('/api/login', credentials);
const cookies = loginResponse.headers['set-cookie'];

// 2. Call the API with the session cookie
const reviews = await axios.get('/api/reviews', {
  headers: { Cookie: cookies.join('; ') },
});
```

The problem was that this approach only worked on **static pages**.

---

## 2. The limits of the API call approach

### 2.1 The complexity of managing session cookies by hand

Each platform managed sessions differently:

```typescript
// Platform A: a simple session cookie
Set-Cookie: JSESSIONID=abc123; HttpOnly

// Platform B: a complex token scheme
Set-Cookie: access_token=xxx; Max-Age=3600
Set-Cookie: refresh_token=yyy; Max-Age=86400
Set-Cookie: _csrf=zzz; SameSite=Strict
```

I had to implement the token refresh logic myself, and every time a platform changed its authentication method, I had to change the code.

### 2.2 The limits with dynamically rendered pages

Modern web applications use the **SPA** (Single Page Application) approach:

```html
<!-- Server response -->
<div id="root"></div>
<script src="app.bundle.js"></script>

<!-- After JavaScript runs -->
<div id="root">
  <div class="review-list">
    <div class="review-item">...</div>
    <div class="review-item">...</div>
  </div>
</div>
```

A plain HTTP request only got back the empty `<div id="root"></div>`. It could not get the HTML with the actual data rendered.

### 2.3 Anti-bot solutions arrive

The most decisive limit was the **security solution**. When C adopted global anti-bot vendor A, plain HTTP requests were blocked immediately.

```mermaid
sequenceDiagram
    participant Client as HTTP Client
    participant WAF as Vendor A WAF
    participant Server as Platform C server

    Client->>WAF: GET /api/reviews
    Note over WAF: User-Agent check
    Note over WAF: TLS Fingerprint check
    Note over WAF: Cookie validation failed
    WAF-->>Client: 403 Forbidden

    Note over Client: [Blocked]<br/>no _abck cookie<br/>no bm_sv cookie
```

Vendor A's security solution validates **special cookies** that are generated after JavaScript runs in the browser:

| Cookie | Purpose | Created when |
|------|------|----------|
| `_abck` | Anti-Bot Cookie | After JavaScript runs |
| `bm_sv` | Session Validation | After sensor data is sent |
| `ak_bmsc` | Bot Management Session | On first visit |

These cookies are created **only when JavaScript actually runs in a real browser**. An HTTP client can never get them.

---

## 3. Why we adopted Playwright

### 3.1 What browser automation is

**Browser automation** means controlling, in code, the browser actions a person would do by hand: clicking, typing, navigating, scrolling, and so on.

#### Why we needed browser automation

As mentioned above, some problems could not be solved with API calls alone:

1. **Getting past the anti-bot solution**: obtaining the special cookies (`_abck`, `bm_sv`) generated after JavaScript runs
2. **Handling dynamic rendering**: collecting data that only appears after JavaScript runs in an SPA
3. **Automating session management**: letting the browser handle complex token schemes (access_token, refresh_token, CSRF) automatically
4. **Using the browser context**: calling APIs from a real client environment through `page.evaluate()`

Number 4 was the key. C's internal APIs were designed to work properly only in a browser environment, and we could only get the data by **running JavaScript on a page that was actually logged in**, through `page.evaluate()`.

#### History and types of browser automation tools

Browser automation tools fall roughly into **three generations**:

| Generation | Representative tools | Appeared | Core technology |
|------|----------|----------|----------|
| **1st gen** | Selenium, WebDriver | 2004~ | HTTP-based WebDriver protocol |
| **2nd gen** | Puppeteer, Playwright | 2017~ | Direct CDP (Chrome DevTools Protocol) communication |
| **3rd gen** | Playwright + Stealth | 2020~ | CDP + anti-detection techniques |

**1st generation**: Selenium - the oldest and most general-purpose, but with HTTP protocol overhead

**2nd generation**: Puppeteer/Playwright - use CDP, built by the Chrome team, directly, for a large performance gain

**3rd generation**: Playwright + Stealth, **Camoufox**, and others - add browser fingerprint spoofing to get past anti-bot systems

### 3.2 Comparing browser automation tools

I reviewed tools that control a browser programmatically. Rather than a simple feature comparison, I needed to understand the **architecture-level differences**.

#### Why Selenium is slow: the architectural difference

Selenium uses the **WebDriver protocol**:

```
┌─────────┐      ┌──────┐      ┌─────────────────┐      ┌─────────┐
│ Node.js │ ───▶ │ HTTP │ ───▶ │ WebDriver Server│ ───▶ │ Browser │
└─────────┘      └──────┘      └─────────────────┘      └─────────┘
```

Playwright uses **CDP** (Chrome DevTools Protocol) directly:

```
┌─────────┐      ┌───────────┐      ┌─────────┐
│ Node.js │ ───▶ │ WebSocket │ ───▶ │ Browser │
└─────────┘      └───────────┘      └─────────┘
```

Whether there is a middle layer makes the performance difference:

| Tool | Communication | Latency per command | Running 1000 commands |
|------|----------|----------------|-----------------|
| Selenium | HTTP (WebDriver) | ~50ms | ~50s |
| Playwright | WebSocket (CDP) | ~5ms | ~5s |

**A 10x difference**. That is what "Selenium is slow" actually means.

#### Puppeteer vs Playwright: the real differences we hit

According to the official docs, Puppeteer can also isolate contexts with `browser.createIncognitoBrowserContext()`. So why did we choose Playwright?

**1. A different auto-wait strategy**

```typescript
// Puppeteer: you have to combine waits yourself
await page.goto(url);
await page.waitForSelector('.review-item');
await page.waitForNetworkIdle({ idleTime: 500 });

// Playwright: auto-wait is built into actions
await page.goto(url); // waits for load automatically
await page.click('.review-item'); // waits for visible automatically
```

Delivery platforms have **irregular** loading states. In Puppeteer we had to combine `waitForNetworkIdle` and `waitForSelector`, and that caused **race conditions**. About 10% of requests failed with an "element not found" error.

After switching to Playwright, this failure rate dropped to **under 2%**.

**2. Built-in retry logic**

```typescript
// Playwright assertions retry automatically
await expect(page.locator('.review-count')).toHaveText('15');
// Internally retries for 5 seconds, polling until it succeeds
```

Thanks to this, we **cut flaky tests by 90%**.

**3. The real value of multi-browser support**

At first I thought, "Isn't Chromium all we need?" But later, when we had to move to **Camoufox** (Firefox-based) to get past the anti-bot system, Playwright kept the code changes to a minimum. (Part 4 covers this in detail.)

#### Summary of the choice

| Tool | Pros | Cons | In our situation |
|------|------|------|-------------|
| **Selenium** | Plenty of resources | HTTP overhead | ❌ Speed matters |
| **Puppeteer** | Official Google tool | Manual waits needed | △ Possible but unstable |
| **Playwright** | Auto-wait, multi-browser | Relatively new | ✅ Stability + extensibility |

### 3.2 The first implementation

```typescript
import { chromium } from 'playwright';

async function scrapeReviews(credentials: Credentials) {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  // Log in
  await page.goto('https://c-eats.example.com/login');
  await page.fill('#email', credentials.email);
  await page.fill('#password', credentials.password);
  await page.click('button[type="submit"]');

  // Go to the review page
  await page.goto('https://c-eats.example.com/reviews');
  await page.waitForSelector('.review-item');

  // Extract the data
  const reviews = await page.$$eval('.review-item', items =>
    items.map(item => ({
      content: item.querySelector('.content')?.textContent,
      rating: item.querySelector('.rating')?.textContent,
    }))
  );

  await browser.close();
  return reviews;
}
```

**The success rate recovered from 30% to 85%**.

But there was a problem:

```log
[PERF] scrapeReviews total time: 45s
[PERF] Browser launch: 3s
[PERF] Login: 8s
[PERF] Page load: 12s
[PERF] Data extraction: 2s
[PERF] Browser close: 1s
```

**45 seconds**. Far too slow to handle tens of thousands of requests.

---

## 4. Deep dive into Playwright's internal architecture

To improve performance, I had to understand how Playwright works.

### 4.1 Understanding Playwright's Chromium

What is the `chromium` you see so often in code?

```typescript
import { chromium } from 'playwright';
const browser = await chromium.launch();
```

#### Chromium ≠ Chrome

Many developers mix these up:

| | Chromium | Chrome |
|------|----------|--------|
| **Nature** | Open-source project | Google product |
| **Code** | Public (BSD license) | Chromium + proprietary code |
| **Features** | Core browser engine | + auto-update, DRM, codecs, etc. |
| **Use** | Development/testing/automation | General users |

Why Playwright uses Chromium:
1. **Open source**: can be modified and patched
2. **Consistency**: pinned versions make tests reproducible
3. **Lightweight**: leaves out Chrome features that aren't needed

#### Browsers bundled with Playwright

```bash
# Browsers downloaded automatically when Playwright is installed
npx playwright install

# Download location (macOS)
~/Library/Caches/ms-playwright/
├── chromium-1140/     # Playwright-only Chromium
├── firefox-1438/      # Playwright-only Firefox
└── webkit-2006/       # Playwright-only WebKit
```

**Key point**: Playwright does not use the Chrome installed on the system. It bundles **its own patched browsers**.

```typescript
// Use the system Chrome (not recommended)
const browser = await chromium.launch({
  channel: 'chrome',  // system Chrome
});

// Use Playwright's bundled Chromium (recommended)
const browser = await chromium.launch();  // default
```

Why the bundled browser is recommended:
- **CDP compatibility**: if the Playwright version and the browser version don't match, API behavior can differ
- **Reproducibility**: guarantees the same results in CI/CD
- **Patches**: the Playwright team applies patches needed for automation

#### Why we chose Chromium

Of the three browsers, we chose Chromium as the main one:

| Browser | Pros | Cons | Our situation |
|----------|------|------|----------|
| **Chromium** | Fastest, native CDP | Easy to detect | Good for early development |
| **Firefox** | Better at avoiding detection | Relatively slow | Fallback when blocked |
| **WebKit** | Safari testing | Limited features | Not used |

Later, as anti-bot detection got stricter, we moved to **Camoufox** (Firefox-based), but the early architecture validation was done with Chromium.

### 4.2 Understanding the hierarchy

Playwright's object hierarchy looks like this:

```
┌─────────────────────────────────────────────────────────┐
│                    Browser (process)                     │
│                      ~300MB, ~3s                         │
└───────────────────────────┬─────────────────────────────┘
                            │
            ┌───────────────┴───────────────┐
            ▼                               ▼
┌───────────────────────┐       ┌───────────────────────┐
│   BrowserContext 1    │       │   BrowserContext 2    │
│ (like incognito mode) │       │   ~10MB, ~100ms       │
│   ~10MB, ~100ms       │       └───────────┬───────────┘
└───────────┬───────────┘                   │
            │                               ▼
    ┌───────┴───────┐               ┌───────────────┐
    ▼               ▼               │    Page 3     │
┌─────────┐   ┌─────────┐           │    (tab)      │
│ Page 1  │   │ Page 2  │           └───────────────┘
│  (tab)  │   │  (tab)  │
└────┬────┘   └─────────┘
     │
     ▼
┌─────────┐
│  Frame  │
│(iframe) │
└─────────┘
```

**Key concepts:**

| Layer | Resource cost | Creation time | Isolation level |
|------|------------|----------|----------|
| **Browser** | Very high (~300MB) | ~3s | Process |
| **BrowserContext** | Low (~10MB) | ~100ms | Cookies, storage |
| **Page** | Medium (~50MB) | ~200ms | DOM |

**Insight**: the Browser is heavy, and the Context is light.

### 4.2 How CDP (Chrome DevTools Protocol) communication works

Playwright talks to the browser over a **WebSocket**. That protocol is CDP (Chrome DevTools Protocol).

```mermaid
sequenceDiagram
    participant Node as Node.js<br/>(Playwright Client)
    participant WS as WebSocket
    participant Browser as Browser Process<br/>(Chromium)
    participant Renderer as Renderer Process

    Node->>WS: page.goto(url)
    WS->>Browser: JSON-RPC Message
    Browser->>Renderer: Navigate Command
    Renderer->>Renderer: Load Page
    Renderer-->>Browser: Load Complete
    Browser-->>WS: Response
    WS-->>Node: Promise Resolved
```

**The actual communication flow:**

```typescript
// Conceptual flow (differs from the real code)
await page.goto('https://example.com');

// Internally:
// 1. The Playwright Client builds a JSON-RPC message
// 2. Sends it to the Browser Process over WebSocket
// 3. The Browser passes the command to the Renderer Process
// 4. Returns a response once the page has loaded
```

### 4.3 IPC (Inter-Process Communication) flow

The browser has a **multi-process architecture**:

```mermaid
graph TB
    subgraph "Node.js Process"
        PC["Playwright Client"]
    end

    subgraph "Browser Processes"
        BP["Browser Process<br/>(Main)"]
        GP["GPU Process"]
        NP["Network Process"]
        RP1["Renderer Process 1"]
        RP2["Renderer Process 2"]
    end

    PC <-->|WebSocket<br/>CDP| BP
    BP <--> GP
    BP <--> NP
    BP <--> RP1
    BP <--> RP2

    style PC fill:#4dabf7,stroke:#1971c2,color:#fff
    style BP fill:#51cf66,stroke:#2b8a3e,color:#fff
    style RP1 fill:#ffd43b,stroke:#e67700
    style RP2 fill:#ffd43b,stroke:#e67700
```

**What each process does:**

- **Browser Process**: overall coordination, tab management
- **Renderer Process**: HTML parsing, JavaScript execution (one per tab)
- **GPU Process**: graphics rendering
- **Network Process**: handling network requests

**An important finding:**

> Launching a new Browser creates all of these processes (~3s).
> A BrowserContext, however, reuses the existing processes (~100ms).

This was the key insight behind the **session pool** design.

---

## 5. Strategies for designing an efficient session pool

### 5.1 Why separate Browser and BrowserContext

The problem with the first implementation:

```typescript
// Launches a new browser on every request ❌
async function scrapeReviews() {
  const browser = await chromium.launch(); // 3s
  // ... work ...
  await browser.close();
}
```

The improved implementation:

```typescript
// Reuse the Browser, create only a new Context ✅
class BrowserPool {
  private browser: Browser;

  async init() {
    this.browser = await chromium.launch(); // only once
  }

  async getSession() {
    const context = await this.browser.newContext(); // 100ms
    const page = await context.newPage();
    return { context, page };
  }
}
```

**Performance comparison:**

```mermaid
graph LR
    subgraph "Before: launch a browser every time"
        A1["Browser Launch<br/><b>3,000ms</b>"]
        A2["Create Context<br/>100ms"]
        A3["Do the work"]
        A4["Browser Close<br/>500ms"]
    end

    subgraph "After: reuse the browser"
        B1["Create Context<br/><b>100ms</b>"]
        B2["Do the work"]
        B3["Context Close<br/>50ms"]
    end

    A1 --> A2 --> A3 --> A4
    B1 --> B2 --> B3

    style A1 fill:#ff6b6b,stroke:#c92a2a,color:#fff
    style B1 fill:#51cf66,stroke:#2b8a3e,color:#fff
```

| Approach | Session creation time | For 1000 jobs |
|------|---------------|---------------|
| Launch a browser every time | ~3,500ms | ~58 min |
| Reuse the browser | ~150ms | ~2.5 min |

That was a **23x performance improvement**.

### 5.2 Session pool design pattern

I applied the **Object Pool pattern**:

```typescript
interface PooledSession {
  id: string;
  context: BrowserContext;
  page: Page;
  inUse: boolean;
  lastUsed: number;
}

class SessionPool {
  private browser: Browser;
  private sessions: Map<string, PooledSession> = new Map();
  private readonly MAX_SESSIONS = 10;

  async acquire(): Promise<PooledSession> {
    // 1. Find an available session
    for (const session of this.sessions.values()) {
      if (!session.inUse) {
        session.inUse = true;
        session.lastUsed = Date.now();
        return session;
      }
    }

    // 2. Create a new session (within the limit)
    if (this.sessions.size < this.MAX_SESSIONS) {
      return this.createSession();
    }

    // 3. Wait when over the limit
    return this.waitForAvailable();
  }

  async release(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.inUse = false;
    }
  }
}
```

**Session pool visualized:**

```mermaid
graph TB
    subgraph "Session Pool"
        direction LR
        S1["Session 1<br/>[in use]"]
        S2["Session 2<br/>[in use]"]
        S3["Session 3<br/>[idle]"]
        S4["Session 4<br/>[idle]"]
        S5["..."]
    end

    subgraph "Request queue"
        R1["Request A"]
        R2["Request B"]
        R3["Request C"]
    end

    R1 -.-> S1
    R2 -.-> S2
    R3 -.waiting.-> S3

    style S1 fill:#ff6b6b,stroke:#c92a2a,color:#fff
    style S2 fill:#ff6b6b,stroke:#c92a2a,color:#fff
    style S3 fill:#51cf66,stroke:#2b8a3e,color:#fff
    style S4 fill:#51cf66,stroke:#2b8a3e,color:#fff
```

#### How I settled on MAX_SESSIONS = 10

The code has the number `MAX_SESSIONS = 10`. Why 10? Why not 5? Or 100?

**I ran an experiment:**

Test environment:
- AWS t3.medium (2 vCPU, 4GB RAM)
- Chromium headless mode
- Continuous requests for 1 hour

| Concurrent sessions | Memory used | Average response time | Stability |
|----------|------------|---------------|--------|
| 5 | 1.5GB | 3.2s | 100% |
| 10 | 2.8GB | 4.1s | 99.5% |
| 15 | 4.2GB | 7.3s | 92% (OOM occurred) |
| 20 | OOM | - | 0% |

**10 was "the balance point between stability and throughput in a 4GB memory environment"**.

**What I gave up:**
- Raising it to 15 could increase throughput by 50%
- But it meant accepting an 8% OOM risk
- In production, an OOM means **losing the data of in-flight requests**

**If your environment is different:**
- 8GB memory → MAX_SESSIONS = 20~25 is possible
- 2GB memory → MAX_SESSIONS = 3~5 recommended
- Formula: `MAX_SESSIONS ≈ (available memory - 1GB) / 300MB`

### 5.3 Why I didn't introduce a distributed lock

At first, to prevent session conflicts, I considered a **Redis-based distributed lock**:

```typescript
// A typical distributed lock approach
await redisLock.acquire(`session:${platformId}`);
try {
  await page.evaluate(() => fetchReviews());
} finally {
  await redisLock.release(`session:${platformId}`);
}
```

But in our situation, a distributed lock **made the problem worse**.

#### Key understanding: how page.evaluate() behaves

To call C's API, we have to use `page.evaluate()`:

```typescript
// Run JavaScript inside the browser
const reviews = await page.evaluate(async () => {
  // This code runs in the real browser context
  const response = await fetch('/api/reviews', {
    headers: { 'X-CSRF-Token': window.__CSRF_TOKEN__ }
  });
  return response.json();
});
```

**The important point**: `page.evaluate()` only works on a **Page instance that is already logged in**. If you create a new Page, you have to log in again from scratch.

#### The multi-instance trap

"If there's a lot of traffic, can't we just add servers?"

```
Multi-instance structure (first attempt):

┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Instance 1 │     │  Instance 2 │     │  Instance 3 │
│   Page A    │     │   Page A'   │     │   Page A''  │
│  (Owner A)  │     │  (Owner A)  │     │  (Owner A)  │
└─────────────┘     └─────────────┘     └─────────────┘
      ↑                   ↑                   ↑
      └───────────────────┼───────────────────┘
                    Load Balancer
                          ↑
                   Request for A
```

**Problems:**
1. **Wasted resources**: a Page for the same owner A is opened on each of the 3 instances (3x memory)
2. **A distributed lock is needed**: if the three instances touch the same session at the same time, they conflict
3. **Inconsistent sessions**: the login state can differ from instance to instance

And if we add a distributed lock? → **More waiting from lock contention** + **only more complexity**

#### Our solution: sticky sessions + reusing a single Page

I flipped the idea around: "Don't spread it out. Handle requests for the same owner on **the same instance, the same Page**."

```
Sticky session structure:

┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│  Instance 1 │     │  Instance 2 │     │  Instance 3 │
│   Page A    │     │   Page B    │     │   Page C    │
│  (Owner A)  │     │  (Owner B)  │     │  (Owner C)  │
└─────────────┘     └─────────────┘     └─────────────┘
      ↑                   ↑                   ↑
      │                   │                   │
┌─────┴───────────────────┴───────────────────┴─────┐
│              ALB (Sticky Session)                  │
│        platformId → pinned to one instance         │
└───────────────────────────────────────────────────┘
```

**AWS ALB settings:**

```yaml
# Target Group settings
stickiness:
  enabled: true
  type: lb_cookie
  duration_seconds: 86400  # 24 hours
```

But the ALB's default sticky session is **cookie-based**. API requests have no browser cookies.

**Solution**: routing based on a custom header

```typescript
// Client request
const response = await fetch('/api/scrape', {
  headers: {
    'X-Platform-ID': 'shop-12345',  // owner identifier
  }
});

// Hash-based routing in the ALB listener rules
// X-Platform-ID hash → a specific target group
```

In practice, we **ran the EC2 instances ourselves** and applied consistent hashing on the `X-Platform-ID` header at the load balancer in front.

#### Queueing requests with a Redis List

What happens when several requests with the same `platformId` arrive at the same time?

```
Scenario:
- 3 review lookup requests for owner A arrive at the same time
- A Page can run only one page.evaluate() at a time
```

**Using a Redis List as a queue:**

```typescript
class RequestQueue {
  async enqueue(platformId: string, request: RequestData): Promise<string> {
    const requestId = uuid();
    await this.redis.rpush(
      `queue:${platformId}`,
      JSON.stringify({ requestId, ...request })
    );
    return requestId;
  }

  async dequeue(platformId: string): Promise<RequestData | null> {
    const data = await this.redis.lpop(`queue:${platformId}`);
    return data ? JSON.parse(data) : null;
  }
}
```

**Request flow:**

```
Request 1 ─┐
Request 2 ─┼──▶ Redis List [queue:shop-12345]
Request 3 ─┘         │
                     │ FIFO
                     ▼
              ┌─────────────┐
              │    Page     │
              │  (Owner A)  │
              │             │
              │ page.eval() │──▶ run in order
              │ page.eval() │
              │ page.eval() │
              └─────────────┘
```

#### Keeping Pages alive: 60s TTL + extension

Creating a Page every time means an 8-second login. But keeping Pages alive forever leaks memory.

**Solution: a dynamic TTL**

```typescript
class PageManager {
  private pages: Map<string, { page: Page; timer: NodeJS.Timeout }> = new Map();
  private readonly PAGE_TTL = 60_000; // 60s

  async getOrCreatePage(platformId: string): Promise<Page> {
    const existing = this.pages.get(platformId);

    if (existing) {
      // Extend the TTL when a request comes in
      clearTimeout(existing.timer);
      existing.timer = this.scheduleCleanup(platformId);
      return existing.page;
    }

    // Create a new Page + log in
    const page = await this.createAndLogin(platformId);
    this.pages.set(platformId, {
      page,
      timer: this.scheduleCleanup(platformId),
    });
    return page;
  }

  private scheduleCleanup(platformId: string): NodeJS.Timeout {
    return setTimeout(async () => {
      const entry = this.pages.get(platformId);
      if (entry) {
        await entry.page.close();
        this.pages.delete(platformId);
        console.log(`[PageManager] Page for ${platformId} closed after 60s idle`);
      }
    }, this.PAGE_TTL);
  }
}
```

**How it plays out:**

```
t=0s   Request 1 arrives → create Page, start 60s timer
t=30s  Request 2 arrives → use existing Page, reset timer (restart 60s)
t=50s  Request 3 arrives → use existing Page, reset timer
t=110s Timer expires → close Page
```

**Why 60 seconds?**

| TTL | Pros | Cons |
|-----|------|------|
| 30s | Saves memory | Frequent re-logins (8s × N) |
| 60s | A reasonable balance | - |
| 300s | Fewest re-logins | More memory, risk of session expiry |

When I analyzed the owners' request patterns, the **average gap between consecutive requests was 45 seconds**. 60 seconds covered most consecutive requests.

#### The final architecture

```
┌──────────────────────────────────────────────────────────────┐
│                       Load Balancer                          │
│                (Consistent Hashing by platformId)            │
└─────────────────────────────┬────────────────────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
┌───────────────┐     ┌───────────────┐     ┌───────────────┐
│   EC2 #1      │     │   EC2 #2      │     │   EC2 #3      │
│               │     │               │     │               │
│ ┌───────────┐ │     │ ┌───────────┐ │     │ ┌───────────┐ │
│ │Redis Queue│ │     │ │Redis Queue│ │     │ │Redis Queue│ │
│ │ (Local)   │ │     │ │ (Local)   │ │     │ │ (Local)   │ │
│ └─────┬─────┘ │     │ └─────┬─────┘ │     │ └─────┬─────┘ │
│       │       │     │       │       │     │       │       │
│ ┌─────▼─────┐ │     │ ┌─────▼─────┐ │     │ ┌─────▼─────┐ │
│ │ PagePool  │ │     │ │ PagePool  │ │     │ │ PagePool  │ │
│ │ (owners)  │ │     │ │ (owners)  │ │     │ │ (owners)  │ │
│ └───────────┘ │     │ └───────────┘ │     │ └───────────┘ │
└───────────────┘     └───────────────┘     └───────────────┘
```

**Advantages of this structure:**
- **No distributed lock needed**: the same platformId is always routed to the same instance
- **Maximum Page reuse**: the 60s TTL handles consecutive requests
- **Resource efficiency**: only one Page per owner
- **Horizontal scaling**: adding EC2 instances spreads load naturally through consistent hashing

**Trade-offs:**
- If one instance fails, its owners are affected (failover needed)
- The complexity of implementing and running consistent hashing

---

## 6. Session management strategy

### 6.1 Session lifecycle

Session state transitions:

```mermaid
stateDiagram-v2
    [*] --> Created: create
    Created --> Active: acquire()
    Active --> Idle: release()
    Idle --> Active: acquire()
    Idle --> Expired: TTL exceeded
    Active --> Error: error occurred
    Error --> [*]: discard
    Expired --> [*]: discard
```

### 6.2 Caching login state

Logging in every time takes a long time. I **saved and reused** the login state:

```typescript
interface SessionState {
  cookies: Cookie[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

class SessionManager {
  // Save the login state
  async saveState(sessionId: string, context: BrowserContext): Promise<void> {
    const state: SessionState = {
      cookies: await context.cookies(),
      localStorage: await this.getStorage(context, 'localStorage'),
      sessionStorage: await this.getStorage(context, 'sessionStorage'),
    };
    await this.redis.set(`state:${sessionId}`, JSON.stringify(state), 'EX', 3600);
  }

  // Restore a session from the saved state
  async restoreState(context: BrowserContext, state: SessionState): Promise<void> {
    await context.addCookies(state.cookies);
    // Restore localStorage and sessionStorage
    await context.addInitScript((storage) => {
      Object.entries(storage.localStorage).forEach(([k, v]) => {
        localStorage.setItem(k, v);
      });
    }, state);
  }
}
```

**Effect:**

| Step | Log in every time | Restore state |
|------|------------|----------|
| Load login page | 3s | - |
| Fill & submit form | 2s | - |
| Wait for login to finish | 3s | - |
| Restore state | - | 0.5s |
| **Total time** | **8s** | **0.5s** |

### 6.3 Saving resources by reusing sessions

The final architecture:

```mermaid
graph TB
    subgraph "Request Layer"
        R1["Request 1"]
        R2["Request 2"]
        R3["Request 3"]
    end

    subgraph "Session Pool"
        SP["Session Pool Manager"]
        subgraph "Browser Process"
            B["Browser"]
            C1["Context 1<br/>(Owner A)"]
            C2["Context 2<br/>(Owner B)"]
            C3["Context 3<br/>(Owner C)"]
        end
    end

    subgraph "State Storage"
        Redis["Redis<br/>(session state)"]
    end

    R1 --> SP
    R2 --> SP
    R3 --> SP
    SP --> C1
    SP --> C2
    SP --> C3
    C1 --> Redis
    C2 --> Redis
    C3 --> Redis

    style SP fill:#4dabf7,stroke:#1971c2,color:#fff
    style B fill:#51cf66,stroke:#2b8a3e,color:#fff
    style Redis fill:#ffd43b,stroke:#e67700
```

---

## 7. Results and lessons

### 7.1 Measurement environment and method

Before talking numbers, I need to be clear about **how I measured them**.

**Test environment:**
- Server: AWS t3.medium (2 vCPU, 4GB RAM)
- Network: ap-northeast-2 (Seoul)
- Target: C's review API (10 test accounts)
- Measurement period: 2024.03.01 ~ 2024.03.07 (1 week)
- Sample size: 10,000 requests per approach

**Success/failure criteria:**
- Success: HTTP 200 + valid review data returned
- Failure: 403/429, an empty response, or a timeout (30s)

### 7.2 Detailed performance data

| Metric | API approach | Playwright (initial) | Playwright (optimized) |
|------|---------|------------------|-------------------|
| **Success rate** | 30.2% | 84.7% | 85.1% |
| **Average response time** | 2.1s | 45.3s | 5.2s |
| **P50** | 1.8s | 42s | 4.1s |
| **P95** | 4.2s | 68s | 12.3s |
| **P99** | 8.1s | 95s | 28.7s |

**Daily throughput calculation:**

```
Concurrent sessions: 10
Average time per request: 5.2s
Per hour: 10 × (3600 / 5.2) = 6,923
Per day (24 hours): 6,923 × 24 = 166,152
Real operation (accounting for peak hours, 70% utilization): ~116,000
```

The "~50,000" figure in the documentation was a **conservative estimate**. In reality, more than that is possible.

### 7.3 What I found after a lot of trial and error

These are insights that aren't in the official docs, **the kind you only learn by going through it yourself**.

#### The anti-bot system watches the "first request" especially closely

At first I assumed every request would have a similar success rate. But when I analyzed the logs:

```
First request after session creation: 72% success
Second and later requests: 94% success
```

Vendor A's solution **collects sensor data** on the first request, and from the second request on, it treats the session as already verified.

**Our response - a warm-up strategy:**

```typescript
async function warmupSession(page: Page) {
  // A dummy request before the real scraping
  await page.goto('https://c-eats.example.com'); // visit the home page
  await page.waitForTimeout(2000); // give it time to collect sensor data
  // Now the real request
}
```

This simple change raised the overall success rate from **85% → 91%**.

#### The trap of reusing Contexts: the 48-hour curse

I thought reusing a Context for a long time would be efficient. But the data said:

```
Context age < 24 hours: 8% blocked
Context age 24~48 hours: 12% blocked
Context age > 48 hours: 35% blocked
```

Suspected causes:
- An abnormally long browser uptime looks like a bot
- Too many accumulated cookies trip anomaly detection

**Our response:**

```typescript
const CONTEXT_TTL = 24 * 60 * 60 * 1000; // 24 hours

async function getOrCreateContext(sessionId: string) {
  const existing = contexts.get(sessionId);

  if (existing && Date.now() - existing.createdAt < CONTEXT_TTL) {
    return existing.context;
  }

  // Force re-creation after 24 hours
  if (existing) {
    await existing.context.close();
  }

  return createNewContext(sessionId);
}
```

A side effect: this also fixed the memory leak problem.

#### Block rates differ by day of week and time of day

When I analyzed a week of logs, an interesting pattern showed up:

| Time | Block rate |
|--------|--------|
| Monday 9 a.m. | 25% |
| Tue~Fri business hours | 18~22% |
| Saturday 3 a.m. | 8% |
| Sunday afternoon | 12% |

**Suspected cause:** vendor A's solution learns "normal traffic patterns". During business hours there are many normal users, so the threshold goes down; in the early morning there is little traffic, so the threshold goes up.

**Our response:** non-urgent bulk collection is scheduled for **the early morning hours**.

### 7.4 What blew up in production

It wouldn't be fair to talk only about the happy path. Here is what actually blew up.

#### 1. PagerDuty at 3 a.m.: a memory leak

On the third day after deployment, an alert at 3 a.m.:

```log
[ALERT] Memory usage > 90%, pod restarting
[ALERT] OOMKilled: scraper-pod-7f8b9c
```

**Root cause analysis:**

```typescript
// The problem code
const page = await context.newPage();
await page.goto(url);
const data = await page.evaluate(() => {...});
// Never calls page.close()!
```

If a Page isn't closed, its Renderer Process stays alive.

```
10 sessions × 100 requests × missing page.close()
= 1000 zombie processes
= memory explosion
```

**Stopgap**: (in a hurry, at 3 a.m.)

```typescript
// Force cleanup every 5 minutes
setInterval(async () => {
  for (const context of contexts.values()) {
    const pages = context.pages();
    if (pages.length > 5) {
      // Close all but the most recent one
      for (const page of pages.slice(0, -1)) {
        await page.close().catch(() => {});
      }
    }
  }
}, 5 * 60 * 1000);
```

**Root fix**: (the next day)

```typescript
async function scrapeWithCleanup(context: BrowserContext) {
  const page = await context.newPage();
  try {
    return await doScraping(page);
  } finally {
    await page.close(); // always runs
  }
}
```

#### 2. "I'm the only one not getting notifications": the mystery of one account

A customer inquiry: "It works for everyone else, but I'm the only one not getting review notifications."

The logs showed that only that account failed 100% of the time:

```log
[ERROR] session-user-12345: 403 Forbidden (attempt 1/3)
[ERROR] session-user-12345: 403 Forbidden (attempt 2/3)
[ERROR] session-user-12345: 403 Forbidden (attempt 3/3)
```

Other accounts had an 85% success rate, but this one had 0%.

**What we found:**
- That owner **used C's mobile app often**
- Logging in from the app **invalidates the web session**
- The session saved in our system kept expiring

**Response:**

```typescript
async function handleAuthError(sessionId: string, error: Error) {
  if (error.message.includes('403')) {
    // Delete the saved session
    await redis.del(`state:${sessionId}`);

    // Try logging in again
    const success = await reLogin(sessionId);

    if (!success) {
      // Notify the customer that they need to reconnect
      await notifyUser(sessionId, 'SESSION_EXPIRED');
    }
  }
}
```

#### 3. The session pool ran dry

One afternoon, traffic spiked to **3x** the usual level (because of a client's promotion):

```log
[WARN] Session pool exhausted, 47 requests waiting
[WARN] Session pool exhausted, 128 requests waiting
[ERROR] Request timeout after 30s (256 requests dropped)
```

**Stopgap:** raised MAX_SESSIONS from 10 → 20 as an emergency measure

**Result:**
- Memory usage shot up (2.8GB → 5.5GB)
- OOM on other pods
- Cascading failure

**Lesson:**

```
More sessions ≠ more throughput (memory limit)
The right answer: scale horizontally (more pods)
```

Now we have an HPA (Horizontal Pod Autoscaler) that adjusts the number of pods with traffic.

### 7.5 What's still left

An 85% success rate was a good start, but not enough:

1. **15% failure**: vendor A's security solution still blocks some requests
2. **TLS fingerprinting**: Chromium's TLS pattern gets detected
3. **Memory leaks**: memory grows over long runs

I'll cover these problems in the next post.

### 7.6 What I learned

**1. You have to ask "why is it slow?"**

At first I thought Playwright was slow. But **once I measured it**, what was slow was launching a browser every time. Without profiling, you can't find the bottleneck.

**2. You can only optimize once you understand the level of abstraction**

If I hadn't understood Playwright's Browser → Context → Page hierarchy, I would never have come up with the idea of a session pool. Understanding how a tool works inside is the first step toward optimizing it.

**3. The basic principles of distributed systems apply everywhere**

The lock, TTL, and heartbeat I applied to session management are all basic distributed systems patterns. Even in a specialized domain like browser automation, these principles applied as-is.

**4. Production is different from the test environment**

Why things that worked in testing blow up in production:
- The traffic scale is different
- The running time is different (1 hour vs 24/7)
- User behavior is different (using the app and the web at the same time)

You only really learn once you've been paged at 3 a.m.

---

## 8. Coming up next

Part 2 takes a proper look at **global anti-bot vendor A**:

- What the `_abck` and `bm_sv` cookies really are
- What `loader.min.js` does
- How browser fingerprinting works
- Why Playwright alone isn't enough

The journey from an 85% to a 95% success rate continues.

---

## References

### Official documentation
- [Playwright Documentation](https://playwright.dev/docs/intro)
- [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/)
- [Chromium Multi-Process Architecture](https://www.chromium.org/developers/design-documents/multi-process-architecture/)

### Books
- **Designing Data-Intensive Applications** - Martin Kleppmann (distributed locks, TTL)
- **Web Scraping with Python** - Ryan Mitchell (scraping basics)

### Related commits
- `4ae0979` feat: only context -> split browser / context
- `f56fb24` feat: add lock, remove queue
- `4884ecd` feat: switch caching to Redis
- `e996a5c` feat: retry 3 times on SSL error or login failure

---

*If this post helped, look out for Part 2. If you have questions or a similar experience, please share them in the comments.*
