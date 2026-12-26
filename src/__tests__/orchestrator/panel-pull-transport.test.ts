import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { getQueueVerified } from "../../comfyui/client.js";
import { startPanelMcpHttpServer } from "../../orchestrator/panel-mcp-http.js";
import { createPanelMcpServer } from "../../orchestrator/panel-tools.js";

// MCP transport and tool dispatch are real. Stop the wait at the ComfyUI client
// boundary so this suite cannot read or modify the operator's queue.
vi.mock("../../comfyui/client.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../comfyui/client.js")>(),
  getQueueVerified: vi.fn(),
}));
afterEach(() => { vi.mocked(getQueueVerified).mockReset(); });

const tab = "tmp:media";
const image = { source: { filename: "probe.png", type: "output" } };
const audio = { filename: "probe.MP3" };
const video = { source: { filename: "probe.webm" } };

function fixture() {
  const sent: string[][] = [];
  const bridge = {
    tabs: () => [{ tab_id: tab }],
    canReach: () => true,
    async send({ cmd, items }: { cmd: string; items: { filename: string }[] }) {
      expect(cmd).toBe("show_media");
      sent.push(items.map(item => item.filename));
      return { count: items.length, painted: items.length, unrenderable: [] };
    },
  } as unknown as Parameters<typeof startPanelMcpHttpServer>[0];
  return { bridge, sent };
}

function tool(compact: boolean, name: string, args: Record<string, unknown>) {
  return compact ? { name: "call_tool", arguments: { name, args } } : { name, arguments: args };
}

async function checkMedia(client: Client, compact: boolean, restricted: boolean) {
  const show = (...items: unknown[]) => client.callTool(tool(compact, "panel_show_media", { items }));
  if (restricted) {
    for (const batch of [
      [image], [{ filename: "no-extension" }], [{ filename: "x.png?foo.mp3" }],
      [{ filename: "x.jpg#frame.mp4" }], [{ filename: "x.unknown" }], [video, image],
      [{ path: "Z:/never-read.mp4", stage: true }, { filename: "x.GIF" }],
      [{ source: { path: "Z:/before-staging.png", stage: true } }],
    ]) {
      const result = await show(...batch);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toMatch(/only displays audio and video.*get_image/);
    }
  } else {
    expect((await show(image)).isError).toBeFalsy();
  }
  expect((await show(video, audio)).isError).toBeFalsy();
}

it.each([false, true])("display policy is per connection, with identical tool catalogs (compact=%s)", async compact => {
  const { bridge, sent } = fixture();
  const server = await startPanelMcpHttpServer(
    bridge, 0, "127.0.0.1", undefined, undefined, undefined, undefined, () => compact,
  );
  const clients: Client[] = [];
  try {
    const urls = [server.urlFor(tab), server.urlFor(tab) + "?display=audio-video"];
    const catalogs = [];
    for (const [i, url] of urls.entries()) {
      const client = new Client({ name: "media-test", version: "1" });
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(url));
      await client.connect(transport);
      catalogs.push((await client.listTools()).tools);
      await checkMedia(client, compact, i === 1);
      // Using a session ID at the other display URL must fail.
      expect(transport.sessionId).toBeTruthy();
      const response = await fetch(urls[1 - i], {
        method: "POST",
        headers: { "Mcp-Session-Id": transport.sessionId!, "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(404);
      await response.text();
    }
    expect(catalogs[0]).toEqual(catalogs[1]);
    expect(sent).toEqual([["probe.png"], ["probe.webm", "probe.MP3"], ["probe.webm", "probe.MP3"]]);
  } finally {
    await Promise.allSettled(clients.map(client => client.close()));
    await server.stop();
  }
});

it("retains the SDK display policy after rebinding a tab and creating a fresh transport", async () => {
  const { bridge, sent } = fixture();
  const sdk = createPanelMcpServer(bridge, tab, undefined, undefined, undefined, "audio-video");
  sdk.rebindTab!("tmp:rebound");
  for (const { instance } of [sdk, sdk.freshTransport!()]) {
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "media-test", version: "1" });
    try {
      await instance.connect(serverTransport);
      await client.connect(clientTransport);
      await checkMedia(client, false, true);
    } finally {
      await Promise.allSettled([client.close(), instance.close()]);
    }
  }
  expect(sent).toEqual([["probe.webm", "probe.MP3"], ["probe.webm", "probe.MP3"]]);
});

it.each([false, true])("cancelling panel_wait aborts the ComfyUI read (compact=%s)", async compact => {
  const { bridge, sent } = fixture();
  const server = await startPanelMcpHttpServer(
    bridge, 0, "127.0.0.1", undefined, undefined, undefined, undefined, () => compact,
  );
  const client = new Client({ name: "wait-test", version: "1" });
  const cancel = new AbortController();
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.urlFor(tab))));
    const names = (await client.listTools()).tools.map(item => item.name);
    expect(names).toContain(compact ? "call_tool" : "panel_wait");
    const started = Promise.withResolvers<AbortSignal>();
    vi.mocked(getQueueVerified).mockImplementationOnce(signal => {
      started.resolve(signal!);
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    });
    const request = client.callTool(tool(compact, "panel_wait", { prompt_ids: ["mine"] }), undefined, {
      signal: cancel.signal,
    });
    const signal = await Promise.race([started.promise, request.then(result => { throw new Error(JSON.stringify(result)); })]);
    expect(signal.aborted).toBe(false);
    cancel.abort();
    await expect(request).rejects.toThrow(/abort|cancel/i);
    // A local client rejection alone cannot prove cancellation reached the tool.
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    expect(sent).toEqual([]);
  } finally {
    cancel.abort();
    await client.close();
    await server.stop();
  }
});
