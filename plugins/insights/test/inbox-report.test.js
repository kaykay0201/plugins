import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxReport, judge, readThread } from "../dist/inbox.js";
import { addMessage, openWarehouse, PAGE, TIMEZONE } from "./helpers.js";

test("unjudged counts every chat without a judgement, past the 100 judgements listed", (t) => {
  const store = openWarehouse(t);
  const start = "2026-06-01";
  for (let i = 0; i < 105; i++) {
    addMessage(store, `chat${i}`, `m${i}`, "2026-06-01T10:00:00+07:00");
    if (i < 2) continue; // Two chats stay unjudged.
    const { contextHash } = readThread(store, TIMEZONE, {
      pageId: PAGE.id,
      conversationId: `chat${i}`,
      start,
      limit: 50,
      fullHistory: false,
    });
    judge(store, {
      contextHash,
      negative: false,
      spam: false,
      priority: "normal",
      nextStep: "Không cần",
      evidence: [{ messageId: `m${i}`, quote: "xin chào" }],
    });
  }

  const report = inboxReport(store, TIMEZONE, {
    pageId: PAGE.id,
    start,
    limit: 30,
    offset: 0,
    waitMinutes: 30,
  });

  assert.equal(report.judged.length, 100);
  assert.equal(report.unjudged, 2);
});
