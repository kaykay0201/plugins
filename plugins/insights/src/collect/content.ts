import type { Warehouse } from "../database.js";
import { type Graph, GraphError, graphTime } from "../graph.js";
import { Attempt, commit, cycleLower, load, message } from "./state.js";

const FIELDS =
  "id,message,created_time,permalink_url,is_published,reactions.summary(true).limit(0),comments.summary(true).limit(0),shares";
const METRICS =
  "insights.metric(post_total_media_view_unique,post_media_view,post_video_views)";

interface State {
  phase: "idle" | "listing";
  watermark: number | null;
  cycleStarted: number | null;
  lower: number | null;
  after: string | null;
  /** Whether the Page token may read post insights; learned on the first request. */
  insights: boolean;
}

const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

function metric(post: Record<string, unknown>, name: string) {
  const rows = (
    post.insights as
      { data?: { name?: string; values?: { value?: unknown }[] }[] } | undefined
  )?.data;
  return count(rows?.find((row) => row.name === name)?.values?.[0]?.value);
}

/**
 * Reads a Page's posts newest first with lifetime reactions, comments, shares, viewers,
 * views and video views, back to the last watermark (or sinceDays on a new cycle).
 * Without the read_insights permission the counts come without viewers and views.
 */
export async function collectContent(
  store: Warehouse,
  graph: Graph,
  page: { id: string; name: string; token: string },
  input: { maxRequests: number; sinceDays?: number },
) {
  const attempt = new Attempt(store, page.id, "content");
  let { state, version } = load<State>(store, page.id, "content");
  let notice: string | null = null;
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
        insights: true,
      };
    }
    while (attempt.requests < input.maxRequests && state.phase !== "idle") {
      const next: State = structuredClone(state);
      attempt.requests++;
      const read = (insights: boolean) =>
        graph.list(
          `/${page.id}/posts`,
          page.token,
          { fields: insights ? `${FIELDS},${METRICS}` : FIELDS, limit: 100 },
          next.after,
        );
      let response;
      try {
        response = await read(next.insights);
      } catch (error) {
        if (
          !next.insights ||
          !(error instanceof GraphError) ||
          error.network ||
          error.rateLimited
        )
          throw error;
        next.insights = false;
        notice = `Không đọc được người xem/lượt xem: ${error.message}`;
        response = await read(false);
      }
      const readAt = Date.now();
      const posts: {
        id: string;
        publishedAt: number;
        text: string;
        url: string | null;
        reactions: number | null;
        comments: number | null;
        shares: number | null;
        viewers: number | null;
        views: number | null;
        videoViews: number | null;
      }[] = [];
      let reachedLower = false;
      for (const item of response.data) {
        const publishedAt = graphTime(item.created_time);
        if (typeof item.id !== "string" || publishedAt === null)
          throw new Error("Meta trả về bài viết không hợp lệ.");
        if (next.lower !== null && publishedAt < next.lower) {
          reachedLower = true;
          continue;
        }
        if (item.is_published === false) continue;
        posts.push({
          id: item.id,
          publishedAt,
          text: typeof item.message === "string" ? item.message : "",
          url:
            typeof item.permalink_url === "string" ? item.permalink_url : null,
          reactions: count(
            (item.reactions as { summary?: { total_count?: unknown } })?.summary
              ?.total_count,
          ),
          comments: count(
            (item.comments as { summary?: { total_count?: unknown } })?.summary
              ?.total_count,
          ),
          shares: count(
            (item.shares as { count?: unknown } | undefined)?.count,
          ),
          viewers: metric(item, "post_total_media_view_unique"),
          views: metric(item, "post_media_view"),
          videoViews: metric(item, "post_video_views"),
        });
      }
      let complete: number | null = null;
      if (response.after && !reachedLower) next.after = response.after;
      else {
        complete = next.cycleStarted;
        Object.assign(next, {
          phase: "idle",
          watermark: next.cycleStarted,
          cycleStarted: null,
          lower: null,
          after: null,
        });
      }
      version = commit(
        store,
        page.id,
        "content",
        version,
        next,
        complete,
        () => {
          for (const post of posts) {
            store.run(
              `INSERT INTO posts VALUES(?,?,?,?,?) ON CONFLICT(page_id,id) DO UPDATE SET
              published_at=excluded.published_at,text=excluded.text,url=coalesce(excluded.url,posts.url)`,
              page.id,
              post.id,
              post.publishedAt,
              post.text,
              post.url,
            );
            store.run(
              "INSERT OR REPLACE INTO post_metrics VALUES(?,?,?,?,?,?,?,?,?)",
              page.id,
              post.id,
              readAt,
              post.reactions,
              post.comments,
              post.shares,
              post.viewers,
              post.views,
              post.videoViews,
            );
          }
        },
      );
      state = next;
    }
    const status = state.phase === "idle" ? "complete" : "partial";
    attempt.finish(status);
    return { pageId: page.id, status, requests: attempt.requests, notice };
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
