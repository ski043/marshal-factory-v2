import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import journal from "../drizzle/meta/_journal.json";

const meta = fileURLToPath(new URL("../drizzle/meta/", import.meta.url));
const snapshot = (idx: number) => JSON.parse(readFileSync(`${meta}${String(idx).padStart(4, "0")}_snapshot.json`, "utf8")) as { id: string; prevId: string };

// Drizzle's migrator applies a migration only when its `when` is later than the newest one already applied,
// so a branch that lands after another with an older `when` is skipped in production while the deploy reports success.
test("journal timestamps strictly increase, so no migration is skipped on a database that has the one before it", () => {
  const out = journal.entries.flatMap((entry, i) => {
    const prev = journal.entries[i - 1];
    return prev && entry.when <= prev.when ? [`${entry.tag} (${entry.when}) is not after ${prev.tag} (${prev.when})`] : [];
  });
  expect(out).toEqual([]);
});

test("journal entries are numbered in order and each snapshot chains to the one before it", () => {
  journal.entries.forEach((entry, i) => {
    expect(entry.idx).toBe(i);
    expect(entry.tag.startsWith(`${String(i).padStart(4, "0")}_`)).toBe(true);
    if (i > 0) expect(snapshot(i).prevId).toBe(snapshot(i - 1).id);
  });
});
