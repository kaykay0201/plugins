import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, readThread } from "../dist/inbox.js";
import { addMessage, openWarehouse, PAGE, TIMEZONE } from "./helpers.js";

const read = (store) =>
  readThread(store, TIMEZONE, {
    pageId: PAGE.id,
    conversationId: "chat",
    start: "2026-06-01",
    limit: 1,
    fullHistory: false,
  });

const save = (store, contextHash) =>
  judge(store, {
    contextHash,
    negative: true,
    spam: false,
    priority: "urgent",
    nextStep: "Gọi lại cho khách",
    evidence: [{ messageId: "m1", quote: "hàng lỗi" }],
  });

test("reading an unchanged chat again keeps its judgement", (t) => {
  const store = openWarehouse(t);
  addMessage(store, "chat", "m1", "2026-06-01T10:00:00+07:00", "hàng lỗi rồi");
  const { id } = save(store, read(store).contextHash);

  read(store);

  assert.deepEqual(
    store.all("SELECT id FROM judgements").map((row) => row.id),
    [id],
  );
});

test("reading a chat again notices that older messages arrived since", (t) => {
  const store = openWarehouse(t);
  addMessage(store, "chat", "m1", "2026-06-01T10:00:00+07:00", "hàng lỗi rồi");
  const first = read(store);
  addMessage(store, "chat", "m0", "2026-06-01T09:00:00+07:00");

  const second = read(store);

  assert.equal(second.contextHash, first.contextHash);
  assert.equal(save(store, second.contextHash).partial, true);
});
