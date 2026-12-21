import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { AssistantMessageComponent, InteractiveMode, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Box, Container, Markdown, MouseRegion, Spacer, Text, TruncatedText, TuiMainScreen, type Component } from "@earendil-works/pi-tui";
import { wrapMethod } from "../lib/patch.ts";
import { withTui } from "../lib/tui.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasRenderDependencies, RENDER_DEPENDENCIES } from "./cache-contract.ts";
import { installPrefixCache, type CachePolicy } from "./prefix-cache.ts";

const nativePrototypes = new Set<object>([
  Container.prototype,
  Box.prototype,
  Markdown.prototype,
  MouseRegion.prototype,
  Spacer.prototype,
  Text.prototype,
  TruncatedText.prototype,
]);
const messagePrototypes = new Set<object>([
  UserMessageComponent.prototype,
  AssistantMessageComponent.prototype,
  ToolExecutionComponent.prototype,
]);
const emptyChildren: readonly Component[] = [];
const singleChildren = new WeakMap<Component, readonly Component[]>();
const singleChild = (component: Component, child: Component) => {
  const previous = singleChildren.get(component);
  if (previous?.[0] === child) return previous;
  const children = [child];
  singleChildren.set(component, children);
  return children;
};

export const nativeCachePolicy: CachePolicy = {
  root(component) {
    const proto: object = Object.getPrototypeOf(component);
    if (proto === UserMessageComponent.prototype) return true;
    if (proto === AssistantMessageComponent.prototype)
      return hasRenderDependencies(component) && Reflect.get(component, "isStreaming") !== true;
    if (proto === ToolExecutionComponent.prototype)
      return (
        !!Reflect.get(component, "result") && Reflect.get(component, "isPartial") !== true && Reflect.get(component, "argsPending") !== true
      );
    return false;
  },
  native: component =>
    nativePrototypes.has(Object.getPrototypeOf(component) as object) || messagePrototypes.has(Object.getPrototypeOf(component) as object),
  renderer(component, render) {
    const proto: object = Object.getPrototypeOf(component);
    return (
      (!nativePrototypes.has(proto) && !messagePrototypes.has(proto)) ||
      render === Reflect.get(proto, "render") ||
      (Object.hasOwn(component, RENDER_DEPENDENCIES) && hasRenderDependencies(component))
    );
  },
  leaf: component =>
    !(component instanceof Container) &&
    !(component instanceof MouseRegion) &&
    !messagePrototypes.has(Object.getPrototypeOf(component) as object),
  children(component) {
    if (component instanceof ToolExecutionComponent) {
      // Self-rendered tools keep their native mouse-layout container outside Container.children.
      const self = Reflect.get(component, "selfRenderContainer") as Component;
      if (component.children.includes(self)) return component.children;
      return component.children.length ? [...component.children, self] : singleChild(component, self);
    }
    if (component instanceof Container || messagePrototypes.has(Object.getPrototypeOf(component) as object))
      return Reflect.get(component, "children") as Component[];
    if (component instanceof MouseRegion) return singleChild(component, Reflect.get(component, "child") as Component);
    return emptyChildren;
  },
};

type NativeMode = { chatContainer?: Container; addMessageToChat(message: AgentMessage, options?: unknown): void };

/** The adapter recognizes the native regular-mode document shape; unknown layouts remain uncached. */
export function installNativeCache() {
  const chats = new Map<Container, ReturnType<typeof installPrefixCache>>();
  const attach = (chat: unknown) => {
    if (!(chat instanceof Container) || chats.has(chat)) return;
    chats.set(chat, installPrefixCache(chat, nativeCachePolicy));
  };
  const proto = InteractiveMode.prototype as unknown as NativeMode;
  const removeInsert = wrapMethod(
    proto,
    "addMessageToChat",
    "hyper-pi:prefix",
    next =>
      function (this: NativeMode, ...args) {
        attach((this as unknown as NativeMode).chatContainer);
        return next.apply(this, args);
      },
  );
  return {
    attach,
    mount(ctx: ExtensionContext) {
      withTui(ctx, "hyper-pi-prefix", tui => {
        // The regular screen mounts document/header/resources/chat, followed by the live dock.
        if (!(tui instanceof TuiMainScreen)) return;
        const document = tui.children[0];
        if (!(document instanceof Container) || document.children.length !== 3) return;
        attach(document.children[2]);
      });
    },
    clear() {
      for (const cache of chats.values()) cache.clear();
    },
    refresh() {
      for (const [chat, cache] of chats) {
        cache.dispose();
        chats.set(chat, installPrefixCache(chat, nativeCachePolicy));
      }
    },
    dispose() {
      removeInsert();
      for (const cache of chats.values()) cache.dispose();
      chats.clear();
    },
  };
}
