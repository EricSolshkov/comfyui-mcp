import { buildCompletionReceipt, type CompletionReceipt } from "./completion-receipt.js";

/** Older panels retry until the bridge acknowledges receipt. Consume even
 *  malformed or unkeyed render events here so none can become a model turn. */
export function consumeRenderEvent(
  event: { kind?: string; prompt_id?: string; completion_key?: string },
  acknowledge: (receipt: CompletionReceipt) => void,
): boolean {
  if (event.kind !== "executed" && event.kind !== "run_error") return false;
  const receipt = buildCompletionReceipt(event.prompt_id, event.completion_key, true);
  if (receipt) acknowledge(receipt);
  return true;
}

// The agent controls when to examine a run, independently of the queue UI.
export const SUBMISSION_GUIDANCE =
  'No render event will start another turn. Ignore references to a completion notification or run-finished event in tool descriptions and results. ' +
  'If the request only calls for submission, report the queued IDs and finish.';

export const OBSERVATION_GUIDANCE =
  'panel_run submits work. ' + SUBMISSION_GUIDANCE +
  ' When the task requires the outcome, use panel_wait with prompt_ids from the submission. A timeout leaves jobs running. Never resubmit on timeout. ' +
  'Use get_history(action:"list", prompt_id) for exact outputs or action:"diagnose" for failure details. ' +
  'Inspect pixels with get_image(action:"get", filename, subfolder, type) or get_image(action:"view", asset_id) only when needed. ' +
  'Report visual findings only for images you actually received.';

export const DISPLAY_GUIDANCE =
  'Use panel_show_media only for explicitly requested audio or video playback. For images, use get_image when you need to inspect them. ' +
  'The panel handles confirmed image previews itself.';

type Args = Record<string, unknown>;

function parsed(input: unknown): Args | undefined {
  const obj = typeof input === "string" ? JSON.parse(input) : input;
  if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Args;
}

export function readToolCall(name: string, raw: unknown): { name: string; args: Args } | undefined {
  try {
    let args = parsed(raw);
    if (!args) return;
    if (name === "call_tool" || name === "panel_call_tool") {
      const inner = args.name ?? args.tool_name ?? (name === "panel_call_tool" ? args.tool : undefined);
      if (typeof inner !== "string") return;
      name = inner;
      args = parsed(args.args ?? args.arguments ?? args.parameters);
    } else if (Object.keys(args).length === 1 && args.parameters && typeof args.parameters === "object") {
      // Direct calls can have a sole object-valued parameters wrapper.
      args = parsed(args.parameters);
    }
    if (args) return { name, args };
  } catch {
    // Leave malformed arguments to the dispatcher.
  }
}

// Preserve the per-turn loop breaker and never exempt mutating actions.
export function refreshPullRead(
  name: string,
  raw: unknown,
  prior: {result?: string; isError?: boolean} | undefined,
  repeats: number,
): boolean {
  if (!prior || repeats >= 4 || prior.isError) return false;
  const read = readToolCall(name, raw);
  if (!read) return false;
  if (name === "panel_call_tool" && read.name !== "panel_wait") return false;
  if (name === "call_tool" && read.name !== "queue" && read.name !== "get_history") return false;
  const {action, prompt_ids} = read.args;
  if (read.name === "queue") return action === "list" || action === "status";
  if (read.name === "get_history") return action === "list" || action === "diagnose";
  if (read.name !== "panel_wait" || !Array.isArray(prompt_ids) || !prior.result) return false;
  try {
    const last = parsed(prior.result);
    return last?.timed_out === true && last.all_terminal === false && Array.isArray(last.jobs) &&
      last.jobs.some((job) => prompt_ids.includes(job?.prompt_id) &&
        ["pending", "running", "unknown"].includes(job?.state));
  } catch {
    return false;
  }
}
