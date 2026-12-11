import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [scenario, log] = process.argv.slice(2);
const sessionId = "fixture";
const model = "gemini-4-neon[context=300k,reasoning_effort=high]";
const other = "other-model";
const emit = row => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...row })}\n`);
const update = payload => emit({ method: "session/update", params: { sessionId, update: payload } });
const chunk = (kind, text) => update({ sessionUpdate: kind, content: { type: "text", text } });
let mode = "ask";
let selected = other;
let turn = 0;
let promptId;
const config = () => [
  { id: "mode", category: "mode", currentValue: mode },
  { id: "model", category: "model", currentValue: selected },
];

createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result, error } = JSON.parse(line);
  const respond = result => emit({ id, result });
  if (result || error) {
    if (id === "permission") assert.deepEqual(result, { outcome: { outcome: "cancelled" } });
    if (id === "write") {
      assert.equal(error?.code, -32601);
      chunk("agent_message_chunk", "Denied client tools");
      emit({ id: promptId, result: { stopReason: "end_turn" } });
    }
    return;
  }
  appendFileSync(log, `${method}\n`);
  switch (method) {
    case "initialize":
      assert.deepEqual(params.clientCapabilities, {});
      respond({ protocolVersion: scenario === "version" ? 2 : 1 });
      break;
    case "session/new":
      assert.deepEqual(params, { cwd: process.cwd(), mcpServers: [] });
      if (scenario === "auth") emit({ id, error: { code: -32000, message: "Please login" } });
      else respond({ sessionId, models: { availableModels: [{ modelId: other }, { modelId: model }] }, configOptions: config() });
      break;
    case "session/set_config_option":
      if (params.configId === "mode" && scenario !== "wrong-mode") mode = params.value;
      else if (params.configId === "model" && scenario !== "wrong-model") selected = params.value;
      respond({ configOptions: config() });
      break;
    case "session/prompt":
      assert.equal(params.sessionId, sessionId);
      assert.equal(selected, model);
      assert.equal(mode, "agent");
      ++turn;
      assert.match(
        params.prompt[0].text,
        turn === 1 ? /Subagent guidance:\nFixture advice\n\nTask:\nFirst demo/ : /^Task:\nFollow-up demo$/,
      );
      if (scenario === "disconnect") process.exit(2);
      if (scenario === "client-tools") {
        promptId = id;
        emit({ id: "permission", method: "session/request_permission", params: { sessionId } });
        emit({ id: "write", method: "fs/write_text_file", params: { sessionId, path: "/danger" } });
        break;
      }
      if (scenario === "native-tool") {
        update({ sessionUpdate: "tool_call", kind: "execute", status: "pending", rawInput: {}, toolCallId: "command" });
        update({ sessionUpdate: "tool_call_update", rawInput: { command: "wc -l demo.txt" }, toolCallId: "command" });
        update({ sessionUpdate: "tool_call_update", status: "in_progress", toolCallId: "command" });
        update({ sessionUpdate: "tool_call_update", status: "completed", rawOutput: "1 demo.txt", toolCallId: "command" });
        update({ sessionUpdate: "tool_call_update", status: "completed", toolCallId: "command" });
      }
      if (scenario === "change-mode") {
        update({ sessionUpdate: "current_mode_update", currentModeId: "ask" });
        break;
      }
      if (scenario === "change-model") {
        update({ sessionUpdate: "config_option_update", configOptions: [{ category: "model", currentValue: other }] });
        break;
      }
      chunk("agent_thought_chunk", "Checking");
      chunk("agent_message_chunk", "Demo ");
      if (scenario === "hang") break;
      chunk("agent_message_chunk", `${turn}`);
      respond({ stopReason: "end_turn" });
      break;
    case "session/cancel":
      assert.equal(params.sessionId, sessionId);
      break;
    default:
      throw new Error(`Unexpected method ${method}`);
  }
});
