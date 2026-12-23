import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { DELEGATE } from "../definitions.ts";
import { createChild } from "../session.ts";

const apis = ["anthropic-messages", "openai-completions", "openai-responses"] as const;
type Api = (typeof apis)[number];

const responseEvents = (api: Api) => {
  const text = "Offline fixture response";
  if (api === "anthropic-messages") {
    return [
      {
        type: "message_start",
        message: {
          id: "msg",
          type: "message",
          role: "assistant",
          model: "fixture",
          content: [],
          usage: { input_tokens: 600, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
  }
  if (api === "openai-completions") {
    return [
      {
        id: "chat",
        object: "chat.completion.chunk",
        model: "fixture",
        choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
      },
      {
        id: "chat",
        object: "chat.completion.chunk",
        model: "fixture",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 600, completion_tokens: 4, total_tokens: 604 },
      },
    ];
  }
  const item = {
    id: "item",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  return [
    { type: "response.created", response: { id: "resp", status: "in_progress", model: "fixture", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      item_id: "item",
      part: { type: "output_text", text: "", annotations: [] },
    },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "item", delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp",
        status: "completed",
        model: "fixture",
        output: [item],
        usage: { input_tokens: 600, output_tokens: 4, total_tokens: 604 },
      },
    },
  ];
};

for (const api of apis) {
  test(`native ${api} prompts and Pi compaction bypass global transports`, { timeout: 15_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "pi-subagent-transport-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const offline = process.env.PI_OFFLINE;
    process.env.PI_OFFLINE = "1";
    t.after(() => {
      if (offline === undefined) delete process.env.PI_OFFLINE;
      else process.env.PI_OFFLINE = offline;
    });
    let interceptedFetches = 0;
    let interceptedSockets = 0;
    const interceptedFetch = t.mock.method(globalThis, "fetch", async () => {
      interceptedFetches++;
      throw new Error("process-global fetch interceptor");
    });
    const interceptedSocket = t.mock.method(
      globalThis,
      "WebSocket",
      new Proxy(globalThis.WebSocket, {
        construct() {
          interceptedSockets++;
          throw new Error("process-global WebSocket interceptor");
        },
      }),
    );
    const bodies: Record<string, unknown>[] = [];
    const paths: string[] = [];
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      paths.push(request.url ?? "");
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of responseEvents(api)) {
        if ("type" in event) response.write(`event: ${event.type}\n`);
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      if (api === "openai-completions") response.write("data: [DONE]\n\n");
      response.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const model: Model<Api> = {
      id: "fixture",
      name: "Offline fixture",
      api,
      provider: "subagent-transport-test",
      baseUrl: `http://127.0.0.1:${address.port}`,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 100_000,
      maxTokens: 512,
    };
    writeFileSync(
      join(dir, "models.json"),
      JSON.stringify({
        providers: {
          [model.provider]: {
            api,
            baseUrl: model.baseUrl,
            apiKey: "offline-not-a-credential",
            models: [model],
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        compaction: { enabled: true, reserveTokens: 256, keepRecentTokens: 128 },
        retry: { enabled: false },
      }),
    );
    const sessions: AgentSession[] = [];
    const bind = AgentSession.prototype.bindExtensions;
    t.mock.method(AgentSession.prototype, "bindExtensions", async function (this: AgentSession, ...args: Parameters<typeof bind>) {
      sessions.push(this);
      return bind.apply(this, args);
    });
    const options: (SimpleStreamOptions | undefined)[] = [];
    const stream = ModelRuntime.prototype.streamSimple;
    t.mock.method(ModelRuntime.prototype, "streamSimple", function (this: ModelRuntime, ...args: Parameters<typeof stream>) {
      options.push(args[2]);
      return stream.apply(this, args);
    });
    const child = await createChild(
      {
        context: {
          cwd: dir,
          isProjectTrusted: () => true,
          model,
          modelRegistry: { getAll: () => [model] },
          thinkingLevel: "off",
          sessionManager: { getSessionFile: () => undefined },
        },
        run: { id: "transport-test", cwd: dir, label: "offline", definition: DELEGATE.name, depth: 1, background: false, task: "task" },
        definition: DELEGATE,
        signal: new AbortController().signal,
        ask: async () => "offline answer",
      },
      {
        piAgentDir: dir,
        transcripts: "memory",
        controls: () => () => {},
        mcp: { loadConfig: () => ({ servers: [], errors: [] }) },
      },
    );
    t.after(() => child.dispose());
    const session = sessions[0];
    assert.ok(session);
    assert.equal(session.settingsManager.getCompactionSettings(model).enabled, true);
    const tools = session.getAllTools().map(tool => tool.name);
    assert.ok(!tools.some(name => ["compress", "decompress", "search_context", "acp_status", "acp_cache"].includes(name)));
    // Conflicting caller options cannot put child requests back on process-global transports.
    const childStream = session.agent.streamFunction;
    session.agent.streamFunction = (model, context, options) =>
      childStream(model, context, { ...options, fetch: globalThis.fetch, transport: "websocket" });
    for (const prompt of ["Earlier history. ".repeat(200), "Continue with the next step. ".repeat(200)]) {
      assert.equal(await child.prompt(prompt, () => {}, new AbortController().signal), "Offline fixture response");
    }
    session.agent.streamFunction = childStream;
    const summary = await session.compact();
    assert.match(summary.summary, /Offline fixture response/);
    assert.ok(session.sessionManager.getBranch().some(entry => entry.type === "compaction"));
    assert.equal(await child.prompt("Continue after compaction.", () => {}, new AbortController().signal), "Offline fixture response");
    assert.ok(bodies.length >= 4, "prompts and compaction all reach the loopback upstream");
    assert.ok(bodies.every(body => body.stream === true && body.model === model.id));
    assert.ok(
      paths.every(
        path =>
          new URL(path, model.baseUrl).pathname ===
          (api === "anthropic-messages" ? "/v1/messages" : api === "openai-completions" ? "/chat/completions" : "/responses"),
      ),
    );
    assert.ok(options.length >= 4);
    assert.ok(
      options.every(option => option?.apiKey === undefined),
      "prompts and compaction leave credential resolution to the child model runtime",
    );
    assert.ok(
      options.every(option => option?.transport === "sse" && typeof option.fetch === "function" && option.fetch !== interceptedFetch),
    );
    assert.equal(interceptedFetches, 0);
    assert.equal(interceptedSockets, 0);
    assert.equal(globalThis.fetch, interceptedFetch);
    assert.equal(globalThis.WebSocket, interceptedSocket);
    await assert.rejects(globalThis.fetch("http://parent.invalid"), /process-global fetch interceptor/);
    assert.equal(interceptedFetches, 1, "parent/global routing remains intercepted");
  });
}
