import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentEvent } from "../../orchestrator/agent-backend.js";
import { ToolImageBatch } from "../../orchestrator/inline-vision.js";
import { OllamaBackend } from "../../orchestrator/ollama-backend.js";
import { previewOrigin, startPreviewTurn, ToolImageDelivery } from "../../orchestrator/tool-image-preview.js";
import { GIF_B64 as a, JPEG_B64 as b, PNG_B64 as c, WEBP_B64 as d } from "./vision-fixtures.js";

beforeEach(() => {
  vi.stubEnv("COMFYUI_MCP_BLIND", "");
  vi.stubEnv("COMFYUI_MCP_OLLAMA_MAX_IMAGE_BYTES", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type Api = "ollama" | "openai";
type WireMessage = {
  content: string | Array<{ type: string; image_url?: { url: string } }>;
  images?: string[];
};
const image = (...payloads: string[]) => ({
  content: payloads.map(data => ({ type: "image", data })),
});
// A provider's IDs can be missing or reused. Never use them for preview correlation.
const task = (name: string, args: object) => ({ id: "reused", function: { name, arguments: args } });
type Step = ReturnType<typeof task>[] | Response;
const get = task("get_image", { action: "get", filename: "file.gif" });
const view = task("call_tool", {
  tool_name: "get_image", arguments: JSON.stringify({ action: "view", asset_ids: ["A", "B"] }),
});

function response(api: Api, step?: Step) {
  if (step instanceof Response) return step;
  if (api === "ollama") {
    return new Response(JSON.stringify({ message: { content: step ? "" : "ok", tool_calls: step }, done: true }) + "\n");
  }
  const delta = step ? { tool_calls: step.map((t, index) => ({
    index, id: t.id, function: { name: t.function.name, arguments: JSON.stringify(t.function.arguments) },
  })) } : { content: "ok" };
  return new Response("data: " + JSON.stringify({ choices: [{ index: 0, delta }] }) + "\n\ndata: [DONE]\n\n");
}

interface TurnState {
  turnAbort: AbortController;
  history: { images: string[]; imageMimes: string[] }[];
  deps: { isBlind: () => boolean };
}

// Exercise the real provider conversion, streaming reader and retry policy. Only
// the MCP tools and the endpoint are fixtures, so no model or GPU is needed.
async function run({ api = "openai", steps, results, beforeRequest }: {
  api?: Api;
  steps: Step[];
  results: object[];
  beforeRequest?: (backend: TurnState, round: number) => void;
}) {
  const wire: WireMessage[][] = [];
  const mcp: { arguments: object }[] = [];
  const client = {
    async callTool(request: { arguments: object }) {
      mcp.push(request);
      return results[mcp.length - 1];
    },
  };
  const backend = Object.assign(Object.create(OllamaBackend.prototype), {
    api, id: api === "ollama" ? api : "custom", host: "http://127.0.0.1:1", model: "fixture",
    deps: { isBlind: () => false, numCtx: 8192 }, history: [], historyArchive: new Map(),
    comfy: client, panel: client, comfyTools: [{ name: "get_image" }, { name: "call_tool" }, { name: "queue" }],
    panelTools: [{ name: "panel_screenshot" }, { name: "panel_show_media" }],
    async reconcileToolModeForModel() {}, async refreshNativeContext() {},
    persistHistory() {}, dumpTranscript() {},
    compactHistoryToBudget() {
      beforeRequest?.(backend, wire.length);
      return {};
    },
  });
  vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
    wire.push(JSON.parse(init.body).messages);
    return response(api, steps[wire.length - 1]);
  });
  const events: AgentEvent[] = [];
  for await (const event of backend.runTurn({ text: "inspect" }, {})) events.push(event);
  const records = events.filter(e => e.type === "tool_image_accepted");
  const phases = events.filter(e => e.type === "tool_call").filter(e => e.callId);
  expect(JSON.stringify(wire)).not.toMatch(/tool_image_accepted|callId/);
  return { wire, records, phases, events, mcp };
}

function pixels(wire: WireMessage[]) {
  return wire.flatMap(m => m.images ?? (Array.isArray(m.content)
    ? m.content.filter(part => part.type === "image_url").map(p => p.image_url!.url.split(",")[1]) : []));
}

test.each(["openai", "ollama"] as const)("%s attributes accepted images exactly once to their calls", async api => {
  const mixed = [task("get_image", { parameters: get.function.arguments }), task("panel_screenshot", {}), view];
  const { wire, mcp, phases, events, records } = await run({
    api, steps: [mixed, [task("queue", { action: "list" })]],
    results: [image(a), image(b), image(c, d), { content: [] }],
  });
  expect(events.at(-1)).toMatchObject({ ok: true });
  expect(mcp[0].arguments).toEqual(get.function.arguments);
  expect(wire.map(pixels)).toEqual([[], [a, b, c, d], [a, b, c, d]]);
  const [first, second] = phases.filter(e => e.phase === "start").map(e => e.callId);
  expect(first).not.toBe(second);
  expect(phases.map(e => e.callId)).toEqual([first, first, second, second]);
  expect(records).toEqual([
    { type: "tool_image_accepted", callId: first, action: "get", images: [{ index: 0, mime: "image/gif", b64: a }] },
    { type: "tool_image_accepted", callId: second, action: "view", images: [
      { index: 0, mime: "image/png", b64: c }, { index: 1, mime: "image/webp", b64: d },
    ] },
  ]);
  expect(events.indexOf(records[0])).toBeGreaterThan(events.indexOf(phases.at(-1)!));
});

test("excludes metadata actions, failed tools, text-only results and media display", async () => {
  const { wire, phases, records } = await run({
    steps: [[task("get_image", { action: "asset_metadata" }), get, view, task("panel_call_tool", { name: "panel_show_media", args: {} })]],
    results: [image(a), { ...image(b), isError: true }, { content: [{ type: "text", text: "filename.gif" }] }, image(c)],
  });
  expect(pixels(wire[1])).toEqual([a, c]);
  expect(phases).toHaveLength(4);
  expect(records).toEqual([]);
});

test("only decoded images retained by the request budget count", async () => {
  vi.stubEnv("COMFYUI_MCP_OLLAMA_MAX_IMAGE_BYTES", String(a.length));
  const { wire, records } = await run({ steps: [[view, get]], results: [image("invalid", a, b), image(c)] });
  expect(pixels(wire[1])).toEqual([a]);
  expect(records).toHaveLength(1);
  expect(records[0].images).toEqual([{ index: 0, mime: "image/gif", b64: a }]);
});

test("Blind toggled after a tool reply prevents delivery at the final wire boundary", async () => {
  const { wire, records } = await run({
    steps: [[get]], results: [image(a)],
    beforeRequest(backend, i) { if (i === 1) backend.deps.isBlind = () => true; },
  });
  expect(wire.map(pixels)).toEqual([[], []]);
  expect(records).toEqual([]);
});

test("media rejected by the endpoint and stripped on retry never gets a preview", async () => {
  const { wire, records, events } = await run({
    steps: [[view], new Response("unsupported media", { status: 415 })], results: [image(a, b)],
  });
  expect(events.at(-1)).toMatchObject({ ok: true });
  expect(wire.map(pixels)).toEqual([[], [a, b], []]);
  expect(records).toEqual([]);
});

test("overflow retry uses only the surviving image from the final request", async () => {
  const { wire, records, events } = await run({
    steps: [[get, view], new Response("context length exceeded", { status: 400 })], results: [image(a), image(b)],
    beforeRequest(backend, i) {
      if (i === 2) {
        backend.history.at(-1)!.images.shift();
        backend.history.at(-1)!.imageMimes.shift();
      }
    },
  });
  expect(events.at(-1)).toMatchObject({ ok: true });
  expect(wire.map(pixels)).toEqual([[], [a, b], [b]]);
  expect(records.map(e => e.action)).toEqual(["view"]);
  expect(records[0].images).toEqual([{ index: 0, mime: "image/jpeg", b64: b }]);
});

test("a rejected streamed request cannot mint a receipt from its tool response", async () => {
  const { wire, records, events } = await run({
    steps: [[get], new Response('data: {"error":{"message":"failed"}}\n\n')], results: [image(a)],
  });
  expect(events.at(-1)).toMatchObject({ ok: false });
  expect(wire.map(pixels)).toEqual([[], [a]]);
  expect(records).toEqual([]);
});

test("an empty HTTP 200 requires evidence from the backend retry", async () => {
  const { wire, records, events } = await run({
    steps: [[get], new Response("<html>gateway error</html>")], results: [image(a)],
  });
  expect(wire.map(pixels)).toEqual([[], [a], [a]]);
  expect(records).toHaveLength(1);
  expect(records[0].streamId).toBeTruthy();
  expect(events.indexOf(records[0])).toBeGreaterThan(events.findIndex(e => e.type === "stream_end"));
});

test("an interrupt before the response prevents a late preview even if the provider ignores it", async () => {
  const { wire, records } = await run({
    steps: [[view]], results: [image(b)],
    beforeRequest(backend, i) { if (i === 1) backend.turnAbort.abort(); },
  });
  expect(wire.map(pixels)).toEqual([[], [b]]);
  expect(records).toEqual([]);
});

test("identical media from different calls cannot be attributed after ambiguous filtering", async () => {
  const msg = { role: "user" };
  const batch = new ToolImageBatch(1024);
  await batch.add(1, a);
  await batch.add(2, a);
  const receipt = new ToolImageDelivery(msg, batch, [{ callId: "one", action: "get" }, { callId: "two", action: "get" }]);
  receipt.capture([msg], [{ role: "user", images: [a, a] }], false);
  expect(receipt.accepted).toHaveLength(2);
  receipt.capture([msg], [{ role: "user", images: [a] }], false);
  expect(receipt.accepted).toEqual([]);
  receipt.capture([{ ...msg }], [{ role: "user", images: [a, a] }], false);
  expect(receipt.accepted).toEqual([]);
});

const call = { callId: "tool-1", action: "view", turn: 3 } as const;
const start = { ...call, type: "tool_call", name: "get_image", phase: "start" } as const;
const end = { ...start, phase: "end", detail: { isError: false } } as const;
const raster = { index: 0, mime: "image/gif", b64: a };
const accepted = {
  ...call, type: "tool_image_accepted" as const, streamId: "stream", images: [{ ...raster, extra: "do not expose" }],
};

function fixture() {
  const state = { tab: "workflow-A", key: "A", socket: {}, blind: false, viewer: false, headless: false };
  const push = vi.fn((_frame: Record<string, unknown>, _tab?: string) => 1);
  const bridge = {
    tabSocketKey: () => state.socket, isHeadless: () => state.headless,
    isAttachedViewerTab: () => state.viewer, liveTabIdFor: () => state.tab, push,
  };
  const user = (mid: string) => ({ previewOrigin: previewOrigin(bridge, "workflow-A", mid, () => state.key, () => state.blind) });
  const invoke = startPreviewTurn([user("m1")], state.key, 3)!;
  return { state, push, user, invoke };
}

test("one preview per accepted call, delivered to the originating socket with public fields only", () => {
  const { state, push, invoke } = fixture();
  invoke(start, "s1");
  invoke(end, "s1");
  expect(push).not.toHaveBeenCalled();
  state.tab = "same-socket-new-tab-id";
  invoke(accepted, "s1");
  invoke(accepted, "s1");
  expect(push).toHaveBeenCalledExactlyOnceWith({
    type: "tool_image_preview", session_id: "s1", mid: "m1", call_id: "tool-1",
    turn_id: expect.stringMatching(/^[a-f0-9-]{36}$/), stream_id: "stream", action: "view", images: [raster],
  }, state.tab);
});

test("no cross-session, stale, pending, failed or mixed-turn delivery", () => {
  const { invoke, push, user, state } = fixture();
  invoke(accepted, "s1");
  invoke(start, "s1");
  invoke(accepted, "s1");
  invoke({ ...end, detail: { isError: true } }, "s1");
  invoke(accepted, "s1");
  invoke(start, "s1");
  invoke(end, "s1");
  invoke(accepted, "s2");
  invoke({ ...accepted, turn: 2 }, "s1");
  invoke({ ...accepted, callId: "other" }, "s1");
  invoke({ ...accepted, action: "get" }, "s1");
  invoke({ ...accepted, images: [{ ...raster, mime: "image/svg+xml" }] }, "s1");
  expect(push).not.toHaveBeenCalled();
  const first = user("m1");
  state.socket = {};
  expect(startPreviewTurn([first, user("m2")], "A", 3)).toBeUndefined();
  expect(startPreviewTurn([first, {}], "A", 3)).toBeUndefined();
  expect(startPreviewTurn([user("m1")], "B", 3)).toBeUndefined();
});

test("blind mode, a replaced socket, backend switch or a detached origin revoke delivery", () => {
  for (const patch of [{ blind: true }, { socket: {} }, { key: "B" }, { tab: undefined }, { viewer: true }, { headless: true }]) {
    const { invoke, push, state } = fixture();
    invoke(start, "s1");
    invoke(end, "s1");
    Object.assign(state, patch);
    invoke(accepted, "s1");
    expect(push).not.toHaveBeenCalled();
  }
});
