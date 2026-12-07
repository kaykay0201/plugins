import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Warehouse } from "../dist/database.js";
import { Graph } from "../dist/graph.js";

export const TIMEZONE = "Asia/Ho_Chi_Minh";
export const PAGE = { id: "1", name: "Shop", token: "page-token" };

/** A real SQLite warehouse in a temporary directory, removed when the test ends. */
export function openWarehouse(t) {
  const dataDir = mkdtempSync(join(tmpdir(), "insights-test-"));
  const store = new Warehouse({
    dataDir,
    warehouse: "test",
    timezone: TIMEZONE,
    graphVersion: "v26.0",
    adAccounts: [],
  });
  t.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  return store;
}

/** The real Graph client; `reply(method, path, params)` answers in Meta's place. */
export function fakeMeta(t, reply) {
  t.mock.method(globalThis, "fetch", async (url, { method }) => {
    const { pathname, searchParams } = new URL(url);
    const body = reply(method, pathname.replace("/v26.0", ""), searchParams);
    return Response.json(body, { status: body.error ? 400 : 200 });
  });
  return new Graph("v26.0");
}

/** Sets the clock; move it on with `t.mock.timers.setTime`. Returns Unix milliseconds. */
export function setClock(t, iso) {
  const now = Date.parse(iso);
  t.mock.timers.enable({ apis: ["Date"], now });
  return now;
}

export function addMessage(store, conversationId, id, at, text = "xin chào") {
  store.run(
    "INSERT INTO messages VALUES(?,?,?,?,'9','inbound',?,0,NULL)",
    PAGE.id,
    id,
    conversationId,
    Date.parse(at),
    text,
  );
}
