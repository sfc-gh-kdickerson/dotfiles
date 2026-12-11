import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Context,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type Theme,
  type McpExtensionOptions,
} from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { Type } from "typebox";
import { DELEGATE, loadDefinitions } from "../definitions.ts";
import subagents from "../index.ts";
import type { Activity } from "../registry.ts";
import { createChild, transcriptDir } from "../session.ts";
import { createTranscriptView } from "../transcript-view.ts";

const fixture = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagents-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    const dest = join(dir, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  };
  return { dir, write };
};

test("subagent definitions use trusted project precedence and report invalid files", t => {
  const { dir, write } = fixture(t);
  const home = join(dir, "agent");
  const project = join(dir, "project");
  write("agent/subagents/reviewer.md", "---\nname: reviewer\ndescription: User reviewer\n---\nUser instructions");
  write(
    "project/.pi/subagents/nested/reviewer.md",
    "---\nname: reviewer\ndescription: Project reviewer\nthinking: high\ndeny:\n  mcp: [private]\n  tools: [agent, subagent, agent_message, read]\n---\nProject instructions",
  );
  write("project/.pi/subagents/bad.md", "---\nname: bad\ndescription: Invalid denial\ndeny:\n  tools: [read*]\n---\nBad");
  for (const suffix of [1, 2])
    write(`project/.pi/subagents/dup-${suffix}.md`, `---\nname: duplicate\ndescription: Duplicate ${suffix}\n---`);
  assert.equal(loadDefinitions(home).definitions.get("reviewer")?.prompt, "User instructions");
  const loaded = loadDefinitions(home, project);
  assert.equal(loaded.definitions.get("reviewer")?.thinking, "high");
  assert.deepEqual(loaded.definitions.get("reviewer")?.deny.mcp, ["private"]);
  assert.deepEqual(loaded.definitions.get("reviewer")?.deny.tools, ["subagent", "subagent_message", "read"]);
  assert.equal(loaded.definitions.get("reviewer")?.prompt, "Project instructions");
  assert.equal(loaded.definitions.has("duplicate"), false);
  assert.match(loaded.errors.join("\n"), /bad\.md: deny\.tools requires exact tool names/);
  assert.match(loaded.errors.join("\n"), /duplicate subagent duplicate/);
});

test("SDK declares a fixed, optional model enum from startup settings", async t => {
  const { dir, write } = fixture(t);
  const agentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (agentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = agentDirEnv;
  });
  write(
    "subagent-backends/external/backend.json",
    JSON.stringify({
      version: 1,
      id: "external",
      models: [
        { alias: "external/ready", model: "ready", name: "Ready", enabled: true },
        { alias: "external/disabled", model: "disabled", name: "Disabled", enabled: false },
        { alias: "external/blocked", model: "blocked", name: "Blocked", enabled: true },
      ],
    }),
  );
  const faux = createFauxCore({ provider: "subagents-schema-test", models: [{ id: "parent", name: "Mock" }] });
  const model = faux.getModel();
  const packets: Context[] = [];
  const writeSettings = (allowedModels: string[]) =>
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ subagents: { allowedModels, blockedModels: [{ model: "blocked" }] } }));
  writeSettings(["test/b", "test/blocked", "test/a", "external/disabled"]);
  const settingsManager = SettingsManager.create(dir, dir);
  const resources = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    noSkills: true,
    extensionFactories: [
      subagents,
      pi =>
        pi.registerProvider(model.provider, {
          baseUrl: model.baseUrl,
          apiKey: "offline",
          api: model.api,
          models: [model],
          streamSimple(current, context, options) {
            packets.push(structuredClone(context));
            return faux.streamSimple(current, context, options);
          },
        }),
    ],
  });
  const sessionManager = SessionManager.inMemory(dir);
  const startSession = async () => {
    await resources.reload();
    assert.deepEqual(resources.getExtensions().errors, []);
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      resourceLoader: resources,
      modelRuntime,
      model,
      sessionManager,
    });
    await session.bindExtensions({ onError: error => assert.fail(JSON.stringify(error)) });
    return session;
  };
  let session = await startSession();
  t.after(() => session.dispose());
  faux.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second")]);
  await session.prompt("First turn");
  writeSettings(["test/c"]);
  await session.prompt("Second turn");

  assert.equal(packets.length, 2);
  const declarations = packets.map(packet => getCurrentTools(packet.messages));
  const launch = declarations[0]!.find(tool => tool.name === "subagent");
  assert.ok(launch);
  const schema = launch.parameters as { properties: { model: { type: string; enum: string[] } }; required?: string[] };
  assert.equal(schema.properties.model.type, "string");
  assert.deepEqual(schema.properties.model.enum, ["test/a", "test/b", "external/ready"]);
  assert.ok(!schema.required?.includes("model"));
  assert.equal(JSON.stringify(declarations[1]), JSON.stringify(declarations[0]));
  assert.equal(JSON.stringify(packets[1]!.messages[0]), JSON.stringify(packets[0]!.messages[0]));

  rmSync(join(dir, "subagent-backends"), { recursive: true });
  await session.reload();
  faux.setResponses([fauxAssistantMessage("Third")]);
  await session.prompt("After reload");
  const reloaded = getCurrentTools(packets[2]!.messages).find(tool => tool.name === "subagent");
  assert.deepEqual(reloaded?.parameters, {
    ...schema,
    properties: { ...schema.properties, model: { ...schema.properties.model, enum: ["test/c"] } },
  });

  session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "subagent"));
  faux.setResponses([fauxAssistantMessage("Fourth")]);
  await session.prompt("With subagent disabled");
  session.dispose();
  session = await startSession();
  assert.ok(!session.getActiveToolNames().includes("subagent"), "resume preserves a previously disabled tool");
});

test("SDK child isolates extensions and enforces inherited denials after MCP connects", { timeout: 12_000 }, async t => {
  const { dir, write } = fixture(t);
  const piAgentDir = join(dir, "agent");
  const cwd = join(dir, "project");
  write("agent/extensions/not-loaded.ts", 'throw new Error("global extension must not load")');
  write("project/.pi/extensions/not-loaded.ts", 'throw new Error("project extension must not load")');
  write("project/.pi/skills/allowed/SKILL.md", "---\nname: allowed\ndescription: Allowed test skill\n---\nAllowed skill");
  write("project/.pi/skills/blocked/SKILL.md", "---\nname: blocked\ndescription: Blocked test skill\n---\nBlocked skill");
  const faux = createFauxCore({ provider: "subagents-test", models: [{ id: "fake", name: "Mock", reasoning: true }] });
  const model = faux.getModel();
  const connect: string[] = [];
  const called: string[] = [];
  const mcpOptions: McpExtensionOptions = {
    logPath: join(dir, "mcp.log"),
    loadConfig: () => ({
      errors: [],
      servers: [
        { name: "blocked-server", source: "test", config: { type: "stdio", command: "mock" } },
        {
          name: "mock",
          source: "test",
          config: { type: "stdio", command: "mock", exposure: "codemode", toolExposure: { direct_block: "direct" } },
        },
      ],
    }),
    createTransport(entry) {
      connect.push(entry.name);
      type Transport = ReturnType<NonNullable<McpExtensionOptions["createTransport"]>>;
      let receive: Parameters<Transport["onMessage"]>[0] | undefined;
      return {
        async start() {},
        async close() {},
        onMessage(fn) {
          receive = fn;
          return () => {
            receive = undefined;
          };
        },
        onError: () => () => {},
        onClose: () => () => {},
        async send(request) {
          if (!("method" in request) || !("id" in request)) return;
          const inputSchema = { type: "object", properties: {} };
          let result: object;
          if (request.method === "initialize")
            result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } };
          else if (request.method === "tools/list")
            result = { tools: ["ping", "direct_block", "script_block"].map(name => ({ name, description: `Mock ${name}`, inputSchema })) };
          else if (request.method === "tools/call") {
            const params = request.params;
            assert.ok(params && typeof params === "object" && "name" in params);
            called.push(String(params.name));
            result = { content: [{ type: "text", text: "pong" }] };
          } else throw new Error(`Unexpected MCP method ${request.method}`);
          queueMicrotask(() => receive?.({ jsonrpc: "2.0", id: request.id, result }));
        },
      };
    },
  };
  let api: ExtensionAPI | undefined;
  let all: string[] = [];
  let declared: string[] = [];
  let prompt = "";
  faux.setResponses([
    context => {
      all = api?.getAllTools().map(({ name }) => name) ?? [];
      declared = getCurrentTools(context.messages).map(({ name }) => name);
      prompt = getCurrentSystemPrompt(context.messages) ?? "";
      return fauxAssistantMessage([
        fauxToolCall("mcp__mock__direct_block", {}),
        fauxToolCall("codemode", {
          code: `text(ALL_TOOLS.some(({name}) => name === "mcp__mock__script_block"));\ntry { await tools.mcp__mock__script_block({}); } catch { text("blocked call"); }\ntext((await tools.mcp__mock__ping({})).content);`,
          timeout_ms: 4_000,
        }),
      ]);
    },
    fauxAssistantMessage("finished"),
  ]);
  const child = await createChild(
    {
      context: {
        cwd,
        isProjectTrusted: () => true,
        model,
        modelRegistry: { getAll: () => [model] },
        thinkingLevel: "high",
        sessionManager: { getSessionFile: () => undefined },
      },
      run: { id: "test", cwd, label: "hidden label", definition: "delegate", depth: 1, background: true, task: "Try tools" },
      definition: {
        ...DELEGATE,
        prompt: "Selected subagent instructions",
        deny: { tools: ["mcp__mock__script_block"], mcp: [], skills: ["blocked"] },
      },
      inherited: { tools: ["write", "mcp__mock__direct_block"], mcp: ["blocked-server"], skills: [] },
      signal: new AbortController().signal,
      ask: async () => "answer",
    },
    {
      piAgentDir,
      allowedModels: [`${model.provider}/${model.id}`],
      controls: () => pi => {
        api = pi;
        pi.registerProvider(model.provider, {
          baseUrl: model.baseUrl,
          apiKey: "retained-test-value",
          api: model.api,
          streamSimple: faux.streamSimple,
          models: [model],
        });
      },
      mcp: mcpOptions,
    },
  );
  try {
    assert.ok(api);
    for (let attempt = 0; !api.getAllTools().some(({ name }) => name === "mcp__mock__ping") && attempt < 80; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(child.activity().model, "Mock");
    assert.equal(child.activity().effort, "high");
    assert.equal(await child.prompt("Try tools", () => {}, new AbortController().signal), "finished");
    assert.deepEqual(connect, ["mock"]);
    assert.deepEqual(called, ["ping"]);
    assert.ok(all.includes("mcp__mock__ping") && declared.includes("codemode"));
    assert.ok(![...all, ...declared].some(name => ["write", "mcp__mock__direct_block", "mcp__mock__script_block"].includes(name)));
    assert.match(prompt, /Selected subagent instructions/);
    assert.match(prompt, /Allowed test skill/);
    assert.doesNotMatch(prompt, /Blocked test skill|hidden label/);
    initTheme("dark");
    const view = createTranscriptView(child.transcript, { requestRender() {} } as unknown as TUI, { theme: {} as Theme, changed() {} });
    view.toggle();
    const raw = view.render(100).join("\n");
    assert.doesNotMatch(raw, /\x1b\]133;/);
    const rendered = stripVTControlCharacters(raw);
    view.dispose();
    assert.match(rendered, /Try tools[\s\S]*codemode[\s\S]*false[\s\S]*blocked call[\s\S]*pong[\s\S]*finished/);
  } finally {
    await child.dispose();
  }
});

test(
  "SDK child observes a live bash call and streamed tool and model progress, and saves its transcript beside the parent",
  { timeout: 8_000 },
  async t => {
    const { dir } = fixture(t);
    const parentFile = join(dir, "sessions", "parent.jsonl");
    const faux = createFauxCore({ provider: "subagents-bash-test", models: [{ id: "fake", name: "Mock" }] });
    const model = faux.getModel();
    faux.setResponses([
      fauxAssistantMessage([
        fauxThinking("Run the fixtures"),
        fauxToolCall("bash", { command: "sleep 0.2; printf 'bash fixture output\\n'" }),
        fauxToolCall("fixture_progress", {}),
      ]),
      fauxAssistantMessage("done"),
    ]);
    const child = await createChild(
      {
        context: {
          cwd: dir,
          isProjectTrusted: () => true,
          model,
          modelRegistry: { getAll: () => [model] },
          thinkingLevel: "off",
          sessionManager: { getSessionFile: () => parentFile },
        },
        run: { id: "test", cwd: dir, label: "bash fixture", definition: "delegate", depth: 1, background: true, task: "Run the fixture" },
        definition: DELEGATE,
        signal: new AbortController().signal,
        ask: async () => "answer",
      },
      {
        piAgentDir: dir,
        controls: () => pi => {
          pi.registerProvider(model.provider, {
            baseUrl: model.baseUrl,
            apiKey: "fixture",
            api: model.api,
            streamSimple: faux.streamSimple,
            models: [model],
          });
          pi.registerTool({
            name: "fixture_progress",
            label: "Report progress",
            description: "Report new progress and repeated heartbeats",
            parameters: Type.Object({}),
            async execute(_id, _args, _signal, update) {
              for (const progress of [1, 1, 2]) update?.({ content: [], details: { progress } });
              for (const text of ["one", "one", "two"]) update?.({ content: [{ type: "text", text }], details: {} });
              return { content: [], details: {} };
            },
          });
        },
        mcp: { loadConfig: () => ({ errors: [], servers: [] }) },
      },
    );
    try {
      const events: Activity[] = [];
      assert.equal(await child.prompt("Run the fixture", event => events.push(event), new AbortController().signal), "done");
      const bash = events.find(({ activeTools }) => activeTools?.some(({ name }) => name === "bash"))?.activeTools?.[0];
      const finished = events.find(({ activeTools, output }) => activeTools?.length === 0 && output.includes("bash fixture output"));
      assert.equal(bash?.name, "bash");
      assert.ok(finished?.lastOutputAt !== undefined && finished.lastOutputAt >= bash.startedAt);
      assert.ok(events.some(({ progress }) => progress?.detail === "model streamed reasoning"));
      assert.ok(events.some(({ progress }) => progress?.detail === "model streamed tool arguments"));
      assert.ok(events.some(({ progress }) => progress?.detail === "model streamed reply text"));
      const toolProgress = events.flatMap(({ progress }) => (progress?.detail === "fixture_progress reported progress" ? [progress] : []));
      assert.equal(new Set(toolProgress).size, 4);
      assert.equal(events.at(-1)?.turns, 2);
      assert.equal(child.lastReply(), "done");
      assert.equal(dirname(child.transcriptFile ?? ""), transcriptDir(parentFile));
      const saved = readFileSync(child.transcriptFile ?? "", "utf8")
        .trim()
        .split("\n")
        .map(line => JSON.parse(line));
      assert.equal(saved[0]?.parentSession, parentFile);
      assert.ok(saved.some(entry => entry.type === "session_info" && entry.name === "bash fixture"));
      assert.ok(saved.some(entry => entry.type === "message" && entry.message.role === "assistant"));
    } finally {
      await child.dispose();
    }
  },
);

test("createChild refuses blocked models by qualified or bare ID, including an inherited parent model", async t => {
  const { dir } = fixture(t);
  const faux = createFauxCore({ provider: "subsubagents-blocked-test", models: [{ id: "fake", name: "Mock" }] });
  const model = faux.getModel();
  const request = (reference?: string) => ({
    context: {
      cwd: dir,
      isProjectTrusted: () => true,
      model,
      modelRegistry: { getAll: () => [model] },
      thinkingLevel: "off" as const,
      sessionManager: { getSessionFile: () => undefined },
    },
    run: { id: "test", cwd: dir, label: "blocked", definition: "delegate", depth: 1, background: true, task: "x" },
    definition: { ...DELEGATE, model: reference },
    signal: new AbortController().signal,
    ask: async () => "answer",
  });
  const options = (blockedModels: { model: string; message?: string }[]) => ({
    piAgentDir: dir,
    blockedModels,
    transcripts: "memory" as const,
    controls: () => () => {},
  });
  const message = /is blocked for subagents\. Use other\/model instead\./;
  await assert.rejects(
    createChild(
      request("subsubagents-blocked-test/fake"),
      options([{ model: "subsubagents-blocked-test/fake", message: "Use other/model instead." }]),
    ),
    message,
  );
  await assert.rejects(
    createChild(request("subsubagents-blocked-test/fake"), options([{ model: "fake", message: "Use other/model instead." }])),
    message,
  );
  await assert.rejects(
    createChild(request(), {
      ...options([{ model: "subsubagents-blocked-test/fake", message: "Use other/model instead." }]),
      allowedModels: ["subsubagents-blocked-test/fake"],
    }),
    message,
  );
});

test("createChild's allowlist covers overrides, definition models, and inherited models", async t => {
  const { dir } = fixture(t);
  const faux = createFauxCore({ provider: "subagents-allowlist-test", models: [{ id: "fake", name: "Mock" }] });
  const model = faux.getModel();
  const request = {
    context: {
      cwd: dir,
      isProjectTrusted: () => true,
      model,
      modelRegistry: { getAll: () => [model] },
      thinkingLevel: "off" as const,
      sessionManager: { getSessionFile: () => undefined },
    },
    run: { id: "test", cwd: dir, label: "disallowed", definition: "delegate", depth: 1, background: false, task: "x" },
    definition: DELEGATE,
    signal: new AbortController().signal,
    ask: async () => "answer",
  };
  const options = { piAgentDir: dir, allowedModels: ["test/allowed"], controls: () => () => assert.fail("must not create child") };
  const error = /Model subagents-allowlist-test\/fake is not in subagents\.allowedModels/;
  await assert.rejects(createChild({ ...request, model: "subagents-allowlist-test/fake" }, options), error);
  await assert.rejects(createChild({ ...request, definition: { ...DELEGATE, model: "fake" } }, options), error);
  await assert.rejects(createChild(request, options), error);
});

test("createChild's block error falls back to a generic hint without a message", async t => {
  const { dir } = fixture(t);
  const faux = createFauxCore({ provider: "subsubagents-blocked-test", models: [{ id: "fake", name: "Mock" }] });
  const model = faux.getModel();
  await assert.rejects(
    createChild(
      {
        context: {
          cwd: dir,
          isProjectTrusted: () => true,
          model,
          modelRegistry: { getAll: () => [model] },
          thinkingLevel: "off",
          sessionManager: { getSessionFile: () => undefined },
        },
        run: { id: "test", cwd: dir, label: "blocked", definition: "delegate", depth: 1, background: true, task: "x" },
        definition: DELEGATE,
        signal: new AbortController().signal,
        ask: async () => "answer",
      },
      { piAgentDir: dir, blockedModels: [{ model: "fake" }], transcripts: "memory", controls: () => () => {} },
    ),
    /is blocked for subagents\. Pick another model\./,
  );
});
