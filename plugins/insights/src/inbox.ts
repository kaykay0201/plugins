import { createHash, randomUUID } from "node:crypto";
import type { Warehouse } from "./database.js";
import { freshness } from "./status.js";
import { period } from "./time.js";

const tier = `CASE WHEN sum(direction='inbound')<=1 THEN 'ghost' WHEN sum(direction='inbound')=2 THEN 'light'
  WHEN sum(direction='inbound')<=4 THEN 'warming' ELSE 'deep' END`;

const inboxUrl = (pageId: string, conversationId: string) =>
  `https://www.facebook.com/${encodeURIComponent(pageId)}/inbox/?selected_item_id=${encodeURIComponent(conversationId)}`;

/**
 * One Page and period: message counts, engagement tier by inbound messages in the period
 * (ghost 0–1, light 2, warming 3–4, deep 5+), phone numbers customers wrote, chats
 * waiting for a reply and the latest AI judgement of each chat.
 */
export function inboxReport(
  store: Warehouse,
  timezone: string,
  input: {
    pageId: string;
    start?: string;
    end?: string;
    limit: number;
    offset: number;
    waitMinutes: number;
  },
) {
  const p = period(timezone, input.start, input.end);
  const page = input.pageId;
  const inPeriod = "page_id=?1 AND created_at>=?2 AND created_at<?3";
  const summary = store.get(
    `SELECT count(*) AS messages,count(DISTINCT conversation_id) AS conversations,
      coalesce(sum(direction='inbound'),0) AS inbound,coalesce(sum(direction='outbound'),0) AS outbound,
      coalesce(sum(direction='unknown'),0) AS unknown_direction,
      (SELECT count(DISTINCT f.phone) FROM message_phones f JOIN messages x ON x.page_id=f.page_id AND x.id=f.message_id
        WHERE x.page_id=?1 AND x.created_at>=?2 AND x.created_at<?3) AS phones
    FROM messages WHERE ${inPeriod}`,
    page,
    p.from,
    p.to,
  );
  const tiers = store.all(
    `SELECT tier,count(*) AS conversations FROM (SELECT ${tier} AS tier FROM messages WHERE ${inPeriod} GROUP BY conversation_id)
    GROUP BY tier`,
    page,
    p.from,
    p.to,
  );
  const threads = store.all(
    `SELECT conversation_id,count(*) AS messages,sum(direction='inbound') AS inbound,sum(direction='outbound') AS outbound,
      max(created_at) AS last_at,${tier} AS tier,
      CASE WHEN max(marker='ads') AND NOT max(marker='comment') THEN 'ads'
        WHEN max(marker='comment') AND NOT max(marker='ads') THEN 'comment' END AS started_from,
      (SELECT group_concat(DISTINCT f.phone) FROM message_phones f JOIN messages x ON x.page_id=f.page_id AND x.id=f.message_id
        WHERE x.page_id=?1 AND x.conversation_id=m.conversation_id AND x.created_at>=?2 AND x.created_at<?3) AS phones
    FROM messages m WHERE ${inPeriod}
    GROUP BY conversation_id ORDER BY last_at DESC,conversation_id LIMIT ?4 OFFSET ?5`,
    page,
    p.from,
    p.to,
    input.limit + 1,
    input.offset,
  );
  // As of the end of the period: chats whose latest message is from the customer.
  const asOf = Math.min(Date.now(), p.to);
  const waiting = store.all(
    `SELECT conversation_id,last_inbound_at,last_reply_at,last_inbound_at=last_reply_at AS order_unclear
    FROM (SELECT conversation_id,max(CASE WHEN direction='inbound' THEN created_at END) AS last_inbound_at,
        max(CASE WHEN direction<>'inbound' THEN created_at END) AS last_reply_at
      FROM messages WHERE page_id=? AND created_at<? GROUP BY conversation_id)
    WHERE last_inbound_at>=coalesce(last_reply_at,-1) AND last_inbound_at<=?
    ORDER BY last_inbound_at LIMIT 200`,
    page,
    asOf,
    asOf - input.waitMinutes * 60000,
  );
  const judged = store.all(
    `SELECT j.conversation_id,j.negative,j.spam,j.priority,j.next_step,j.evidence,j.created_at,c.partial,
      (SELECT max(created_at) FROM messages m WHERE m.page_id=j.page_id AND m.conversation_id=j.conversation_id)>c.newest_at AS stale
    FROM judgements j JOIN review_contexts c ON c.hash=j.context_hash
    WHERE j.page_id=?1
      AND j.created_at=(SELECT max(created_at) FROM judgements k WHERE k.page_id=j.page_id AND k.conversation_id=j.conversation_id)
      AND j.conversation_id IN (SELECT conversation_id FROM messages WHERE ${inPeriod})
    ORDER BY CASE j.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,j.created_at DESC
    LIMIT 100`,
    page,
    p.from,
    p.to,
  );
  const unjudged = store.get(
    `SELECT count(DISTINCT conversation_id) AS conversations FROM messages m WHERE ${inPeriod}
      AND NOT EXISTS(SELECT 1 FROM judgements j WHERE j.page_id=m.page_id AND j.conversation_id=m.conversation_id)`,
    page,
    p.from,
    p.to,
  );
  const link = <T extends Record<string, unknown>>(row: T) => ({
    ...row,
    url: inboxUrl(page, String(row.conversation_id)),
  });
  return {
    pageId: page,
    period: p,
    sync: freshness(store, page).find((row) => row.dataset === "inbox") ?? null,
    summary: {
      ...summary,
      tiers: Object.fromEntries(
        tiers.map((row) => [row.tier, row.conversations]),
      ),
    },
    threads: threads.slice(0, input.limit).map(link),
    nextOffset:
      threads.length > input.limit ? input.offset + input.limit : null,
    waitingAsOf: new Date(asOf).toISOString(),
    waiting: waiting.map((row) => ({
      ...link(row),
      backlog: Number(row.last_inbound_at) < p.from,
    })),
    judged: judged.map((row) => ({
      ...link(row),
      evidence: JSON.parse(String(row.evidence)),
    })),
    unjudged: Number(unjudged?.conversations ?? 0),
  };
}

interface Selection {
  from: number;
  to: number;
  limit: number;
  before: { at: number; id: string } | null;
}

function select(
  store: Warehouse,
  page: string,
  conversation: string,
  s: Selection,
) {
  return store.all(
    `SELECT id,created_at,sender_id,direction,text,has_attachments,marker FROM messages
    WHERE page_id=?1 AND conversation_id=?2 AND created_at>=?3 AND created_at<?4
      AND (?5 IS NULL OR created_at<?5 OR (created_at=?5 AND id<?6))
    ORDER BY created_at DESC,id DESC LIMIT ?7`,
    page,
    conversation,
    s.from,
    s.to,
    s.before?.at ?? null,
    s.before?.id ?? null,
    s.limit + 1,
  );
}

const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Messages of one chat for the AI to judge, newest page first; the hash pins what was read. */
export function readThread(
  store: Warehouse,
  timezone: string,
  input: {
    pageId: string;
    conversationId: string;
    start?: string;
    end?: string;
    limit: number;
    before?: string;
    fullHistory: boolean;
  },
) {
  const p = period(timezone, input.start, input.end);
  let before: Selection["before"] = null;
  if (input.before) {
    try {
      before = JSON.parse(Buffer.from(input.before, "base64url").toString());
    } catch {
      before = null;
    }
    if (
      !before ||
      !Number.isSafeInteger(before.at) ||
      typeof before.id !== "string"
    )
      throw new Error("Con trỏ before không hợp lệ.");
  }
  const selection: Selection = {
    from: input.fullHistory ? 0 : p.from,
    to: input.fullHistory ? Number.MAX_SAFE_INTEGER : p.to,
    limit: input.limit,
    before,
  };
  const rows = select(store, input.pageId, input.conversationId, selection);
  const more = rows.length > input.limit;
  const messages = rows.slice(0, input.limit).reverse();
  const partial = more || before !== null;
  const hash = digest({
    page: input.pageId,
    conversation: input.conversationId,
    selection,
    messages,
  });
  // An upsert, because replacing the row would delete the judgements that refer to it.
  store.run(
    `INSERT INTO review_contexts VALUES(?,?,?,?,?,?,?) ON CONFLICT(hash) DO UPDATE SET
      partial=excluded.partial,created_at=excluded.created_at`,
    hash,
    input.pageId,
    input.conversationId,
    JSON.stringify(selection),
    Number(messages.at(-1)?.created_at ?? 0),
    Number(partial),
    Date.now(),
  );
  const oldest = messages[0];
  return {
    conversationId: input.conversationId,
    url: inboxUrl(input.pageId, input.conversationId),
    period: input.fullHistory ? null : p,
    messages,
    contextHash: hash,
    partial,
    before:
      more && oldest
        ? Buffer.from(
            JSON.stringify({ at: oldest.created_at, id: oldest.id }),
          ).toString("base64url")
        : null,
  };
}

export interface Judgement {
  contextHash: string;
  negative: boolean;
  spam: boolean;
  priority: "urgent" | "high" | "normal" | "low";
  nextStep: string;
  evidence: { messageId: string; quote: string }[];
}

/** Saves the AI's judgement when the chat is unchanged and every quote is in the messages read. */
export function judge(store: Warehouse, input: Judgement) {
  return store.transaction(() => {
    const context = store.get(
      "SELECT * FROM review_contexts WHERE hash=?",
      input.contextHash,
    );
    if (!context)
      throw new Error(
        "Không có ngữ cảnh này; đọc lại hội thoại bằng insights_thread.",
      );
    const page = String(context.page_id);
    const conversation = String(context.conversation_id);
    const selection: Selection = JSON.parse(String(context.selection));
    const messages = select(store, page, conversation, selection)
      .slice(0, selection.limit)
      .reverse();
    if (
      digest({ page, conversation, selection, messages }) !== input.contextHash
    )
      throw new Error("Hội thoại đã thay đổi; đọc lại rồi đánh giá lại.");
    for (const evidence of input.evidence) {
      const message = messages.find((row) => row.id === evidence.messageId);
      if (!message || !String(message.text).includes(evidence.quote))
        throw new Error(
          `Trích dẫn không khớp tin ${evidence.messageId} đã đọc.`,
        );
    }
    const id = randomUUID();
    store.run(
      "INSERT INTO judgements VALUES(?,?,?,?,?,?,?,?,?,?)",
      id,
      input.contextHash,
      page,
      conversation,
      Number(input.negative),
      Number(input.spam),
      input.priority,
      input.nextStep,
      JSON.stringify(input.evidence),
      Date.now(),
    );
    return { id, partial: Boolean(context.partial) };
  });
}
