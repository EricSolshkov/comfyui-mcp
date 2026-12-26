// The queue broadcaster owns the completion drain. Only an explicit read by
// prompt ID should return a job's state to the model.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { buildPanelToolDefs, makePanelToolCtx, type PanelToolCtx } from "../../orchestrator/panel-tools.js";
import { waitSchema } from "../../orchestrator/panel-wait.js";
import { QueueMonitor } from "../../services/queue-monitor.js";

describe("render observation in the orchestrator", () => {
  const src = readFileSync(new URL("../../orchestrator/index.ts", import.meta.url), "utf8");

  it("runs the queue broadcaster without a second consumer for render completions", () => {
    expect(src.match(/QueueMonitor\.drainCompletions\(\)/g)).toHaveLength(1);
    expect(src).toContain("QueueMonitor.poll()");
    expect(src).toContain("queueStatusBroadcaster.tick()");
    expect(src).toContain("buildQueueStatusFrame(QueueMonitor.snapshot())");
    expect(src).not.toMatch(/runCompletionWatchdog|createRunCompletionWatchdog|RunCompletions\.|completionFence/);
  });

  it("preserves downloads, manual messages and answers without unsolicited queue feedback", () => {
    expect(src).toContain("QueueMonitor.setTransitionHandlers(");
    expect(src).toContain("AskAnswers.deliverPending(");
    expect(src).toContain("manager.send(key, m.text, m.opts)");
    expect(src).toContain("reconcileDownloadDoneBatch(");
    expect(src).not.toMatch(/manager\.injectRunError|formatQueueNote|injectedQueueNotes/);
  });
});

type QMPriv = {
  url: string | null;
  stopped: boolean;
  selfQueuedIds: Set<string>;
  lastSelfQueueTs: number | null;
  state: {
    connected: boolean;
    runningPromptId: string | null;
    pendingPromptIds: string[];
    queueRemaining: number;
    lastServerAliveTs: number | null;
    lastFrameTs: number | null;
  };
};
const qm = QueueMonitor as unknown as QMPriv;

function defByName(name: string) {
  const def = buildPanelToolDefs().find((d) => d.name === name);
  if (!def) throw new Error(`tool ${name} not found`);
  return def;
}

function makeCtx(runReply: Record<string, unknown>): PanelToolCtx {
  const bridge = {
    send: async () => ({}),
    push: () => 1,
    canReach: () => true,
  } as unknown as PanelToolCtx["bridge"];
  const ctx = makePanelToolCtx(bridge, "test-tab");
  (ctx as { call: PanelToolCtx["call"] }).call = async () => ({
    content: [{ type: "text", text: JSON.stringify(runReply) }],
  });
  return ctx;
}

function firstText(res: { content?: Array<{ type: string; text?: string }> }): string {
  return res.content?.find((c) => c.type === "text")?.text ?? "";
}

beforeEach(() => {
  qm.url = "http://127.0.0.1:9999";
  qm.stopped = false;
  qm.selfQueuedIds.clear();
  qm.lastSelfQueueTs = null;
  qm.state.connected = true;
  qm.state.runningPromptId = null;
  qm.state.pendingPromptIds = [];
  qm.state.queueRemaining = 0;
  qm.state.lastServerAliveTs = Date.now();
  qm.state.lastFrameTs = Date.now();
});

afterEach(() => {
  qm.selfQueuedIds.clear();
  qm.lastSelfQueueTs = null;
  qm.stopped = true;
  qm.url = null;
});

describe("panel_run offers explicit inspection", () => {
  it.each([
    { reply: { queued: true, prompt_id: "p-1789" }, ids: ["p-1789"] },
    { reply: { queued: true, prompt_id: "p-a", prompt_ids: ["p-a", "p-b"] }, ids: ["p-a", "p-b"] },
  ])("gives panel_wait the exact accepted IDs: $ids", async ({ reply, ids }) => {
    const text = firstText(await defByName("panel_run").handler({}, makeCtx(reply)));
    expect(text).toContain("No automatic notification");
    expect(text).not.toMatch(/Just end your turn now and wait|\[FALLBACK\]/);
    expect(text).toContain("get_history by prompt_id");
    const suggested = text.match(/call panel_wait with prompt_ids (\[[^\]]*\])/);
    expect(suggested).toBeTruthy();
    const args = waitSchema.parse({ prompt_ids: JSON.parse(suggested![1]) });
    expect(args.prompt_ids).toEqual(ids);
  });

  it("offers no invented wait target when the prompt ID is missing", async () => {
    const text = firstText(await defByName("panel_run").handler({}, makeCtx({ queued: true })));
    expect(text).toContain("No prompt id returned");
    expect(text).toContain("Check queue or history before retrying");
    expect(text).not.toContain("call panel_wait");
    expect(waitSchema.safeParse({ prompt_ids: [] }).success).toBe(false);
  });
});
