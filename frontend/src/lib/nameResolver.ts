/**
 * Bounded name-resolution cache, keyed by "tableKey:id".
 *
 * Used by list tables to show a related entity's name (e.g. a supplier's
 * Category names) without preloading the entire related table. Only resolves
 * IDs it hasn't already seen this session, and only for the IDs actually
 * present in the current page of results -- so cost scales with page size, not
 * with how large the underlying master table is.
 *
 * Ported from the NameResolver IIFE in dropdown-search.js. Each fetcher turns a
 * list of ids into [id, label] pairs; a fetcher that resolves ids one-by-one
 * with Promise.all works just as well as one hitting a batch endpoint, since
 * the cache only cares about the final pairs.
 */

/**
 * Shared global in-memory name resolution cache, keyed by "tableKey:id".
 * Preserved across components and re-renders during the user session.
 */
const globalCache: Record<string, Record<string, string>> = {};
/** Negative cache for IDs that returned 404/null so deleted master rows never trigger infinite refetch loops. */
const unresolvedCache: Record<string, Set<string>> = {};
/** In-flight promise tracking per tableKey -> id so concurrent callers share one request instead of storming. */
const inFlightByTable: Record<string, Map<string, Promise<void>>> = {};

export type NameFetcher = (ids: string[]) => Promise<[string, string][]>;

export interface NameResolverInstance {
  get(tableKey: string, id?: string | null): string | undefined;
  resolve(tableKey: string, ids: (string | null | undefined)[]): Promise<void>;
  set(tableKey: string, id: string, name: string): void;
  clear(tableKey?: string): void;
}

export function createNameResolver(
  fetchers: Record<string, NameFetcher>
): NameResolverInstance {
  return {
    get(tableKey, id) {
      if (!id) return undefined;
      return globalCache[tableKey]?.[id];
    },

    set(tableKey, id, name) {
      if (!id || !name) return;
      globalCache[tableKey] = globalCache[tableKey] || {};
      globalCache[tableKey][id] = name;
      unresolvedCache[tableKey]?.delete(id);
    },

    clear(tableKey) {
      if (tableKey) {
        delete globalCache[tableKey];
        delete unresolvedCache[tableKey];
        delete inFlightByTable[tableKey];
      } else {
        Object.keys(globalCache).forEach((k) => delete globalCache[k]);
        Object.keys(unresolvedCache).forEach((k) => delete unresolvedCache[k]);
        Object.keys(inFlightByTable).forEach((k) => delete inFlightByTable[k]);
      }
    },

    async resolve(tableKey, ids) {
      const fetcher = fetchers[tableKey];
      if (!fetcher) return;
      globalCache[tableKey] = globalCache[tableKey] || {};
      unresolvedCache[tableKey] = unresolvedCache[tableKey] || new Set();
      inFlightByTable[tableKey] = inFlightByTable[tableKey] || new Map();

      const table = globalCache[tableKey];
      const unresolved = unresolvedCache[tableKey];
      const inFlight = inFlightByTable[tableKey];

      const uniqueValid = [...new Set(ids)].filter(
        (id): id is string => Boolean(id) && !(id as string in table) && !unresolved.has(id as string)
      );
      if (!uniqueValid.length) return;

      const waitPromises: Promise<void>[] = [];
      const toFetch: string[] = [];
      for (const id of uniqueValid) {
        const existingPromise = inFlight.get(id);
        if (existingPromise) {
          waitPromises.push(existingPromise);
        } else {
          toFetch.push(id);
        }
      }

      if (toFetch.length > 0) {
        const batchPromise = (async () => {
          try {
            const pairs = await fetcher(toFetch);
            const foundIds = new Set<string>();
            for (const [id, label] of pairs) {
              if (id && label) {
                table[id] = label;
                foundIds.add(id);
                unresolved.delete(id);
              }
            }
            // Mark any requested IDs still missing after fetch as unresolved (prevents infinite re-fetch loops)
            for (const id of toFetch) {
              if (!foundIds.has(id) && !(id in table)) {
                unresolved.add(id);
              }
            }
          } catch {
            /* best-effort -- fallback shown for unresolved ids */
          } finally {
            for (const id of toFetch) {
              inFlight.delete(id);
            }
          }
        })();

        for (const id of toFetch) {
          inFlight.set(id, batchPromise);
        }
        waitPromises.push(batchPromise);
      }

      if (waitPromises.length > 0) {
        await Promise.all(waitPromises);
      }
    },
  };
}

