import { describe, expect, it, vi } from "vitest";
import { cached, createMemoryStore, createRedisRestStore, invalidate } from "../lib/cache";
import { runToolLoop, searchResumeText, SEARCH_RESUME_TOOL, type CallModel } from "../lib/llm-tools";
import { parseAgentMessage } from "../lib/realtime";
import { integritySummaryPipeline, skillAveragesPipeline } from "../lib/analytics/pipelines";
import { INDEXES } from "../lib/analytics/model";

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

describe("cache-aside", () => {
  it("loads once, serves hits until invalidated, and never caches null", async () => {
    const store = createMemoryStore();
    const loader = vi.fn(async () => ({ title: "Engineer" }));
    expect(await cached("roles:u1", 60, loader, store)).toEqual({ title: "Engineer" });
    expect(await cached("roles:u1", 60, loader, store)).toEqual({ title: "Engineer" });
    expect(loader).toHaveBeenCalledTimes(1);
    await invalidate(["roles:u1"], store);
    await cached("roles:u1", 60, loader, store);
    expect(loader).toHaveBeenCalledTimes(2);
    const missing = vi.fn(async () => null);
    await cached("missing", 60, missing, store);
    await cached("missing", 60, missing, store);
    expect(missing).toHaveBeenCalledTimes(2);
  });

  it("expires entries after their TTL and evicts the least recently used", async () => {
    let clock = 0;
    const store = createMemoryStore(2, () => clock);
    await store.set("a", "1", 10);
    clock = 11_000;
    expect(await store.get("a")).toBeNull();
    await store.set("a", "1", 60); await store.set("b", "2", 60);
    await store.get("a");            // a is now most recently used
    await store.set("c", "3", 60);   // evicts b
    expect(await store.get("b")).toBeNull();
    expect(await store.get("a")).toBe("1");
  });

  it("sends Redis commands to the Upstash REST API with SET ... EX", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ result: "OK" })));
    const store = createRedisRestStore("https://redis.example", "token", fetchMock as unknown as typeof fetch);
    await store.set("ari:k", "v", 30);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://redis.example");
    expect(JSON.parse(init.body as string)).toEqual(["SET", "ari:k", "v", "EX", 30]);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer token");
  });

  it("fails open when Redis is down", async () => {
    const broken = createRedisRestStore("https://redis.example", "t", (async () => { throw new Error("down"); }) as unknown as typeof fetch);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await cached("k", 60, async () => 42, broken)).toBe(42);
    spy.mockRestore();
  });
});

describe("function calling", () => {
  it("runs the requested tool, returns its result to the model, then uses the final answer", async () => {
    const calls: Parameters<CallModel>[] = [];
    const callModel: CallModel = async (messages, options) => {
      calls.push([messages, options]);
      if (calls.length === 1) return { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "search_resume", arguments: "{\"query\":\"payments\"}" } }] };
      return { content: "You mentioned the payments migration. What did you personally own?" };
    };
    const answer = await runToolLoop({
      messages: [{ role: "user", content: "hi" }],
      tools: [SEARCH_RESUME_TOOL],
      executors: { search_resume: ({ query }) => searchResumeText("Led the payments migration. Wrote docs.", String(query)).join("\n") },
      callModel,
    });
    expect(answer).toContain("payments migration");
    const secondRequest = calls[1][0];
    expect(secondRequest.at(-1)).toEqual({ role: "tool", tool_call_id: "call_1", content: "Led the payments migration." });
  });

  it("stops after maxSteps and reports unknown tools back to the model", async () => {
    const callModel = vi.fn<CallModel>(async () => ({ content: "final", tool_calls: [{ id: "x", type: "function", function: { name: "delete_everything", arguments: "{}" } }] }));
    expect(await runToolLoop({ messages: [], tools: [], executors: {}, callModel, maxSteps: 2 })).toBe("final");
    expect(callModel).toHaveBeenCalledTimes(3);
    expect(callModel.mock.calls[2][1]).toEqual({ toolChoice: "none" });
  });

  it("ranks resume sentences by keyword overlap", () => {
    const resume = "Built a Kubernetes platform. Reduced AWS costs by 30%. Led hiring for the data team.";
    expect(searchResumeText(resume, "kubernetes platform work")[0]).toBe("Built a Kubernetes platform.");
    expect(searchResumeText(resume, "the and for")).toEqual([]);
  });
});

describe("real-time data protocol", () => {
  it("accepts known agent messages and drops malformed ones", () => {
    expect(parseAgentMessage(encode({ type: "agent_state", state: "thinking" }))).toEqual({ type: "agent_state", state: "thinking" });
    expect(parseAgentMessage(encode({ type: "turn_persisted", turn: { id: "t1", speaker: "ARI", text: "Hello", stage: "opening", stageIndex: 0 } }))?.type).toBe("turn_persisted");
    expect(parseAgentMessage(encode("{not json"))).toBeNull();
    expect(parseAgentMessage(encode({ type: "agent_state", state: "hacked" }))).toBeNull();
    expect(parseAgentMessage(encode({ type: "unknown" }))).toBeNull();
    expect(parseAgentMessage(new Uint8Array(70 * 1024))).toBeNull();
  });
});

describe("MongoDB analytics pipelines", () => {
  it("averages only the latest report per interview", () => {
    const stages = skillAveragesPipeline("role-1").map((stage) => Object.keys(stage)[0]);
    expect(stages).toEqual(["$match", "$sort", "$group", "$unwind", "$group", "$project", "$sort"]);
    expect(skillAveragesPipeline("role-1")[0]).toEqual({ $match: { roleId: "role-1" } });
  });

  it("unwinds embedded events and has an index for every $match", () => {
    expect(integritySummaryPipeline("r")[1]).toEqual({ $unwind: "$events" });
    expect(INDEXES.interview_sessions[0].key).toEqual({ roleId: 1, createdAt: -1 });
    expect(INDEXES.report_snapshots.some((index) => "expireAfterSeconds" in index)).toBe(true);
  });
});
