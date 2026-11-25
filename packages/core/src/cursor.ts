/** Where a reader of a job's events stopped: the last event it read, by writing transaction and then seq. */
export interface JobCursor {
  tx: string;
  seq: number;
}

export const JOB_START: JobCursor = { tx: "0", seq: 0 };

const WIRE = /^(\d{1,20})-(\d{1,16})$/;
/** Postgres xid8 is an unsigned 64-bit integer. */
const TX_MAX = 2n ** 64n - 1n;

export const formatCursor = (cursor: JobCursor) => `${cursor.tx}-${cursor.seq}`;

export function parseCursor(wire: string): JobCursor | null {
  const match = WIRE.exec(wire);
  if (!match?.[1] || !match[2]) return null;
  const tx = BigInt(match[1]);
  const seq = Number(match[2]);
  if (tx > TX_MAX || !Number.isSafeInteger(seq)) return null;
  return { tx: tx.toString(), seq };
}

export function isAfter(a: JobCursor, b: JobCursor): boolean {
  const ta = BigInt(a.tx);
  const tb = BigInt(b.tx);
  return ta === tb ? a.seq > b.seq : ta > tb;
}
