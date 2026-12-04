import type { CachedToken, IndexedTokenStore, TokenIndexMember, TokenStore } from '@auth0/auth0-api-js';
import { warn } from './diagnostics.js';

const READ_FAILED =
  'The token store failed on a read. The read is treated as a cache miss. Further failures like this are not logged again by this client.';
const WRITE_FAILED =
  'The token store failed on a write. The token is still returned and is not cached. Further failures like this are not logged again by this client.';

function isIndexed(store: TokenStore): store is IndexedTokenStore {
  const candidate = store as Partial<IndexedTokenStore>;
  return typeof candidate.addIndexMember === 'function' && typeof candidate.listIndexMembers === 'function';
}

/**
 * Wraps a store so a failing call is reported once per kind (read or write) with fixed text,
 * then rethrown unchanged. The core client treats a failed read as a cache miss and a failed
 * write as nothing to cache and logs nothing itself.
 *
 * The wrapper exposes the three plain store methods, plus the two index methods when the
 * store has them, so `'non_strict'` scope matching still finds an indexed store. Keys and
 * values pass through untouched. The text never contains a key, a token or text taken from
 * the error.
 */
export function withFailureReport(store: TokenStore): TokenStore {
  const reported = new Set<'read' | 'write'>();
  const report = (kind: 'read' | 'write'): void => {
    if (reported.has(kind)) return;
    reported.add(kind);
    warn(kind === 'read' ? READ_FAILED : WRITE_FAILED);
  };
  const guard = async <T>(kind: 'read' | 'write', call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      report(kind);
      throw error;
    }
  };
  const plain: TokenStore = {
    get: (key: string): Promise<CachedToken | undefined> => guard('read', () => store.get(key)),
    set: (key: string, value: CachedToken): Promise<void> => guard('write', () => store.set(key, value)),
    delete: (key: string): Promise<void> => guard('write', () => store.delete(key)),
  };
  if (!isIndexed(store)) return plain;
  const indexed: IndexedTokenStore = {
    ...plain,
    addIndexMember: (indexKey: string, member: TokenIndexMember): Promise<void> =>
      guard('write', () => store.addIndexMember(indexKey, member)),
    listIndexMembers: (indexKey: string): Promise<TokenIndexMember[]> =>
      guard('read', () => store.listIndexMembers(indexKey)),
  };
  return indexed;
}
