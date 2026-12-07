import assert from "node:assert/strict";
import { test } from "node:test";
import { collectContent } from "../dist/collect/content.js";
import { fakeMeta, openWarehouse, PAGE, setClock } from "./helpers.js";

const post = {
  id: "1_2",
  created_time: "2026-06-01T09:00:00+0700",
  message: "Hàng mới về",
};
const withViewers = {
  ...post,
  insights: {
    data: [{ name: "post_total_media_view_unique", values: [{ value: 500 }] }],
  },
};

/** Syncs once with viewers, then again while Meta answers insights with `error`. */
async function syncTwice(t, error) {
  const store = openWarehouse(t);
  let failing = false;
  const graph = fakeMeta(t, (_method, _path, params) => {
    if (!params.get("fields").includes("insights")) return { data: [post] };
    return failing ? { error } : { data: [withViewers] };
  });
  const now = setClock(t, "2026-06-01T10:00:00+07:00");
  await collectContent(store, graph, PAGE, { maxRequests: 5, sinceDays: 1 });
  t.mock.timers.setTime(now + 3_600_000);
  failing = true;
  const result = await collectContent(store, graph, PAGE, {
    maxRequests: 5,
    sinceDays: 1,
  });
  const viewers = store
    .all("SELECT viewers FROM post_metrics ORDER BY read_at")
    .map((row) => row.viewers);
  return { result, viewers };
}

for (const [limit, error] of [
  ["app", { code: 4, message: "Request limit reached", is_transient: true }],
  ["Page", { code: 80001, message: "Too many calls to this Page account" }],
])
  test(`reaching Meta's ${limit} rate limit stops the sync and keeps the viewers read before`, async (t) => {
    const { result, viewers } = await syncTwice(t, error);

    assert.equal(result.status, "error");
    assert.deepEqual(viewers, [500]);
  });

test("posts are still read without viewers when the token lacks read_insights", async (t) => {
  const { result, viewers } = await syncTwice(t, {
    code: 10,
    message: "Requires read_insights permission",
  });

  assert.equal(result.status, "complete");
  assert.match(result.notice, /read_insights/);
  assert.deepEqual(viewers, [500, null]);
});
