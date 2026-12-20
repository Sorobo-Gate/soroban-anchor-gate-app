import assert from "node:assert";
import { test, describe } from "node:test";
import { pollTransactionStatus } from "./polling";

const txHash = "a".repeat(64);

function sequenceServer(statuses: Array<{ status: string; ledger?: number }>) {
  let index = 0;
  return {
    getTransaction: async () => statuses[Math.min(index++, statuses.length - 1)],
  } as never;
}

function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
    elapsed: () => time,
  };
}

describe("pollTransactionStatus", () => {
  test("backs off exponentially until SUCCESS", async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    const receipt = await pollTransactionStatus(txHash, {
      server: sequenceServer([
        { status: "PENDING" },
        { status: "NOT_FOUND" },
        { status: "SUCCESS", ledger: 42 },
      ]),
      now: clock.now,
      sleep: async (ms) => {
        delays.push(ms);
        await clock.sleep(ms);
      },
    });

    assert.strictEqual(receipt.status, "SUCCESS");
    assert.strictEqual(receipt.ledger, 42);
    assert.strictEqual(receipt.attempts, 3);
    assert.strictEqual(receipt.elapsedMs, 1_500);
    assert.deepStrictEqual(delays, [500, 1_000]);
  });

  test("caps the delay at maxDelayMs", async () => {
    const clock = fakeClock();
    const delays: number[] = [];
    await pollTransactionStatus(txHash, {
      server: sequenceServer([
        { status: "PENDING" },
        { status: "PENDING" },
        { status: "PENDING" },
        { status: "SUCCESS", ledger: 7 },
      ]),
      initialDelayMs: 500,
      maxDelayMs: 800,
      now: clock.now,
      sleep: async (ms) => {
        delays.push(ms);
        await clock.sleep(ms);
      },
    });
    assert.deepStrictEqual(delays, [500, 800, 800]);
  });

  test("throws immediately when the transaction FAILED", async () => {
    const clock = fakeClock();
    await assert.rejects(
      pollTransactionStatus(txHash, {
        server: sequenceServer([{ status: "FAILED", ledger: 42 }]),
        now: clock.now,
        sleep: clock.sleep,
      }),
      /failed in ledger 42/
    );
  });

  test("times out with diagnostics while still pending", async () => {
    const clock = fakeClock();
    await assert.rejects(
      pollTransactionStatus(txHash, {
        server: sequenceServer([{ status: "NOT_FOUND" }]),
        timeoutMs: 2_000,
        now: clock.now,
        sleep: clock.sleep,
      }),
      /Timed out after 2000ms.*attempts=3.*lastStatus=PENDING/
    );
  });

  test("rejects invalid hashes and options", async () => {
    await assert.rejects(
      pollTransactionStatus("not-a-hash", { server: sequenceServer([]) }),
      /64 hexadecimal characters/
    );
    await assert.rejects(
      pollTransactionStatus(txHash, { server: sequenceServer([]), timeoutMs: 0 }),
      /timeoutMs/
    );
    await assert.rejects(pollTransactionStatus(txHash), /config or server/);
  });

  test("clears pending setTimeout timer immediately when aborted during backoff sleep", async () => {
    const controller = new AbortController();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedTimers: Array<ReturnType<typeof setTimeout>> = [];
    let pollCount = 0;

    globalThis.setTimeout = ((
      handler: (...args: unknown[]) => void,
      timeout?: number,
      ...args: unknown[]
    ) => {
      const handle = originalSetTimeout(
        (...cbArgs: unknown[]) => {
          activeTimers.delete(handle);
          handler(...cbArgs);
        },
        timeout,
        ...args
      );
      activeTimers.add(handle);
      return handle;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) {
        activeTimers.delete(handle);
        clearedTimers.push(handle);
      }
      return originalClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      const startedAt = Date.now();
      const pollPromise = pollTransactionStatus(txHash, {
        server: {
          getTransaction: async () => {
            pollCount++;
            // Abort once the poller enters the long backoff sleep
            queueMicrotask(() => {
              if (activeTimers.size > 0 && !controller.signal.aborted) {
                controller.abort();
              }
            });
            return { status: "PENDING" };
          },
        } as never,
        timeoutMs: 120_000,
        initialDelayMs: 60_000,
        maxDelayMs: 60_000,
        signal: controller.signal,
      });

      // Fallback abort on next macrotask turn once the backoff timer is registered
      const trigger = originalSetTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort();
        }
      }, 10);

      try {
        await assert.rejects(
          pollPromise,
          (err: unknown) => err instanceof Error && err.name === "AbortError"
        );
      } finally {
        originalClearTimeout(trigger);
      }

      const elapsedMs = Date.now() - startedAt;
      assert.strictEqual(pollCount, 1);
      assert.strictEqual(clearedTimers.length, 1);
      assert.strictEqual(activeTimers.size, 0);
      assert.ok(elapsedMs < 1_000, `Expected immediate abort, took ${elapsedMs}ms`);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  });

  test("rejects immediately without polling or scheduling timers when signal is pre-aborted", async () => {
    const controller = new AbortController();
    const customReason = new Error("caller cancelled");
    controller.abort(customReason);

    let called = 0;
    await assert.rejects(
      pollTransactionStatus(txHash, {
        server: {
          getTransaction: async () => {
            called++;
            return { status: "SUCCESS" };
          },
        } as never,
        signal: controller.signal,
      }),
      (err: unknown) => err === customReason
    );
    assert.strictEqual(called, 0);
  });

  test("aborts cleanly while getTransaction is in flight without scheduling a backoff timer", async () => {
    const controller = new AbortController();
    let sleepCalled = false;

    const pollPromise = pollTransactionStatus(txHash, {
      server: {
        getTransaction: () =>
          new Promise(() => {
            queueMicrotask(() => controller.abort("rpc cancelled"));
          }),
      } as never,
      sleep: async () => {
        sleepCalled = true;
      },
      signal: controller.signal,
    });

    await assert.rejects(
      pollPromise,
      (err: unknown) =>
        err instanceof Error &&
        err.name === "AbortError" &&
        err.message === "rpc cancelled"
    );
    assert.strictEqual(sleepCalled, false);
  });

  test("detaches abort listeners after normal backoff sleep and settlement", async () => {
    const controller = new AbortController();
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
    let activeListeners = 0;

    controller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      activeListeners++;
      return originalAdd(...args);
    }) as AbortSignal["addEventListener"];

    controller.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      activeListeners--;
      return originalRemove(...args);
    }) as AbortSignal["removeEventListener"];

    const receipt = await pollTransactionStatus(txHash, {
      server: sequenceServer([
        { status: "PENDING" },
        { status: "SUCCESS", ledger: 99 },
      ]),
      initialDelayMs: 5,
      maxDelayMs: 10,
      signal: controller.signal,
    });

    assert.strictEqual(receipt.status, "SUCCESS");
    assert.strictEqual(receipt.ledger, 99);
    assert.strictEqual(activeListeners, 0);
  });
});
