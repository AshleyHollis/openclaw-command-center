function destination(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = destination(item);
      if (resolved) return resolved;
    }
    return undefined;
  }
  if (typeof value === 'string') {
    try { return new URL(value).hostname; } catch { return value; }
  }
  if (value instanceof URL) return value.hostname;
  if (typeof value?.url === 'string') return destination(value.url);
  return value?.hostname || value?.host || value?.address;
}

/** Resolve every standard Node connect overload to its explicit destination. */
export function destinationFromConnectionArguments(value, rest = []) {
  return destination([value, ...rest]);
}

/** Read the options and callback from the net.Socket overload Node will dispatch. */
export function socketConnectionArguments(value, rest = []) {
  if (Array.isArray(value)) return { options: value[0] ?? {}, callback: value[1] };
  const callback = rest.at(-1);
  if (value && typeof value === 'object') return { options: value, callback };
  if (typeof value === 'string' && !(Number(value) >= 0)) return { options: { path: value }, callback };
  return { options: { port: value, host: rest[0] }, callback };
}
