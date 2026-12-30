jest.mock("../src/core-wrapper", () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const core = require("../src/core-wrapper");
const { UsageTracker, readProxyHeaders } = require("../src/usage-tracker");

const lines = () => core.info.mock.calls.map((c) => c[0]);
const usage = (over = {}) => ({
    model: "gpt-x", finishReason: "stop", toolCalls: 1,
    promptTokens: 100, cachedTokens: 40, completionTokens: 10, ...over
});

beforeEach(() => jest.clearAllMocks());

describe("readProxyHeaders", () => {
    test("returns empty for no headers", () => {
        expect(readProxyHeaders(null)).toEqual({});
    });

    test("parses LiteLLM headers and ignores non-numeric values", () => {
        const h = new Headers({
            "x-litellm-response-cost": "0.5",
            "x-litellm-attempted-retries": "abc",
            "x-litellm-call-id": "id1"
        });
        const r = readProxyHeaders(h);
        expect(r.cost).toBe(0.5);
        expect(r.retries).toBeUndefined();
        expect(r.callId).toBe("id1");
    });
});

describe("cost breakdown headers", () => {
    const headers = new Headers({
        "x-litellm-response-cost": "0.3",
        "x-litellm-response-cost-input": "0.1",
        "x-litellm-response-cost-cache-read": "0.05",
        "x-litellm-response-cost-output": "0.15",
        "x-litellm-response-cost-reasoning": "0.04"
    });

    test("parses the component headers", () => {
        expect(readProxyHeaders(headers)).toMatchObject({
            cost: 0.3, costInput: 0.1, costCacheRead: 0.05, costOutput: 0.15, costReasoning: 0.04
        });
    });

    test("logs components per call and sums them in the summary", () => {
        const t = new UsageTracker();
        t.record("a", usage(), 1, headers);
        t.record("b", usage(), 1, headers);
        expect(lines()[0]).toContain("cost_input=$0.100000 cost_cache_read=$0.050000 cost_output=$0.150000 cost_reasoning=$0.040000");
        core.info.mockClear();
        t.logSummary();
        expect(lines()[0]).toContain("cost=$0.600000 cost_input=$0.200000 cost_cache_read=$0.100000 cost_output=$0.300000 cost_reasoning=$0.080000");
    });

    test("only reported components appear", () => {
        const t = new UsageTracker();
        t.record("a", usage(), 1, new Headers({ "x-litellm-response-cost": "0.1", "x-litellm-response-cost-output": "0.07" }));
        core.info.mockClear();
        t.logSummary();
        expect(lines()[0]).toContain("cost=$0.100000 cost_output=$0.070000");
        expect(lines()[0]).not.toContain("cost_input=");
    });
});

describe("UsageTracker", () => {
    test("logs a call with cache percentage and proxy info", () => {
        const t = new UsageTracker();
        t.record("initial", usage(), 250, new Headers({ "x-litellm-response-cost": "0.01" }));
        const line = lines()[0];
        expect(line).toContain("[usage:initial] #1");
        expect(line).toContain("cached=40 (40.0%)");
        expect(line).toContain("uncached=60");
        expect(line).toContain("cost=$0.010000");
    });

    test("anthropic-style cache writes are excluded from uncached", () => {
        const t = new UsageTracker();
        t.record("x", usage({ promptTokens: 100, cachedTokens: 30, cacheCreationTokens: 20 }), 1, null);
        expect(lines()[0]).toContain("cache_written=20 uncached=50");
    });

    test("summary sums calls and cost; omits cost when no header seen", () => {
        const t = new UsageTracker();
        t.record("a", usage(), 100, null);
        t.record("b", usage(), 100, null);
        t.logSummary();
        const summary = lines().find((l) => l.startsWith("[usage:summary]"));
        expect(summary).toContain("calls=2 prompt=200 cached=80 (40.0%)");
        expect(summary).not.toContain("cost=");

        const t2 = new UsageTracker();
        t2.record("a", usage(), 1, new Headers({ "x-litellm-response-cost": "0.25" }));
        t2.record("b", usage(), 1, new Headers({ "x-litellm-response-cost": "0.25" }));
        core.info.mockClear();
        t2.logSummary();
        expect(lines()[0]).toContain("cost=$0.500000");
    });

    test("missing usage still logs and does not count as a call", () => {
        const t = new UsageTracker();
        t.record("a", null, 5, null);
        expect(lines()[0]).toContain("no usage reported");
        core.info.mockClear();
        t.logSummary();
        expect(core.info).not.toHaveBeenCalled();
    });

    test("warns on truncated responses", () => {
        new UsageTracker().record("a", usage({ finishReason: "max_tokens" }), 1, null);
        expect(core.warning).toHaveBeenCalled();
    });

    test("reset clears totals", () => {
        const t = new UsageTracker();
        t.record("a", usage(), 1, null);
        t.reset();
        core.info.mockClear();
        t.logSummary();
        expect(core.info).not.toHaveBeenCalled();
    });

    test("trackCall uses withResponse headers and returns the data", async () => {
        const t = new UsageTracker();
        const request = {
            withResponse: async () => ({ data: { v: 1 }, response: { headers: new Headers({ "x-litellm-call-id": "c9" }) } })
        };
        const data = await t.trackCall("x", request, () => usage());
        expect(data).toEqual({ v: 1 });
        expect(lines()[0]).toContain("call_id=c9");
    });

    test("trackCall works with a plain promise and survives a mapping error", async () => {
        const t = new UsageTracker();
        const data = await t.trackCall("x", Promise.resolve({ v: 2 }), () => { throw new Error("boom"); });
        expect(data).toEqual({ v: 2 });
        expect(core.warning.mock.calls[0][0]).toContain("boom");
    });
});
