import type { JobId } from "@factory/core";
import pg from "pg";

export interface JobHub {
  onJob(job: JobId, wake: () => void): () => void;
  /** Wakes on every job's notify, and after a reconnect. */
  onAny(wake: () => void): () => void;
  close(): Promise<void>;
}

export const CHANNEL = "events";
const RECONNECT_MS = 5_000;

const warn = (msg: string, error: unknown) => console.error(JSON.stringify({ level: "warn", component: "hub", msg, error: error instanceof Error ? error.message : String(error) }));

export function createHub(connectionString: string, { reconnectMs = RECONNECT_MS } = {}): JobHub {
  const readers = new Map<string, Set<() => void>>();
  const anyReaders = new Set<() => void>();
  let current: pg.Client | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const catchUpAllReaders = () => {
    for (const set of readers.values()) for (const wake of set) wake();
    for (const wake of anyReaders) wake();
  };

  const retry = (client: pg.Client, error: unknown) => {
    if (closed || client !== current) return;
    warn("listen connection failed", error);
    current = null;
    client.end().catch(() => {});
    timer = setTimeout(connect, reconnectMs);
  };

  function connect() {
    const client = new pg.Client({ connectionString });
    current = client;
    client.on("notification", (message) => {
      if (message.channel !== CHANNEL || !message.payload) return;
      for (const wake of readers.get(message.payload) ?? []) wake();
      for (const wake of anyReaders) wake();
    });
    client.on("error", (error) => retry(client, error));
    client.on("end", () => retry(client, new Error("connection ended")));
    client
      .connect()
      .then(() => client.query(`listen ${CHANNEL}`))
      .then(catchUpAllReaders, (error) => retry(client, error));
  }

  connect();

  return {
    onJob(job, wake) {
      const set = readers.get(job) ?? new Set();
      readers.set(job, set);
      set.add(wake);
      return () => {
        set.delete(wake);
        if (set.size === 0) readers.delete(job);
      };
    },
    onAny(wake) {
      anyReaders.add(wake);
      return () => anyReaders.delete(wake);
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      await current?.end().catch(() => {});
    },
  };
}
