import { describe, expect, it } from 'vitest';
import {
  IndexedDbTranslationCacheStore,
  type CachedTranslationEntry,
} from '@sakutto/core/engine/cache/store';

interface TransactionRecord {
  mode: IDBTransactionMode;
  gets: string[];
  puts: CachedTranslationEntry[];
}

function request<T>(result: T, settle: () => void): IDBRequest<T> {
  const idbRequest = { result } as IDBRequest<T>;
  queueMicrotask(() => {
    idbRequest.onsuccess?.call(idbRequest, new Event('success'));
    settle();
  });
  return idbRequest;
}

function mockIndexedDb(initialEntries: readonly CachedTranslationEntry[]): {
  db: IDBDatabase;
  transactions: TransactionRecord[];
} {
  const rows = new Map(initialEntries.map((entry) => [entry.key, { ...entry }]));
  const transactions: TransactionRecord[] = [];
  const db = {
    objectStoreNames: {
      contains: () => true,
    },
    transaction: (_storeName: string, mode: IDBTransactionMode) => {
      const record: TransactionRecord = { mode, gets: [], puts: [] };
      transactions.push(record);
      let pending = 0;
      const settle = (): void => {
        pending -= 1;
        if (pending === 0) {
          queueMicrotask(() => {
            transaction.oncomplete?.call(transaction, new Event('complete'));
          });
        }
      };
      const objectStore = {
        get: (key: IDBValidKey) => {
          const cacheKey = String(key);
          record.gets.push(cacheKey);
          pending += 1;
          return request(rows.get(cacheKey), settle);
        },
        put: (entry: CachedTranslationEntry) => {
          record.puts.push({ ...entry });
          rows.set(entry.key, { ...entry });
          pending += 1;
          return request(entry, settle);
        },
      } as unknown as IDBObjectStore;
      const transaction = {
        objectStore: () => objectStore,
      } as unknown as IDBTransaction;
      return transaction;
    },
  } as unknown as IDBDatabase;
  return { db, transactions };
}

async function openStore(db: IDBDatabase): Promise<IndexedDbTranslationCacheStore> {
  const openRequest = { result: db } as IDBOpenDBRequest;
  queueMicrotask(() => {
    openRequest.onupgradeneeded?.call(
      openRequest,
      new Event('upgradeneeded') as IDBVersionChangeEvent,
    );
    openRequest.onsuccess?.call(openRequest, new Event('success'));
  });
  const factory = {
    open: () => openRequest,
  } as unknown as IDBFactory;
  return IndexedDbTranslationCacheStore.open(factory, 'sakutto-cache-test');
}

function entry(key: string, text: string, timestamp = 1): CachedTranslationEntry {
  return { key, text, engine: 'plamo', createdAt: timestamp, lastUsedAt: timestamp };
}

describe('IndexedDbTranslationCacheStore', () => {
  it('reads multiple keys in one readonly transaction', async () => {
    const { db, transactions } = mockIndexedDb([entry('a', 'A'), entry('b', 'B')]);
    const store = await openStore(db);

    const hits = await store.getMany(['a', 'b', 'missing']);
    const transaction = transactions.at(0);

    expect(transactions).toHaveLength(1);
    expect(transaction?.mode).toBe('readonly');
    expect(transaction?.gets).toEqual(['a', 'b', 'missing']);
    expect(hits.get('a')).toEqual({
      text: 'A',
      engine: 'plamo',
      createdAt: 1,
      lastUsedAt: 1,
    });
    expect(hits.get('b')).toEqual({
      text: 'B',
      engine: 'plamo',
      createdAt: 1,
      lastUsedAt: 1,
    });
    expect(hits.has('missing')).toBe(false);
  });

  it('writes multiple entries in one readwrite transaction', async () => {
    const { db, transactions } = mockIndexedDb([]);
    const store = await openStore(db);
    const entries = [entry('a', 'A'), entry('b', 'B', 2)];

    await store.putMany(entries);
    const transaction = transactions.at(0);

    expect(transactions).toHaveLength(1);
    expect(transaction?.mode).toBe('readwrite');
    expect(transaction?.puts).toEqual(entries);
  });
});
