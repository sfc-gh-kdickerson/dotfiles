import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const COLLECT = "work-dock:v1:collect";
export const CHANGED = "work-dock:v1:providers-changed";

export type DockRow = {
  id: string;
  parentId?: string;
  label: string;
  status: string;
  tone?: "warning" | "error" | "success";
  secondary?: string;
};

export type DockProvider = {
  id: string;
  singular: string;
  plural: string;
  snapshot(): readonly DockRow[];
  subscribe(onChange: () => void): () => void;
  inspect?(rowId: string, ctx: ExtensionContext): void | Promise<void>;
  /** Return false if this row does not support kill; throw if the action fails. */
  kill?(rowId: string, ctx: ExtensionContext): boolean | void | Promise<boolean | void>;
};
export type CollectProviders = { add(provider: DockProvider): void };

export const publishDockProvider = (events: ExtensionAPI["events"], provider: DockProvider) => {
  const off = events.on(COLLECT, request => (request as CollectProviders).add(provider));
  events.emit(CHANGED, undefined);
  return () => {
    off();
    events.emit(CHANGED, undefined);
  };
};
