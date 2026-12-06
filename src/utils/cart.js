export function mergeCartQuantities(remoteItems, cachedItems) {
  const merged = { ...remoteItems };
  for (const [id, quantity] of Object.entries(cachedItems)) {
    merged[id] = Math.max(merged[id] || 0, quantity);
  }
  return merged;
}
