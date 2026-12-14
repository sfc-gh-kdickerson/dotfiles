type ModelLookup<T> = { kind: "found"; model: T } | { kind: "ambiguous" } | { kind: "missing" };

export function lookupModel<T extends { provider: string; id: string }>(models: readonly T[], reference: string): ModelLookup<T> {
  const qualified = models.find(model => `${model.provider}/${model.id}` === reference);
  if (qualified) return { kind: "found", model: qualified };

  const [first, second] = models.filter(model => model.id === reference);
  if (second) return { kind: "ambiguous" };
  return first ? { kind: "found", model: first } : { kind: "missing" };
}
