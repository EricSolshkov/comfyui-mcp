import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { getHistory, getQueueVerified, type HistoryEntry } from "../comfyui/client.js";
import { getComfyuiTargetGeneration, onComfyuiTargetChanged } from "../config.js";
import { extractExecutionError } from "../services/job-history.js";
import type { CompletionStatus } from "../services/queue-monitor.js";
import { completionStatusFromHistoryEntry } from "./run-completion-watchdog.js";

// getHistory interpolates the ID into /history/<id>. A blank ID requests all
// history, so validate the entire batch before the first queue or history read.
export const waitSchema = z.object({
  prompt_ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/))
    .min(1).max(100).describe("Exact prompt IDs to wait for."),
  timeout_s: z.number().int().min(1).max(240).optional()
    .describe("Overall wait in seconds (default 30). Stay within your transport timeout."),
}).strict();

type LiveState = "pending" | "running";
interface Job {
  prompt_id: string;
  state: LiveState | CompletionStatus | "unknown";
  error?: string;
}

interface WaitOptions {
  signal?: AbortSignal;
  queue?: typeof getQueueVerified;
  history?: typeof getHistory;
  generation?: typeof getComfyuiTargetGeneration;
  subscribe?: typeof onComfyuiTargetChanged;
  delay?: typeof sleep;
}

// Exception messages can echo the entire input or embedded media. Return only
// diagnostic identifiers. Full details are available on demand via get_history.
function briefError(entry: HistoryEntry): string {
  const error = extractExecutionError(entry);
  const type = error?.is_oom ? "Out of memory" :
    error?.exception_type && /^[\w.]{1,80}$/.test(error.exception_type) ? error.exception_type : "Execution failed";
  return error?.node_id && /^[\d:]{1,64}$/.test(error.node_id) ? type + " (node " + error.node_id + ")" : type;
}

/** One bounded, read-only request. Owns no render, ticket or QueueMonitor subscription. */
export async function waitForPrompts(args: unknown, {
  signal: caller, queue = getQueueVerified, history = getHistory,
  generation = getComfyuiTargetGeneration, subscribe = onComfyuiTargetChanged,
  delay = sleep,
}: WaitOptions = {}): Promise<{ jobs: Job[]; all_terminal: boolean; timed_out: boolean }> {
  const parsed = waitSchema.safeParse(args);
  if (!parsed.success) throw new TypeError("Expected 1–100 prompt_ids and optional integer timeout_s from 1 to 240.");
  const { prompt_ids, timeout_s = 30 } = parsed.data;
  caller?.throwIfAborted();
  const jobs: Job[] = [...new Set(prompt_ids)].map(prompt_id => ({ prompt_id, state: "unknown" }));
  const pending = new Map(jobs.map(job => [job.prompt_id, job]));
  const retry = new Map<string, { ms: number; at: number }>();
  const target = generation();
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  const changed = () => controller.abort(new Error("ComfyUI target changed while waiting. Check the original instance."));
  const expired = new Error("Wait timed out.");
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const unsubscribe = subscribe(changed);
  const timer = setTimeout(() => controller.abort(expired), timeout_s * 1000);
  function check() {
    if (generation() !== target) changed();
    signal.throwIfAborted();
  }

  async function poll() {
    let failures = 0;
    while (pending.size) {
      check();
      let snapshot;
      try {
        snapshot = await queue(signal);
      } catch {
        check();
        if (++failures >= 3) throw new Error("Could not read the ComfyUI queue. Check the original prompt IDs.");
        await delay(1000, undefined, { signal });
        continue;
      }
      check();
      // A single queue read covers all active jobs. Exact history lookups for
      // other IDs may need to wait for a delayed commit.
      const live = new Map<string, LiveState>();
      for (const item of snapshot.queue_pending) live.set(item[1], "pending");
      for (const item of snapshot.queue_running) live.set(item[1], "running");
      const lookup: string[] = [];
      for (const [id, job] of pending) {
        job.state = live.get(id) ?? "unknown";
        if (live.has(id)) retry.delete(id);
        else if ((retry.get(id)?.at ?? 0) <= performance.now()) lookup.push(id);
      }
      let failed = false;
      async function worker() {
        // Back off together on transport errors to avoid flooding the service.
        while (lookup.length && !failed) {
          check();
          const id = lookup.shift()!;
          let records;
          try {
            records = await history(id, { signal });
          } catch {
            check();
            failed = true;
            continue;
          }
          check();
          const entry = records && Object.hasOwn(records, id) ? records[id] : undefined;
          const state = entry?.status?.status_str === "interrupted" ? "interrupted" : completionStatusFromHistoryEntry(entry);
          if (!entry || !state) {
            const ms = Math.min((retry.get(id)?.ms ?? 500) * 2, 8000);
            retry.set(id, { ms, at: performance.now() + ms });
            continue;
          }
          const job = pending.get(id)!;
          job.state = state;
          if (state === "error") job.error = briefError(entry);
          pending.delete(id);
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, lookup.length) }, worker));
      check();
      failures = failed ? failures + 1 : 0;
      if (failures >= 3) throw new Error("Could not read ComfyUI history. Check the original prompt IDs.");
      if (pending.size) await delay(1000, undefined, { signal });
    }
  }

  try {
    // A relay or response body can outlive its abort signal. Bound the whole
    // batch independently and fence late results before touching the jobs.
    await Promise.race([poll(), stopped]);
    check();
  } catch (error) {
    caller?.throwIfAborted();
    if (signal.reason !== expired) throw signal.reason ?? error;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    controller.abort();
  }
  return { jobs, all_terminal: pending.size === 0, timed_out: pending.size > 0 };
}
