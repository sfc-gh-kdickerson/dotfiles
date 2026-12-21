import type { EventBus, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type On = ExtensionAPI["on"];
// Stored loosely: the overload signatures don't share a parameter list, and tests call handlers with their own events.
type Handler = (...args: readonly unknown[]) => unknown;
type AnyTool = Parameters<ExtensionAPI["registerTool"]>[0];
type AnyMessageRenderer = Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
type AnyEntryRenderer = Parameters<ExtensionAPI["registerEntryRenderer"]>[1];

export type RecordedCommand = { name: string; options: Parameters<ExtensionAPI["registerCommand"]>[1] };

export type FakePi = ExtensionAPI & {
  /** Handlers registered with `pi.on`, in registration order. */
  readonly handlers: Map<string, Handler[]>;
  /** The single handler most tests register per event. */
  handler(event: string): Handler;
  /** Calls every handler registered for `event`. */
  emit(event: string, ...args: Parameters<Handler>): Promise<unknown[]>;
  readonly commands: RecordedCommand[];
  readonly shortcuts: Parameters<ExtensionAPI["registerShortcut"]>[];
  readonly tools: AnyTool[];
  readonly flags: Parameters<ExtensionAPI["registerFlag"]>[];
  readonly messageRenderers: Map<string, AnyMessageRenderer>;
  readonly entryRenderers: Map<string, AnyEntryRenderer>;
  /** Calls recorded by the default `sendMessage`. Empty when a custom `sendMessage` is supplied. */
  readonly messages: Parameters<ExtensionAPI["sendMessage"]>[];
  readonly userMessages: Parameters<ExtensionAPI["sendUserMessage"]>[];
  /** Calls recorded by the default `appendEntry`. Empty when a custom `appendEntry` is supplied. */
  readonly entries: Parameters<ExtensionAPI["appendEntry"]>[];
};

export type FakePiOptions = {
  readonly settings?: object;
  /** Replaces the recording implementation, e.g. to assert on delivery options. */
  readonly sendMessage?: ExtensionAPI["sendMessage"];
  readonly sendUserMessage?: ExtensionAPI["sendUserMessage"];
  readonly appendEntry?: ExtensionAPI["appendEntry"];
  readonly exec?: ExtensionAPI["exec"];
  /** Replaces the whole event bus, e.g. with one shared by several extensions. */
  readonly events?: EventBus;
};

/** An event bus several fakes can share, so one extension's emit reaches the others' listeners. */
export const sharedEvents = (): EventBus => {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  return {
    on(channel, handler) {
      const channelListeners = listeners.get(channel) ?? new Set();
      listeners.set(channel, channelListeners);
      channelListeners.add(handler);
      return () => channelListeners.delete(handler);
    },
    emit(channel, data) {
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
  };
};

const noop = () => {};

/**
 * A typed `ExtensionAPI` that records registrations and event handlers. Unimplemented methods are no-ops.
 * `options` overrides individual recorders; everything else keeps the default recording behavior.
 */
export function fakePi(options: FakePiOptions = {}): FakePi {
  const handlers = new Map<string, Handler[]>();
  const messages: Parameters<ExtensionAPI["sendMessage"]>[] = [];
  const userMessages: Parameters<ExtensionAPI["sendUserMessage"]>[] = [];
  const entries: Parameters<ExtensionAPI["appendEntry"]>[] = [];
  const commands: { name: string; options: Parameters<ExtensionAPI["registerCommand"]>[1] }[] = [];
  const shortcuts: Parameters<ExtensionAPI["registerShortcut"]>[] = [];
  const tools: AnyTool[] = [];
  const flags: Parameters<ExtensionAPI["registerFlag"]>[] = [];
  const messageRenderers = new Map<string, AnyMessageRenderer>();
  const entryRenderers = new Map<string, AnyEntryRenderer>();
  const events = options.events ?? sharedEvents();

  const pi: FakePi = {
    handlers,
    commands,
    shortcuts,
    tools,
    flags,
    messageRenderers,
    entryRenderers,
    messages,
    userMessages,
    entries,
    handler: event => {
      const [handler] = handlers.get(event) ?? [];
      if (!handler) throw new Error(`No handler registered for ${event}`);
      return handler;
    },
    emit: async (event, ...args) => Promise.all((handlers.get(event) ?? []).map(handler => handler(...args))),
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler as unknown as Handler);
      handlers.set(event, list);
      return () => {
        const remaining = handlers.get(event);
        if (!remaining) return;
        const next = remaining.filter(item => item !== (handler as unknown as Handler));
        if (next.length) handlers.set(event, next);
        else handlers.delete(event);
      };
    },
    events,
    getSettings: () => (options.settings ?? {}) as ReturnType<ExtensionAPI["getSettings"]>,
    sendMessage: options.sendMessage ?? ((message, delivery) => messages.push([message, delivery])),
    sendUserMessage: options.sendUserMessage ?? ((content, delivery) => userMessages.push([content, delivery])),
    appendEntry: options.appendEntry ?? ((customType, data) => entries.push([customType, data])),
    appendUsage: noop,
    registerPendingNamespace: noop,
    getPendingNamespaces: () => [],
    exec: options.exec ?? (async () => ({ stdout: "", stderr: "", code: 0, killed: false, signal: undefined, truncated: false })),

    registerCommand: (name, command) => commands.push({ name, options: command }),
    registerShortcut: (shortcut, command) => shortcuts.push([shortcut, command]),
    registerTool: tool => tools.push(tool as AnyTool),
    registerFlag: (name, flag) => flags.push([name, flag]),
    registerMessageRenderer: (customType, renderer) => messageRenderers.set(customType, renderer as AnyMessageRenderer),
    registerEntryRenderer: (customType, renderer) => entryRenderers.set(customType, renderer as AnyEntryRenderer),
    registerMarkdownTransformer: noop,
    registerToolRenderer: noop,
    getFlag: () => undefined,
    setSessionName: noop,
    getSessionName: () => undefined,
    setLabel: noop,
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools: noop,
    getCommands: () => [],
    setModel: async () => false,
    getThinkingLevel: () => "off",
    setThinkingLevel: noop,
    registerProvider: noop as ExtensionAPI["registerProvider"],
    unregisterProvider: noop,
    registerMcpServer: noop,
    unregisterMcpServer: noop,
    getMcpServers: () => [],
    registerVirtualModel: noop,
    unregisterVirtualModel: noop,
  };
  return pi;
}

/** A context with only the fields a test supplies; the rest stay absent. */
export const fakeCtx = (fields: Record<string, unknown> = {}): ExtensionContext => fields as unknown as ExtensionContext;
