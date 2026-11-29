import { describe, expect, it, vi } from "vitest";
import { retry, sleep, withTimeout } from "../lib/async";

describe("event loop ordering", () => {
  it("runs synchronous code, then microtasks, then macrotasks", async () => {
    const order: string[] = [];
    setTimeout(() => order.push("timeout (macrotask)"), 0);
    Promise.resolve().then(() => order.push("promise.then (microtask)"));
    queueMicrotask(() => order.push("queueMicrotask (microtask)"));
    order.push("sync");
    await sleep(5); // sleep() is itself a setTimeout macrotask, so everything above has run by now
    expect(order).toEqual(["sync", "promise.then (microtask)", "queueMicrotask (microtask)", "timeout (macrotask)"]);
  });
});

describe("promises vs callbacks", () => {
  it("wraps a Node-style callback API in a Promise so it can be awaited", async () => {
    const legacyRead = (key: string, callback: (error: Error | null, value?: string) => void) =>
      setTimeout(() => (key ? callback(null, `value:${key}`) : callback(new Error("missing key"))), 1);
    const readAsync = (key: string) => new Promise<string>((resolve, reject) => legacyRead(key, (error, value) => (error ? reject(error) : resolve(value!))));
    await expect(readAsync("a")).resolves.toBe("value:a");
    await expect(readAsync("")).rejects.toThrow("missing key");
  });

  it("times out slow promises and retries transient failures with backoff", async () => {
    await expect(withTimeout(sleep(50), 5)).rejects.toThrow("Timed out");
    const delays: number[] = [];
    let attempts = 0;
    const result = await retry(async () => { attempts += 1; if (attempts < 3) throw new Error("blip"); return "ok"; }, { wait: async (ms) => { delays.push(ms); } });
    expect(result).toBe("ok");
    expect(delays).toHaveLength(2);
    expect(delays[1]).toBeGreaterThan(delays[0] * 0.9); // exponential: base*2^attempt with jitter
    const fatal = vi.fn(async () => { throw new Error("bad request"); });
    await expect(retry(fatal, { shouldRetry: () => false, wait: async () => {} })).rejects.toThrow("bad request");
    expect(fatal).toHaveBeenCalledTimes(1);
  });
});

describe("hoisting", () => {
  it("hoists function declarations fully, var as undefined, and keeps let/const in the temporal dead zone", () => {
    expect(declaredLater()).toBe("hoisted"); // called before its declaration below
    function declaredLater() { return "hoisted"; }
    // new Function keeps these scope demonstrations out of TypeScript's own use-before-declare checks.
    expect(new Function("const before = typeof v; var v = 1; return before;")()).toBe("undefined");
    expect(new Function("try { x; let x = 1; return 'no error'; } catch (e) { return e.name; }")()).toBe("ReferenceError");
  });
});
