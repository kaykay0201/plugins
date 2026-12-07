import assert from "node:assert/strict";
import { test } from "node:test";
import { adsAct, rulesSchema, setRules } from "../dist/ads.js";
import { fakeMeta, openWarehouse, setClock, TIMEZONE } from "./helpers.js";

const PAUSE = "pause:daily_cap:70:2026-06-01";

/** An ad account over its daily cap, whose one active ad set should be paused. */
function overspentAccount(t) {
  const now = setClock(t, "2026-06-01T10:00:00+07:00");
  const store = openWarehouse(t);
  store.run(
    "INSERT INTO ad_accounts VALUES('7','Shop','VND',0,?,1,0,0,0,0,?)",
    TIMEZONE,
    now,
  );
  store.run(
    "INSERT INTO adsets VALUES('7','70','700','Ad set','ACTIVE','ACTIVE',100000,NULL,?)",
    now,
  );
  store.run(
    "INSERT INTO ad_days VALUES('7','1','2026-06-01','70','700','Ad',NULL,NULL,500000,1,1,1,'{}','{}')",
  );
  store.run(
    "INSERT INTO sync_state VALUES('7','ads',?,1,?,?)",
    JSON.stringify({ since: "2026-06-01", until: "2026-06-01" }),
    now,
    now,
  );
  setRules(store, "7", rulesSchema.parse({ dailyCapMinor: 400000 }));
  return store;
}

const journal = (store) =>
  store.get("SELECT status FROM ad_actions WHERE id=?", PAUSE)?.status;

test("a pause Meta accepted is ambiguous when it cannot be read back", async (t) => {
  const store = overspentAccount(t);
  const graph = fakeMeta(t, (method) =>
    method === "POST"
      ? { success: true }
      : { error: { code: 10, message: "No permission to read" } },
  );

  await adsAct(store, graph, "token", { accountId: "7", ids: [PAUSE] });

  assert.equal(journal(store), "ambiguous");
});

test("a pause Meta refused is failed", async (t) => {
  const store = overspentAccount(t);
  const graph = fakeMeta(t, () => ({
    error: { code: 200, message: "Needs ads_management" },
  }));

  await adsAct(store, graph, "token", { accountId: "7", ids: [PAUSE] });

  assert.equal(journal(store), "failed");
});

test("a pause cancelled while it is being sent is ambiguous", async (t) => {
  const store = overspentAccount(t);
  const { Graph } = await import("../dist/graph.js");
  const cancel = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    cancel.abort();
    throw cancel.signal.reason;
  });

  await adsAct(store, new Graph("v26.0", cancel.signal), "token", {
    accountId: "7",
    ids: [PAUSE],
  });

  assert.equal(journal(store), "ambiguous");
});
