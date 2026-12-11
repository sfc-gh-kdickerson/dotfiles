import { connect } from "./acp.mjs";
import { createProfile } from "./profile.mjs";

const neon = "gemini-4-neon";
const agentMode = "agent";
const done = new Set(["end_turn", "max_tokens", "max_turn_requests"]);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function selectModel(models, effort) {
  if (!Array.isArray(models)) throw new Error("Cursor ACP did not advertise any models");
  const matches = models.flatMap(option => {
    const modelId = option?.modelId;
    const match = typeof modelId === "string" && /^gemini-4-neon\[([^\]]+)\]$/.exec(modelId);
    return match && match[1].split(",").includes(`reasoning_effort=${effort}`) ? [modelId] : [];
  });
  if (matches.length !== 1) throw new Error(`Cursor ACP did not advertise a unique Gemini 4 Neon model with ${effort} thinking`);
  return matches[0];
}

function toolUpdate(turn, update) {
  const id = update.toolCallId;
  if (typeof id !== "string" || !id) return;
  const tool = turn.tools.get(id) ?? {};
  if (tool.ended) return;
  turn.tools.set(id, tool);
  if (typeof update.kind === "string") tool.kind = update.kind;
  if (typeof update.title === "string") tool.title = update.title;
  if (record(update.rawInput)) tool.args = { ...tool.args, ...update.rawInput };
  const ended = update.status === "completed" || update.status === "failed";
  if (!ended && update.status !== "in_progress") return;
  if (!tool.started) {
    tool.started = true;
    turn.onEvent({
      type: "tool-start",
      id,
      name: tool.kind === "execute" ? "bash" : (tool.kind ?? "tool"),
      args: Object.keys(tool.args ?? {}).length ? tool.args : tool.title ? { title: tool.title } : {},
    });
  }
  if (ended) {
    tool.ended = true;
    const output = update.rawOutput;
    const content = (Array.isArray(update.content) ? update.content : [])
      .flatMap(item => {
        if (item?.type === "content" && item.content?.type === "text" && typeof item.content.text === "string") return [item.content.text];
        if (item?.type === "diff" && typeof item.path === "string") return [`Edited ${item.path}`];
        return [];
      })
      .join("\n");
    const text =
      typeof output === "string"
        ? output
        : typeof output?.content === "string"
          ? output.content
          : content || (output === undefined ? "" : JSON.stringify(output));
    turn.onEvent({ type: "tool-end", id, text, isError: update.status === "failed" });
  }
}

export function createBackend(options) {
  return startBackend(options, createProfile);
}

export async function startBackend({ cwd, model, thinking, systemPrompt, signal, requireUnrestrictedTools }, makeProfile) {
  if (model !== neon) throw new Error("This Cursor backend is restricted to Gemini 4 Neon");
  requireUnrestrictedTools();
  const profile = await makeProfile(cwd, signal);
  let sessionId;
  let modelId;
  let active;
  let closing;
  const rpc = connect({
    ...profile,
    onRequest(method) {
      if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
      throw new Error("Cursor ACP client tools are disabled");
    },
    onUpdate(params) {
      if (!active || params?.sessionId !== sessionId || !record(params.update) || active.controller.signal.aborted) return;
      const update = params.update;
      switch (update.sessionUpdate) {
        case "agent_message_chunk":
        case "agent_thought_chunk": {
          if (update.content?.type !== "text" || typeof update.content.text !== "string") break;
          const delta = update.content.text;
          const type = update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
          if (type === "text") active.reply += delta;
          active.onEvent({ type, delta });
          break;
        }
        case "tool_call":
        case "tool_call_update":
          toolUpdate(active, update);
          break;
        case "current_mode_update":
          if (update.currentModeId !== agentMode) active.controller.abort(new Error("Cursor ACP left Agent mode"));
          break;
        case "config_option_update":
          if (
            update.configOptions?.some(
              option =>
                (option.category === "mode" && option.currentValue !== agentMode) ||
                (option.category === "model" && option.currentValue !== modelId),
            )
          )
            active.controller.abort(new Error("Cursor ACP changed its mode or model"));
          break;
      }
    },
  });
  const close = () => (closing ??= rpc.close().finally(profile.close));

  try {
    const request = (method, params) => rpc.request(method, params, { signal });
    const initialize = await request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "pi-cursor-subagent", version: "1.0.0" },
      clientCapabilities: {},
    });
    // Do not call authenticate: a missing CLI login should not trigger a browser flow in a child.
    if (initialize?.protocolVersion !== 1) throw new Error("Cursor CLI did not negotiate ACP version 1");
    const session = await request("session/new", { cwd, mcpServers: [] });
    if (typeof session?.sessionId !== "string" || !session.sessionId) throw new Error("Cursor ACP did not create a session");
    sessionId = session.sessionId;
    modelId = selectModel(session.models?.availableModels, thinking ?? "high");
    const config = async (category, value) => {
      const id = session.configOptions?.find(option => option.category === category)?.id;
      if (typeof id !== "string") throw new Error(`Cursor ACP did not expose a ${category} option`);
      const result = await request("session/set_config_option", { sessionId, configId: id, value });
      if (result?.configOptions?.find(option => option.id === id)?.currentValue !== value) {
        throw new Error(`Cursor ACP did not confirm the requested ${category}`);
      }
      return result.configOptions;
    };
    await config("mode", agentMode);
    const finalConfig = await config("model", modelId);
    if (finalConfig.find(option => option.category === "mode")?.currentValue !== agentMode) {
      throw new Error("Cursor ACP did not stay in Agent mode");
    }
    signal.throwIfAborted();
  } catch (error) {
    await close();
    throw error;
  }

  let first = true;
  return {
    async run(task, { signal: attempt, onEvent }) {
      if (closing || active) throw new Error("Cursor ACP session is closed or busy");
      attempt.throwIfAborted();
      const turn = { reply: "", onEvent, tools: new Map(), controller: new AbortController() };
      const turnSignal = AbortSignal.any([attempt, turn.controller.signal]);
      const text = first && systemPrompt ? `Subagent guidance:\n${systemPrompt}\n\nTask:\n${task}` : `Task:\n${task}`;
      first = false;
      active = turn;
      try {
        const result = await rpc.request(
          "session/prompt",
          { sessionId, prompt: [{ type: "text", text }] },
          {
            signal: turnSignal,
            timeout: 0,
            onAbort: () => rpc.notify("session/cancel", { sessionId }),
          },
        );
        if (!done.has(result?.stopReason)) throw new Error("Cursor ACP did not complete the prompt turn");
        return turn.reply;
      } catch (error) {
        await close();
        throw error;
      } finally {
        active = undefined;
      }
    },
    // ACP cannot submit another prompt mid-turn. Pi can queue an explicit follow-up.
    async steer() {
      return "followup";
    },
    close,
  };
}
