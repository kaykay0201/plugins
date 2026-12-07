import { setTimeout as sleep } from "node:timers/promises";

export class GraphError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    /** No usable answer from Meta; after a write the outcome is unknown. */
    readonly network = false,
    /** Too many calls: any other request now would be refused as well. */
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

const RETRIES = 3;

/** Meta's error codes for "try again later": rate limits and temporary failures. */
const TRANSIENT = new Set([1, 2, 4, 17, 32, 341, 613]);

/** Meta's error codes for too many calls by an app, user, Page or ad account. */
function isRateLimit(code: number | undefined) {
  return (
    code !== undefined &&
    ([4, 17, 32, 341, 613].includes(code) || (code >= 80000 && code <= 80014))
  );
}

function explain(code: number | undefined, message: string) {
  if (code === 190)
    return "Token Meta đã hết hạn hoặc bị thu hồi. Cập nhật token trong kết nối của plugin.";
  if (code === 10 || (code !== undefined && code >= 200 && code < 300))
    return `Token chưa đủ quyền cho thao tác này: ${message}`;
  return message;
}

export interface GraphList {
  data: Record<string, unknown>[];
  after: string | null;
}

/**
 * Graph API over HTTPS with the token in the Authorization header only. Reads retry on
 * rate limits and temporary errors; writes never retry, and a lost connection during a
 * write is reported as ambiguous.
 */
export class Graph {
  constructor(
    private readonly version: string,
    private readonly signal?: AbortSignal,
  ) {}

  async get(path: string, token: string, params: Record<string, unknown> = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.request("GET", path, token, params);
      } catch (error) {
        const retry =
          error instanceof GraphError &&
          (error.network ||
            (error.code !== undefined && TRANSIENT.has(error.code)));
        if (!retry || attempt >= RETRIES) throw error;
        await sleep(Math.min(2000, 200 * 2 ** attempt), undefined, {
          signal: this.signal,
        });
      }
    }
  }

  async list(
    path: string,
    token: string,
    params: Record<string, unknown>,
    after: string | null,
  ): Promise<GraphList> {
    const response = await this.get(path, token, {
      ...params,
      after: after ?? undefined,
    });
    if (!Array.isArray(response.data))
      throw new GraphError("Meta trả về danh sách không hợp lệ.");
    const paging = response.paging as
      { next?: string; cursors?: { after?: string } } | undefined;
    return {
      data: response.data as Record<string, unknown>[],
      after:
        paging?.next && paging.cursors?.after ? paging.cursors.after : null,
    };
  }

  post(path: string, token: string, fields: Record<string, unknown>) {
    return this.request("POST", path, token, fields);
  }

  private async request(
    method: "GET" | "POST",
    path: string,
    token: string,
    params: Record<string, unknown>,
  ) {
    if (
      !/^\/[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(path) ||
      path.includes("..")
    )
      throw new GraphError("Đường dẫn Graph không hợp lệ.");
    const url = new URL(`https://graph.facebook.com/${this.version}${path}`);
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params))
      if (value !== undefined && value !== null)
        (method === "GET" ? url.searchParams : body).set(
          key,
          typeof value === "object" ? JSON.stringify(value) : String(value),
        );
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(method === "POST"
            ? { "Content-Type": "application/x-www-form-urlencoded" }
            : {}),
        },
        body: method === "POST" ? body : undefined,
        redirect: "error",
        signal: this.signal
          ? AbortSignal.any([this.signal, AbortSignal.timeout(30000)])
          : AbortSignal.timeout(30000),
      });
      text = await response.text();
    } catch {
      this.signal?.throwIfAborted();
      throw new GraphError(
        method === "GET"
          ? "Không kết nối được Meta."
          : "Mất kết nối khi gửi thay đổi tới Meta; kết quả chưa rõ.",
        undefined,
        true,
      );
    }
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(text);
    } catch {
      throw new GraphError(
        "Meta trả về dữ liệu không phải JSON.",
        undefined,
        true,
      );
    }
    const failure = value.error as
      { message?: string; code?: number; is_transient?: boolean } | undefined;
    if (!response.ok || failure) {
      const code = failure?.is_transient
        ? 2
        : (failure?.code ?? (response.status >= 500 ? 2 : undefined));
      throw new GraphError(
        explain(failure?.code, failure?.message ?? `HTTP ${response.status}`),
        code,
        false,
        isRateLimit(failure?.code),
      );
    }
    return value;
  }
}

/** Graph times look like 2026-11-29T03:00:00+0000. */
export function graphTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const at = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(at) ? at : null;
}
