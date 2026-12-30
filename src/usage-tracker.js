const core = require("./core-wrapper");

/**
 * UsageTracker
 * ------------
 * Provider-neutral logging and summing of API usage. Agents translate their
 * provider's response into the unified shape below; everything else (timing,
 * LiteLLM proxy headers, totals, log lines) lives here.
 *
 * Unified usage shape (all token fields default to 0):
 *   {
 *     model:               string  model actually served
 *     finishReason:        string
 *     toolCalls:           number
 *     promptTokens:        number  TOTAL input, including cached and cache-creation tokens
 *     cachedTokens:        number  input served from cache
 *     cacheCreationTokens: number  input written to cache
 *     completionTokens:    number
 *     reasoningTokens:     number  subset of completion, when reported
 *   }
 *
 * Logs counts and metadata only, never prompt or response content.
 */

const PROXY_NUMERIC_HEADERS = {
    cost: "x-litellm-response-cost",
    costInput: "x-litellm-response-cost-input",
    costCacheRead: "x-litellm-response-cost-cache-read",
    costOutput: "x-litellm-response-cost-output",
    costReasoning: "x-litellm-response-cost-reasoning",
    retries: "x-litellm-attempted-retries",
    fallbacks: "x-litellm-attempted-fallbacks"
};

// Cost components reported by the proxy, in log order: [proxy field, log label].
const COST_PARTS = [
    ["costInput", "input"],
    ["costCacheRead", "cache_read"],
    ["costOutput", "output"],
    ["costReasoning", "reasoning"]
];

const money = (n) => `$${n.toFixed(6)}`;
const percent = (part, whole) => (whole > 0 ? ((part / whole) * 100).toFixed(1) : "0.0");

/**
 * Reads the LiteLLM proxy headers. Every field is undefined when the header is
 * absent (e.g. direct provider calls). Accepts a fetch Headers object or null.
 */
function readProxyHeaders(headers) {
    if (!headers || typeof headers.get !== "function") {
        return {};
    }
    const result = {};
    for (const [key, name] of Object.entries(PROXY_NUMERIC_HEADERS)) {
        const raw = headers.get(name);
        const n = raw === null || raw === undefined || raw === "" ? NaN : Number(raw);
        if (Number.isFinite(n)) {
            result[key] = n;
        }
    }
    result.modelId = headers.get("x-litellm-model-id") || undefined;
    result.callId = headers.get("x-litellm-call-id") || undefined;
    return result;
}

class UsageTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this.stats = {
            calls: 0,
            prompt: 0,
            cached: 0,
            cacheCreation: 0,
            completion: 0,
            reasoning: 0,
            latencyMs: 0,
            cost: 0,
            costSeen: false,
            costParts: {},
            retries: 0,
            fallbacks: 0,
            startedAt: Date.now()
        };
    }

    /**
     * Runs an SDK request, measures it, and records its usage.
     *
     * @param {string} label           e.g. "initial", "follow-up", "synthesis"
     * @param {Promise} request        the (un-awaited) SDK call
     * @param {(data: object) => object} toUnified  maps the response to the unified usage shape
     * @returns the parsed response, same as awaiting the request
     */
    async trackCall(label, request, toUnified) {
        const started = Date.now();
        let data;
        let headers = null;
        if (request && typeof request.withResponse === "function") {
            const result = await request.withResponse();
            data = result.data;
            headers = result.response?.headers ?? null;
        } else {
            data = await request;
        }
        const latencyMs = Date.now() - started;

        // A mapping failure must never break the review.
        try {
            this.record(label, toUnified(data), latencyMs, headers);
        } catch (err) {
            core.warning(`[usage:${label}] could not record usage: ${err.message}`);
        }
        return data;
    }

    /**
     * Records one call and logs it.
     * @param {string} label
     * @param {object|null} usage  unified usage shape; null if the provider returned none
     * @param {number} latencyMs
     * @param {object|null} headers  response Headers (LiteLLM proxy headers are read if present)
     */
    record(label, usage, latencyMs, headers) {
        const u = usage || {};
        const proxy = readProxyHeaders(headers);
        const st = this.stats;
        const model = u.model ?? "unknown";
        const finish = u.finishReason ?? "unknown";

        st.latencyMs += latencyMs;
        st.retries += proxy.retries ?? 0;
        st.fallbacks += proxy.fallbacks ?? 0;
        if (proxy.cost !== undefined) {
            st.cost += proxy.cost;
            st.costSeen = true;
        }
        for (const [field] of COST_PARTS) {
            if (proxy[field] !== undefined) {
                st.costParts[field] = (st.costParts[field] ?? 0) + proxy[field];
            }
        }

        const proxyParts = [];
        if (proxy.cost !== undefined) {
            proxyParts.push(`cost=${money(proxy.cost)}`);
        }
        for (const [field, label] of COST_PARTS) {
            if (proxy[field] !== undefined) {
                proxyParts.push(`cost_${label}=${money(proxy[field])}`);
            }
        }
        if (proxy.retries) {
            proxyParts.push(`retries=${proxy.retries}`);
        }
        if (proxy.fallbacks) {
            proxyParts.push(`fallbacks=${proxy.fallbacks}`);
        }
        if (proxy.modelId) {
            proxyParts.push(`model_id=${proxy.modelId}`);
        }
        if (proxy.callId) {
            proxyParts.push(`call_id=${proxy.callId}`);
        }
        const proxyInfo = proxyParts.length ? ` ${proxyParts.join(" ")}` : "";

        if (!usage) {
            core.info(`[usage:${label}] model=${model} finish=${finish} latency=${latencyMs}ms${proxyInfo} (no usage reported)`);
            return;
        }

        const prompt = u.promptTokens ?? 0;
        const cached = u.cachedTokens ?? 0;
        const created = u.cacheCreationTokens ?? 0;
        const completion = u.completionTokens ?? 0;
        const reasoning = u.reasoningTokens ?? 0;

        st.calls += 1;
        st.prompt += prompt;
        st.cached += cached;
        st.cacheCreation += created;
        st.completion += completion;
        st.reasoning += reasoning;

        core.info(
            `[usage:${label}] #${st.calls} model=${model} prompt=${prompt} cached=${cached} (${percent(cached, prompt)}%) ` +
            `cache_written=${created} uncached=${prompt - cached - created} completion=${completion} reasoning=${reasoning} ` +
            `tool_calls=${u.toolCalls ?? 0} finish=${finish} latency=${latencyMs}ms${proxyInfo}`
        );
        if (finish === "length" || finish === "max_tokens") {
            core.warning(`[usage:${label}] response truncated (finish=${finish})`);
        }
    }

    /** " cost_input=$.. cost_cache_read=$.. ..." for the cost components the proxy reported, or "". */
    costBreakdown() {
        const parts = COST_PARTS
            .filter(([field]) => this.stats.costParts[field] !== undefined)
            .map(([field, label]) => `cost_${label}=${money(this.stats.costParts[field])}`);
        return parts.length ? ` ${parts.join(" ")}` : "";
    }

    /** Logs totals since the last reset(). No-op when nothing was recorded. */
    logSummary() {
        const st = this.stats;
        if (st.calls === 0) {
            return;
        }
        core.info(
            `[usage:summary] calls=${st.calls} prompt=${st.prompt} cached=${st.cached} (${percent(st.cached, st.prompt)}%) ` +
            `cache_written=${st.cacheCreation} uncached=${st.prompt - st.cached - st.cacheCreation} ` +
            `completion=${st.completion} reasoning=${st.reasoning} ` +
            `api_time=${(st.latencyMs / 1000).toFixed(1)}s elapsed=${((Date.now() - st.startedAt) / 1000).toFixed(1)}s` +
            (st.costSeen ? ` cost=${money(st.cost)}${this.costBreakdown()}` : "") +
            (st.retries ? ` retries=${st.retries}` : "") +
            (st.fallbacks ? ` fallbacks=${st.fallbacks}` : "")
        );
    }
}

module.exports = { UsageTracker, readProxyHeaders };
