import { sourceError } from './errors.mjs';

// Pin the chosen source for one activation. Losing a previously available
// reader is not permission to consult an older cached adapter or the Gateway.
export function bindSessionInventory({ api, sessionStore, gateway }) {
  const current = () => sessionStore ?? api?.runtime?.agent?.session;
  const currentGateway = () => gateway ?? api?.runtime?.gateway;
  const store = current();
  const resolve = store?.resolveStorePath;
  const create = store?.createSessionEntryListReader;
  const list = store?.listSessionEntries;
  const transport = currentGateway();
  const request = transport?.request;
  return {
    store, current,
    isCurrent: () => current() === store && store?.resolveStorePath === resolve &&
      store?.createSessionEntryListReader === create && store?.listSessionEntries === list &&
      (typeof list === 'function' || (currentGateway() === transport && transport?.request === request))
  };
}

// A descriptive read only. Never retain it for a command or a later request.
export async function readSessionInventory({ store, current }, available) {
  const unavailable = () => sourceError('capability-unavailable', 'The destination Session inventory changed or is unavailable.');
  const resolve = store.resolveStorePath;
  const create = store.createSessionEntryListReader;
  const locator = () => {
    if (!available() || current() !== store || typeof resolve !== 'function' || typeof create !== 'function' ||
        store.resolveStorePath !== resolve || store.createSessionEntryListReader !== create) throw unavailable();
    const value = resolve.call(store, undefined, { agentId: 'main' });
    if (typeof value !== 'string' || !value.trim() || !available()) throw unavailable();
    return value;
  };
  const storePath = locator();
  const read = await create.call(store, { agentId: 'main', storePath });
  if (typeof read !== 'function' || locator() !== storePath) throw unavailable();
  const snapshot = await read();
  const check = () => {
    if (locator() !== storePath || typeof snapshot?.assertCurrent !== 'function') throw unavailable();
    const validity = snapshot.assertCurrent();
    if (validity === false || validity?.then || !available()) throw unavailable();
  };
  check();
  if (!Array.isArray(snapshot.entries)) throw unavailable();
  // Preserve duplicate keys and only the fields used by exact readback.
  const rows = snapshot.entries.map(row => {
    const { sessionKey, entry } = row ?? {};
    const sessionId = entry?.sessionId;
    if (typeof sessionKey !== 'string' || !sessionKey.trim() || typeof sessionId !== 'string' || !sessionId.trim() ||
        (entry.key != null && entry.key !== sessionKey) || (entry.sessionKey != null && entry.sessionKey !== sessionKey)) throw unavailable();
    return { sessionKey, entry: { sessionId, sendPolicy: entry.sendPolicy, archived: entry.archived, archivedAt: entry.archivedAt } };
  });
  return { rows, check };
}
