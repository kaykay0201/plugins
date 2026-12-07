import type { Warehouse } from "../database.js";
import { type Graph, graphTime } from "../graph.js";
import { Attempt, commit, cycleLower, load, message } from "./state.js";

interface State {
  phase: "idle" | "listing" | "messages";
  /** Start of the last completed cycle: activity before it has been read. */
  watermark: number | null;
  cycleStarted: number | null;
  /** Conversations updated before this are skipped; null reads all history. */
  lower: number | null;
  after: string | null;
  queue: string[];
}

/** Meta's notices in the message text when a chat starts from an ad or a Page comment. */
function marker(text: string): string | null {
  if (/đã trả lời một quảng cáo|replied to an ad/i.test(text)) return "ads";
  if (
    /phản hồi bình luận của người dùng về bài viết trên Trang|replying to a comment/i.test(
      text,
    )
  )
    return "comment";
  return null;
}

function phones(text: string): string[] {
  return [
    ...new Set(
      (text.match(/(?:\+84|0)(?:[ .-]?\d){9,10}/g) ?? [])
        .map((value) => value.replace(/\D/g, "").replace(/^84/, "0"))
        .filter((value) => /^0\d{9,10}$/.test(value)),
    ),
  ];
}

/**
 * Reads a Page's inbox in resumable cycles: list every conversation, queue those updated
 * since the last watermark (minus an overlap), read their messages newest first down to
 * that point, then move the watermark to the cycle start. Each Graph response is stored
 * with the next state in one transaction, so a run that stops resumes where it left off.
 */
export async function collectInbox(
  store: Warehouse,
  graph: Graph,
  page: { id: string; name: string; token: string },
  input: { maxRequests: number; sinceDays?: number },
) {
  const attempt = new Attempt(store, page.id, "inbox");
  let { state, version } = load<State>(store, page.id, "inbox");
  try {
    store.run(
      "INSERT INTO pages VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,updated_at=excluded.updated_at",
      page.id,
      page.name,
      Date.now(),
    );
    if (!state || state.phase === "idle") {
      const now = Date.now();
      const watermark = state?.watermark ?? null;
      state = {
        phase: "listing",
        watermark,
        cycleStarted: now,
        lower: cycleLower(now, watermark, input.sinceDays),
        after: null,
        queue: [],
      };
    }
    while (attempt.requests < input.maxRequests && state.phase !== "idle") {
      const next: State = structuredClone(state);
      attempt.requests++;
      if (next.phase === "listing") {
        const response = await graph.list(
          `/${page.id}/conversations`,
          page.token,
          { fields: "id,updated_time", limit: 100 },
          next.after,
        );
        const threads: [string, number][] = [];
        for (const item of response.data) {
          const updatedAt = graphTime(item.updated_time);
          if (typeof item.id !== "string" || updatedAt === null)
            throw new Error("Meta trả về hội thoại không hợp lệ.");
          threads.push([item.id, updatedAt]);
          if (
            (next.lower === null || updatedAt >= next.lower) &&
            !next.queue.includes(item.id)
          )
            next.queue.push(item.id);
        }
        next.after = response.after;
        if (!response.after) next.phase = "messages";
        const complete = finish(next);
        version = commit(
          store,
          page.id,
          "inbox",
          version,
          next,
          complete,
          () => {
            for (const [id, updatedAt] of threads)
              upsertThread(store, page.id, id, updatedAt);
          },
        );
      } else {
        const conversationId = next.queue[0]!;
        const response = await graph.list(
          `/${conversationId}/messages`,
          page.token,
          { fields: "id,created_time,from,message,attachments", limit: 100 },
          next.after,
        );
        const messages = response.data.map((item) => {
          const createdAt = graphTime(item.created_time);
          if (typeof item.id !== "string" || createdAt === null)
            throw new Error("Meta trả về tin nhắn không hợp lệ.");
          const from = (item.from as { id?: string } | undefined)?.id;
          return {
            id: item.id,
            createdAt,
            senderId: from ?? null,
            direction: !from
              ? "unknown"
              : from === page.id
                ? "outbound"
                : "inbound",
            text: typeof item.message === "string" ? item.message : "",
            hasAttachments: Boolean(
              (item.attachments as { data?: unknown[] } | undefined)?.data
                ?.length,
            ),
          };
        });
        // Messages come newest first; older pages hold nothing this cycle needs.
        const reachedLower =
          next.lower !== null &&
          messages.some((m) => m.createdAt < next.lower!);
        if (response.after && !reachedLower) next.after = response.after;
        else {
          next.queue.shift();
          next.after = null;
        }
        const complete = finish(next);
        version = commit(
          store,
          page.id,
          "inbox",
          version,
          next,
          complete,
          () => {
            for (const m of messages) {
              upsertThread(store, page.id, conversationId, m.createdAt);
              store.run(
                `INSERT INTO messages VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(page_id,id) DO UPDATE SET
                conversation_id=excluded.conversation_id,created_at=excluded.created_at,sender_id=excluded.sender_id,
                direction=excluded.direction,text=excluded.text,has_attachments=excluded.has_attachments,marker=excluded.marker`,
                page.id,
                m.id,
                conversationId,
                m.createdAt,
                m.senderId,
                m.direction,
                m.text,
                Number(m.hasAttachments),
                marker(m.text),
              );
              store.run(
                "DELETE FROM message_phones WHERE page_id=? AND message_id=?",
                page.id,
                m.id,
              );
              if (m.direction === "inbound")
                for (const phone of phones(m.text))
                  store.run(
                    "INSERT INTO message_phones VALUES(?,?,?)",
                    page.id,
                    m.id,
                    phone,
                  );
            }
          },
        );
      }
      state = next;
    }
    const status = state.phase === "idle" ? "complete" : "partial";
    attempt.finish(status);
    return {
      pageId: page.id,
      status,
      requests: attempt.requests,
      queued: state.queue.length,
    };
  } catch (error) {
    attempt.finish("error", message(error));
    return {
      pageId: page.id,
      status: "error",
      requests: attempt.requests,
      error: message(error),
    };
  }
}

function upsertThread(
  store: Warehouse,
  pageId: string,
  id: string,
  updatedAt: number,
) {
  store.run(
    `INSERT INTO conversations VALUES(?,?,?) ON CONFLICT(page_id,id) DO UPDATE SET
      updated_at=max(conversations.updated_at,excluded.updated_at)`,
    pageId,
    id,
    updatedAt,
  );
}

/** Closes the cycle when every queued conversation is read; returns the new watermark. */
function finish(state: State): number | null {
  if (state.phase !== "messages" || state.queue.length) return null;
  state.phase = "idle";
  state.watermark = state.cycleStarted;
  state.cycleStarted = null;
  state.lower = null;
  state.after = null;
  return state.watermark;
}
