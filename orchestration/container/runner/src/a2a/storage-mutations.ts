import path from 'node:path';

const mutations = new Map<string, Promise<unknown>>();

/** Keep task pruning and context-journal creation within the same storage tree ordered. */
export async function mutateA2AStorage<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = mutations.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  mutations.set(key, current);
  try { return await current; }
  finally { if (mutations.get(key) === current) mutations.delete(key); }
}
