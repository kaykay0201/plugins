import { randomUUID } from "node:crypto";
import type { Warehouse } from "../database.js";

export type Dataset = "inbox" | "content" | "ads";

export interface Saved<T> {
  state: T | null;
  version: number;
}

export function load<T>(
  store: Warehouse,
  scopeId: string,
  dataset: Dataset,
): Saved<T> {
  const row = store.get(
    "SELECT state,version FROM sync_state WHERE scope_id=? AND dataset=?",
    scopeId,
    dataset,
  );
  return row
    ? { state: JSON.parse(String(row.state)), version: Number(row.version) }
    : { state: null, version: 0 };
}

/**
 * Writes one Graph response's records and the collector's next state in one transaction,
 * only if no other run moved the state meanwhile. Returns the new version.
 */
export function commit<T>(
  store: Warehouse,
  scopeId: string,
  dataset: Dataset,
  version: number,
  next: T,
  completeAsOf: number | null,
  write: () => void,
): number {
  return store.transaction(() => {
    const current = Number(
      store.get(
        "SELECT version FROM sync_state WHERE scope_id=? AND dataset=?",
        scopeId,
        dataset,
      )?.version ?? 0,
    );
    if (current !== version)
      throw new Error(
        "Một lượt đồng bộ khác đang chạy cho phạm vi này; thử lại sau.",
      );
    write();
    store.run(
      `INSERT INTO sync_state VALUES(?,?,?,?,?,?) ON CONFLICT(scope_id,dataset) DO UPDATE SET
        state=excluded.state,version=excluded.version,
        complete_as_of=coalesce(excluded.complete_as_of,sync_state.complete_as_of),updated_at=excluded.updated_at`,
      scopeId,
      dataset,
      JSON.stringify(next),
      version + 1,
      completeAsOf,
      Date.now(),
    );
    return version + 1;
  });
}

/** Activity this long before the last watermark is read again. */
const OVERLAP_MS = 5 * 60 * 1000;

/**
 * How far back a new inbox or content cycle reads: to the last watermark, or further when
 * sinceDays asks for it. Never less, because a finished cycle marks everything before its
 * start as read. Null reads all history.
 */
export function cycleLower(
  now: number,
  watermark: number | null,
  sinceDays?: number,
): number | null {
  const bounds: number[] = [];
  if (watermark !== null) bounds.push(watermark - OVERLAP_MS);
  if (sinceDays) bounds.push(now - sinceDays * 86400000);
  return bounds.length ? Math.min(...bounds) : null;
}

/** One sync call: recorded as running before any Graph request, then its outcome. */
export class Attempt {
  private readonly id = randomUUID();
  requests = 0;

  constructor(
    private readonly store: Warehouse,
    scopeId: string,
    dataset: Dataset,
  ) {
    store.run(
      "INSERT INTO sync_attempts VALUES(?,?,?,'running',0,NULL,?,NULL)",
      this.id,
      scopeId,
      dataset,
      Date.now(),
    );
  }

  finish(
    status: "complete" | "partial" | "error",
    error: string | null = null,
  ) {
    this.store.run(
      "UPDATE sync_attempts SET status=?,requests=?,error=?,finished_at=? WHERE id=?",
      status,
      this.requests,
      error,
      Date.now(),
      this.id,
    );
  }
}

export const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
