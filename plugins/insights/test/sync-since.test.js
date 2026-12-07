import assert from "node:assert/strict";
import { test } from "node:test";
import { collectContent } from "../dist/collect/content.js";
import { collectInbox } from "../dist/collect/inbox.js";
import { fakeMeta, openWarehouse, PAGE, setClock } from "./helpers.js";

// The last sync was on 1 June; the next one, ten days later, asks for one day.
const LAST_SYNC = "2026-06-01T10:00:00+0700";
const IN_THE_GAP = "2026-06-06T10:00:00+0700";
const NOW = "2026-06-11T10:00:00+07:00";

test("a short sinceDays still reads chats since the last inbox sync", async (t) => {
  const store = openWarehouse(t);
  let chats = [];
  const graph = fakeMeta(t, (_method, path) =>
    path === "/1/conversations"
      ? { data: chats }
      : {
          data: [
            {
              id: "m1",
              created_time: IN_THE_GAP,
              from: { id: "9" },
              message: "còn hàng không",
            },
          ],
        },
  );
  setClock(t, LAST_SYNC);
  await collectInbox(store, graph, PAGE, { maxRequests: 30 });
  t.mock.timers.setTime(Date.parse(NOW));
  chats = [{ id: "chat", updated_time: IN_THE_GAP }];

  const result = await collectInbox(store, graph, PAGE, {
    maxRequests: 30,
    sinceDays: 1,
  });

  assert.equal(result.status, "complete");
  assert.deepEqual(
    store.all("SELECT id FROM messages").map((row) => row.id),
    ["m1"],
  );
});

test("a short sinceDays still reads posts since the last content sync", async (t) => {
  const store = openWarehouse(t);
  let posts = [];
  const graph = fakeMeta(t, () => ({ data: posts }));
  setClock(t, LAST_SYNC);
  await collectContent(store, graph, PAGE, { maxRequests: 30 });
  t.mock.timers.setTime(Date.parse(NOW));
  posts = [{ id: "1_2", created_time: IN_THE_GAP, message: "Hàng mới về" }];

  const result = await collectContent(store, graph, PAGE, {
    maxRequests: 30,
    sinceDays: 1,
  });

  assert.equal(result.status, "complete");
  assert.deepEqual(
    store.all("SELECT id FROM posts").map((row) => row.id),
    ["1_2"],
  );
});

test("sinceDays past the last sync reads further back", async (t) => {
  const store = openWarehouse(t);
  let posts = [];
  const graph = fakeMeta(t, () => ({ data: posts }));
  setClock(t, LAST_SYNC);
  await collectContent(store, graph, PAGE, { maxRequests: 30 });
  t.mock.timers.setTime(Date.parse(NOW));
  posts = [{ id: "1_1", created_time: "2026-05-20T10:00:00+0700" }];

  await collectContent(store, graph, PAGE, { maxRequests: 30, sinceDays: 30 });

  assert.deepEqual(
    store.all("SELECT id FROM posts").map((row) => row.id),
    ["1_1"],
  );
});
