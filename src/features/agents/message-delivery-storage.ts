import type { MessageDeliveryRow } from "./message-delivery";

type Key = [
  partition: string,
  plugin: string,
  caller: string,
  operationId: string,
];

export function agentMessageStorage(factory: IDBFactory) {
  const database = new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open("buzz-agent-messages-v1", 1);
    request.onupgradeneeded = () => {
      const rows = request.result.createObjectStore("messages", {
        keyPath: "key",
      });
      rows.createIndex("partition", "partition");
      rows.createIndex("pending", "pending");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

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
              if (next && next !== request.result) store.put(next);
              finish(next);
            } catch (error) {
              fail(error);
            }
          };
        },
      ),
    pending: (partition: string) =>
      transaction<MessageDeliveryRow[]>("readonly", (store, finish) => {
        const request = store.index("pending").getAll(partition);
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
