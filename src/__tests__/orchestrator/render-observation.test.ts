import { expect, test, vi } from "vitest";
import { ChatGptOAuthBackend } from "../../orchestrator/chatgpt-oauth-backend.js";
import { GrokDirectBackend } from "../../orchestrator/grok-backend.js";
import { HEADLESS_DIRECTIVE, PANEL_SYSTEM_APPEND } from "../../orchestrator/index.js";
import { OllamaBackend, ollamaSystemPrompt } from "../../orchestrator/ollama-backend.js";
import { consumeRenderEvent, refreshPullRead } from "../../orchestrator/render-observation.js";

test("both local tool modes and the panel persona request explicit observations", () => {
  for (const prompt of [PANEL_SYSTEM_APPEND, ollamaSystemPrompt("full"), ollamaSystemPrompt("compact")]) {
    for (const tool of ["panel_wait", "get_history", "get_image", "panel_show_media only"]) {
      expect(prompt).toContain(tool);
    }
    expect(prompt).toContain("report the queued IDs and finish");
    expect(prompt).not.toMatch(/will be notified automatically|Do NOT poll|actually LOOK at what the panel delivered/);
  }
  expect(HEADLESS_DIRECTIVE).toContain("report the queued IDs and finish");
  expect(HEADLESS_DIRECTIVE).toContain('queue(action:"status", prompt_id)');
  expect(HEADLESS_DIRECTIVE).toContain('get_history(action:"list", prompt_id)');
  expect(HEADLESS_DIRECTIVE).toContain('action:"diagnose"');
  expect(HEADLESS_DIRECTIVE).not.toMatch(/MUST deliver|panel_wait/);
});

test("legacy terminal frames are always consumed, with only a transport receipt for valid keys", () => {
  const ack = vi.fn();
  const base = { prompt_id: " p ", completion_key: "k", images: ["ignored"] };
  for (const kind of ["executed", "run_error"]) {
    expect(consumeRenderEvent({ ...base, kind }, ack)).toBe(true);
    expect(consumeRenderEvent({ ...base, kind, prompt_id: undefined }, ack)).toBe(true);
    expect(consumeRenderEvent({ ...base, kind, completion_key: "" }, ack)).toBe(true);
  }
  expect(consumeRenderEvent({ kind: "download_done" }, ack)).toBe(false);
  expect(ack).toHaveBeenCalledTimes(2);
  for (const args of ack.mock.calls) {
    expect(args).toEqual([{ type: "ack", ok: true, kind: "completion", prompt_id: "p", completion_key: "k" }]);
  }
});

// Drive the production turn and dispatch loop. Only HTTP, persistence and
// the tool server are simulated. Consecutive calls intentionally share args.
async function repeat(name: string, args: object | string, count: number, result?: (i: number) => object) {
  const calls: { name: string; sent?: AbortSignal; signal: AbortSignal }[] = [];
  let i = 0;
  const client = {
    async callTool(request: { name: string }, _: unknown, options?: { signal: AbortSignal }) {
      calls.push({ name: request.name, sent: options?.signal, signal: backend.turnAbort.signal });
      const value = result?.(calls.length) ?? { revision: calls.length };
      return { content: [{ type: "text", text: JSON.stringify(value) }] };
    },
  };
  const history: Array<{ role: string; content: string }> = [];
  const backend = Object.assign(Object.create(OllamaBackend.prototype), {
    id: "custom", model: "test", deps: {}, history, historyArchive: new Map(),
    panel: client, comfy: client, panelTools: [{ name: "panel_wait" }, { name: "panel_run" }],
    comfyTools: [{ name: "call_tool" }, { name: "queue" }, { name: "get_history" }],
    async reconcileToolModeForModel() {}, async refreshNativeContext() {},
    persistHistory() {}, dumpTranscript() {}, compactHistoryToBudget: () => ({}),
    async *chatStream() {
      if (++i > count) return { content: "Done", toolCalls: [] };
      return { content: "", toolCalls: [{ id: "id" + i, function: { name, arguments: args } }] };
    },
  });
  const events = [];
  for await (const event of backend.runTurn({ text: "test" }, {})) events.push(event);
  expect(events.at(-1)).toMatchObject(count >= 4 ? { subtype: "tool_loop" } : { ok: true });
  return { calls, results: history.filter(m => m.role === "tool").map(m => m.content) };
}

const args = { prompt_ids: ["p"] };
const pending = { timed_out: true, all_terminal: false, jobs: [{ prompt_id: "p", state: "running" }] };
const unknownJob = { ...pending, jobs: [{ prompt_id: "p", state: "unknown" }] };
const done = { timed_out: false, all_terminal: true, jobs: [{ prompt_id: "p", state: "success" }] };

test("OAuth and Grok inherit turn cancellation on waits only", async () => {
  for (const Backend of [ChatGptOAuthBackend, GrokDirectBackend]) {
    const signals: Array<AbortSignal | undefined> = [];
    const backend = Object.assign(Object.create(Backend.prototype), {
      turnAbort: new AbortController(), comfyTools: [],
      panelTools: [{ name: "panel_wait" }, { name: "panel_run" }],
      panel: {
        async callTool(_request: unknown, _: unknown, options: { signal?: AbortSignal }) {
          signals.push(options.signal);
          return { content: [{ type: "text", text: "{}" }] };
        },
      },
    });
    await backend.dispatch("panel_wait", args);
    await backend.dispatch("panel_call_tool", JSON.stringify({ name: "panel_wait", args }));
    await backend.dispatch("panel_run", {});
    expect(signals).toHaveLength(3);
    expect(signals[0]).toBe(backend.turnAbort.signal);
    expect(signals[1]).toBe(backend.turnAbort.signal);
    expect(signals[2]).toBeUndefined();
  }
});

test("wait retries unfinished calls, propagates the turn signal and caches the latest outcome", async () => {
  for (const [name, params] of [
    ["panel_wait", args],
    ["panel_call_tool", JSON.stringify({ name: "panel_wait", args: JSON.stringify(args) })],
  ] as const) {
    const { calls, results } = await repeat(name, params, 3, i => i === 1 ? pending : done);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.name).toBe("panel_wait");
      expect(call.sent).toBeInstanceOf(AbortSignal);
      expect(call.sent).toBe(call.signal);
    }
    expect(results[2]).toMatch(/success/);
    expect(results[2]).not.toMatch(/running/);
  }
  const unrelated = { ...pending, jobs: [{ prompt_id: "other", state: "running" }] };
  expect((await repeat("panel_wait", args, 2, () => unrelated)).calls).toHaveLength(1);
  const retry = await repeat("panel_wait", args, 3, i => i === 1 ? unknownJob : done);
  expect(retry.calls).toHaveLength(2);
  expect(retry.results[2]).toMatch(/success/);
});

test("timeouts remain bounded, failed and malformed calls never bypass the loop guard", async () => {
  for (const job of [pending, unknownJob]) {
    const { calls } = await repeat("panel_call_tool", { name: "panel_wait", args }, 4, () => job);
    expect(calls).toHaveLength(3);
  }
  expect(refreshPullRead("panel_wait", args, { result: JSON.stringify(pending), isError: true }, 2)).toBe(false);
  expect(refreshPullRead("panel_wait", args, { result: "invalid" }, 2)).toBe(false);
  expect(refreshPullRead("get_history", "invalid", { result: "{}" }, 2)).toBe(false);
});

test("only live reads repeat through direct and wrapped calls", async () => {
  for (const [name, action, expected] of [
    ["queue", "list", 3], ["queue", "status", 3], ["get_history", "list", 3],
    ["get_history", "diagnose", 3], ["get_history", "stats", 1], ["queue", "cancel", 1],
    ["queue", "clear", 1], ["panel_run", undefined, 1],
  ] as const) {
    const toolArgs = action ? { action, prompt_id: "p" } : {};
    const router = name === "panel_run" ? "panel_call_tool" : "call_tool";
    for (const [fn, input] of [[name, toolArgs], [router, { name, args: toolArgs }]] as const) {
      const { calls } = await repeat(fn, input, 3);
      expect(calls, fn + " " + action).toHaveLength(expected);
      expect(calls.every(c => !c.sent)).toBe(true);
    }
  }
});
