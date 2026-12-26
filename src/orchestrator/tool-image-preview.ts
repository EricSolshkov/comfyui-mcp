import { randomUUID } from "node:crypto";
import type { UiBridge } from "../services/ui-bridge.js";
import type { AgentEvent } from "./agent-backend.js";
import { INLINE_IMAGE_LIMIT, type InlineImage, type ToolImageBatch } from "./inline-vision.js";
import { readToolCall } from "./render-observation.js";

export interface ImageCall {
  callId: string;
  action: "get" | "view";
}

export interface AcceptedImages extends ImageCall {
  type: "tool_image_accepted";
  streamId?: string;
  images: Array<InlineImage & { index: number }>;
}

// Some providers omit their call IDs or recycle call_0 on the next round.
// Keep our IDs private to the tool activity and its matching UI record.
export function imageCall(name: string, args: unknown): ImageCall | undefined {
  const call = readToolCall(name, args);
  const action = call?.args.action;
  if (call?.name === "get_image" && (action === "get" || action === "view")) {
    return { callId: randomUUID(), action };
  }
}

/** Track a single tool round through compaction, Blind filtering and retries. */
export class ToolImageDelivery {
  private readonly items: Array<{ image: InlineImage; call?: ImageCall }>;
  accepted: AcceptedImages[] = [];

  constructor(
    private readonly message: object,
    batch: ToolImageBatch,
    calls: ImageCall[],
  ) {
    this.items = batch.images.map((image, i) => ({ image, call: calls[batch.sources[i] - 1] }));
  }

  // Re-evaluate on each attempt using the actual final wire payload. A tool
  // returning bytes, or a rejected request carrying them, proves nothing.
  capture(history: object[], wire: Record<string, unknown>[], openai: boolean): void {
    this.accepted = [];
    const msg = wire[history.indexOf(this.message)];
    if (msg?.role !== "user") return;
    const sent = openai && Array.isArray(msg.content)
      ? msg.content.filter(p => p.type === "image_url").map(p => p.image_url?.url)
      : msg.images;
    if (!Array.isArray(sent) || !sent.length) return;
    // Batches are bounded by INLINE_IMAGE_COUNT. If duplicate bytes survive
    // only partly we cannot identify their source call, so omit that group.
    const keys = this.items.map(({image}) => openai ? "data:" + image.mime + ";base64," + image.b64 : image.b64);
    const grouped = new Map<string, AcceptedImages>();
    for (const [i, {image, call}] of this.items.entries()) {
      if (!call || keys.filter(k => k === keys[i]).length !== sent.filter(k => k === keys[i]).length) continue;
      let entry = grouped.get(call.callId);
      if (!entry) {
        entry = {type:"tool_image_accepted", ...call, images:[]};
        grouped.set(call.callId, entry);
      }
      entry.images.push({index:entry.images.length, mime:image.mime, b64:image.b64});
    }
    this.accepted = [...grouped.values()];
  }
}

type PreviewBridge = Pick<UiBridge, "isHeadless" | "isAttachedViewerTab" | "tabSocketKey" | "liveTabIdFor" | "push">;
export type PreviewOrigin = () => {
  mid: string;
  key: string;
  socket: object;
  send: (frame: Record<string, unknown>) => void;
};

const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512;

// Captured on the original queue item only. A closure cannot enter the model
// channel, persisted transcripts, or the conversation-wide broadcast queue.
export function previewOrigin(
  bridge: PreviewBridge, tab: string, mid: string | undefined,
  agentKeyFor: (tab: string) => string, blind: () => boolean,
): PreviewOrigin | undefined {
  if (!validId(mid) || !validId(tab) || bridge.isHeadless(tab) || bridge.isAttachedViewerTab(tab)) return;
  const socket = bridge.tabSocketKey(tab);
  if (!socket) return;
  const key = agentKeyFor(tab);
  return () => ({
    mid, key, socket,
    send(frame) {
      const target = bridge.liveTabIdFor(tab);
      if (!target || bridge.tabSocketKey(target) !== socket || agentKeyFor(target) !== key ||
          bridge.isHeadless(target) || bridge.isAttachedViewerTab(target) || blind()) return;
      bridge.push(frame, target);
    },
  });
}

const MAX_PREVIEW_BATCH = 30 * 1024 * 1024;
const PREVIEW_FORMATS = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function previewImages(images: AcceptedImages["images"]): AcceptedImages["images"] {
  const seen = new Set<number>();
  const result: AcceptedImages["images"] = [];
  let bytes = 0;
  for (const {index, mime, b64} of images) {
    if (!Number.isSafeInteger(index) || index < 0 || seen.has(index) || !PREVIEW_FORMATS.has(mime) ||
        !b64 || b64.length > Math.ceil(INLINE_IMAGE_LIMIT / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) continue;
    const size = Buffer.byteLength(b64, "base64");
    if (size > INLINE_IMAGE_LIMIT || bytes + size > MAX_PREVIEW_BATCH) continue;
    seen.add(index);
    bytes += size;
    result.push({index, mime, b64});
  }
  return result;
}

export type PreviewTurn = (
  event: Extract<AgentEvent, { type: "tool_call" | "tool_image_accepted" }>,
  session: string | null,
) => void;

export function startPreviewTurn(
  batch: { previewOrigin?: PreviewOrigin }[], key: string, marker: number,
): PreviewTurn | undefined {
  const origins = batch.map(item => item.previewOrigin?.());
  const owner = origins.at(-1);
  // A batch containing messages from multiple sockets has no single owner.
  if (!owner || origins.some(o => o?.socket !== owner.socket || o?.key !== key)) return;
  const turn_id = randomUUID();
  const calls = new Map<string, {session: string; action: string; done: boolean}>();
  return (ev, session_id) => {
    if (ev.turn !== marker || !validId(session_id) || !validId(ev.callId) ||
        (ev.action !== "get" && ev.action !== "view")) return;
    const call_id = ev.callId;
    if (ev.type === "tool_call" && ev.phase === "start") {
      calls.set(call_id, {session:session_id, action:ev.action, done:false});
      return;
    }
    const call = calls.get(call_id);
    if (!call || call.session !== session_id || call.action !== ev.action) return;
    if (ev.type === "tool_call") {
      if ((ev.detail as {isError?: boolean} | undefined)?.isError !== false) calls.delete(call_id);
      else call.done = true;
      return;
    }
    if (!call.done) return;
    calls.delete(call_id);
    try {
      const images = previewImages(ev.images);
      if (images.length) owner.send({type:"tool_image_preview", session_id, mid:owner.mid,
        turn_id, call_id, action:call.action, ...(validId(ev.streamId) ? {stream_id:ev.streamId} : {}), images});
    } catch {
      // A UI failure must never retry an accepted model request.
    }
  };
}
