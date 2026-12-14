import type { MessageDeliveryRow } from "./message-delivery";

type Key = [
  partition: string,
  plugin: string,
  caller: string,
  operationId: string,
];

// Each pending row holds at most one 32 KiB message and its routing data.
const MAX_PENDING = 64;
const DRAIN_BATCH = 4;

function openMessageJournal(factory: IDBFactory) {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("buzz-agent-messages-v1", 2);
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) {
        const rows = request.result.createObjectStore("messages", {
          keyPath: "key",
        });
        rows.createIndex("partition", "partition");
        rows.createIndex("pending", "pending");
        rows.createIndex("due", ["pending", "retryAt"]);
        return;
      }
      const rows = request.transaction?.objectStore("messages");
      if (!rows) throw new Error("Message journal upgrade has no transaction");
      rows.createIndex("due", ["pending", "retryAt"]);
      const requestRows = rows.index("pending").openCursor();
      requestRows.onsuccess = () => {
        const cursor = requestRows.result;
        if (!cursor) return;
        cursor.update({ ...cursor.value, retryAt: 0 });
        cursor.continue();
      };
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
}

function admitPending(
  store: IDBObjectStore,
  row: MessageDeliveryRow,
  finish: (row: MessageDeliveryRow) => void,
  fail: (error: unknown) => void,
) {
  const count = store.index("pending").count(row.partition);
  count.onsuccess = () => {
    if (count.result >= MAX_PENDING) {
      fail(new Error("The caller-signed message queue is full"));
      return;
    }
    store.add(row);
    finish(row);
  };
}

export function agentMessageStorage(factory: IDBFactory) {
  const database = openMessageJournal(factory);
  async function transaction<T>(
    mode: IDBTransactionMode,
    run: (
      store: IDBObjectStore,
      finish: (result: T) => void,
      fail: (error: unknown) => void,
    ) => void,
  ): Promise<T> {
    const db = await database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction("messages", mode, { durability: "strict" });
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () =>
        reject(tx.error ?? new Error("Message journal write aborted"));
      run(
        tx.objectStore("messages"),
        (value) => {
          result = value;
        },
        (error) => {
          tx.abort();
          reject(error);
        },
      );
    });
  }

  return {
    get: (key: Key) =>
      transaction<MessageDeliveryRow | undefined>(
        "readonly",
        (store, finish) => {
          const request = store.get(key);
          request.onsuccess = () => finish(request.result);
        },
      ),
    change: (
      key: Key,
      update: (
        row: MessageDeliveryRow | undefined,
      ) => MessageDeliveryRow | undefined,
    ) =>
      transaction<MessageDeliveryRow | undefined>(
        "readwrite",
        (store, finish, fail) => {
          const request = store.get(key);
          request.onsuccess = () => {
            try {
              const next = update(request.result);
              if (next?.pending && !request.result)
                return admitPending(store, next, finish, fail);
              if (next && next !== request.result) store.put(next);
              finish(next);
            } catch (error) {
              fail(error);
            }
          };
        },
      ),
    due: (partition: string, now: number) =>
      transaction<MessageDeliveryRow[]>("readonly", (store, finish) => {
        const range = IDBKeyRange.bound([partition, 0], [partition, now]);
        const request = store.index("due").getAll(range, DRAIN_BATCH);
        request.onsuccess = () => finish(request.result);
      }),
    purge: (partition: string) =>
      transaction<void>("readwrite", (store, finish) => {
        const cursor = store.index("partition").openCursor(partition);
        cursor.onsuccess = () => {
          const entry = cursor.result;
          if (!entry) return finish(undefined);
          entry.delete();
          entry.continue();
        };
      }),
  };
}

let journal: ReturnType<typeof agentMessageStorage> | undefined;
export const messageJournal = () =>
  (journal ??= agentMessageStorage(indexedDB));

export async function purgeAgentMessages(partition: string) {
  if (typeof indexedDB !== "undefined") await messageJournal().purge(partition);
}
