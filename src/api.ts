import { requestUrl, type RequestUrlResponse } from "obsidian";
import type { AnalyticsTable, Resource, Row, Scope } from "./types";

export function counter(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export class AuthError extends Error {
  constructor(message = "API Token 无效或已过期") {
    super(message);
    this.name = "AuthError";
  }
}

export class ApiError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message || `Cloudflare API 请求失败 (${status})`);
    this.name = "ApiError";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export class CloudflareApi {
  private retryAt = 0;
  private catalog?: Set<string>;
  private httpColumns?: Set<string>;
  private token: string;

  constructor(token: string) {
    this.token = token.trim().replace(/^Bearer\s+/i, "");
  }

  setToken(token: string): void {
    this.token = token.trim().replace(/^Bearer\s+/i, "");
    this.catalog = undefined;
    this.httpColumns = undefined;
    this.retryAt = 0;
  }

  hasToken(): boolean {
    return this.token.length > 0;
  }

  async rawRequest(path: string, body?: unknown): Promise<RequestUrlResponse> {
    if (!this.token) throw new AuthError("请先在插件设置中配置 Cloudflare 只读 API Token");
    if (this.retryAt > Date.now()) throw new ApiError(429, "触发 Cloudflare API 频率限制，请稍后重试");

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await requestUrl({
          url: "https://api.cloudflare.com/client/v4" + path,
          method: body !== undefined ? "POST" : "GET",
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          throw: false,
        });

        if (res.status === 429) {
          const retry = res.headers["retry-after"] || res.headers["Retry-After"];
          if (retry) {
            this.retryAt = Number.isFinite(+retry)
              ? Date.now() + Number(retry) * 1000
              : Date.parse(retry);
          }
        }

        return res;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) {
          await sleep(400 * (attempt + 1));
          continue;
        }
      }
    }

    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private async call<T = Resource[]>(path: string, body?: unknown): Promise<{
    result?: T;
    result_info?: { total_pages?: number; total_count?: number };
    data?: Row[];
    datasets?: { name: string }[];
  }> {
    const res = await this.rawRequest(path, body);
    if (res.status === 401) throw new AuthError();
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError(res.status);
    }
    return res.json;
  }

  async list(path: string): Promise<Resource[]> {
    const rows: Resource[] = [];
    for (let page = 1; ; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const pagePath = page > 1 ? `${path}${sep}page=${page}` : path;
      const { result, result_info: info } = await this.call<Resource[]>(pagePath);
      if (!Array.isArray(result)) throw new ApiError(502);
      rows.push(...result);
      if (
        !info ||
        (info.total_count != null
          ? rows.length >= info.total_count
          : page >= (info.total_pages ?? 1))
      ) {
        return rows;
      }
      if (!result.length || page >= 50) return rows;
    }
  }

  async listAccounts(): Promise<Resource[]> {
    return this.list("/accounts?per_page=50");
  }

  async zone(accountId: string, zoneId: string): Promise<Resource | undefined> {
    const { result } = await this.call<Resource & { account?: { id: string } }>("/zones/" + zoneId);
    if (result?.id === zoneId && result.account?.id === accountId && result.name) {
      return { id: zoneId, name: result.name };
    }
    return undefined;
  }

  async inspect(accountId: string): Promise<void> {
    const res = await this.rawRequest(
      "/analytics/sql/introspection?account_tag=" +
        accountId +
        "&include_wae=false&include_lex=false&include_attributes=true",
    );
    if (res.status < 200 || res.status >= 300) return;
    const body = res.json as {
      datasets?: {
        name: string;
        attributes?: { name?: string }[];
        columns?: { name?: string }[];
        fields?: { name?: string }[];
      }[];
    };
    const ds = body?.datasets ?? [];
    this.catalog = new Set(ds.map((d) => d.name));
    const httpDs = ds.find((d) => d.name === "events.httpRequests");
    const rawCols = httpDs?.attributes ?? httpDs?.columns ?? httpDs?.fields ?? [];
    const names = rawCols.map((c) => c?.name).filter((n): n is string => Boolean(n));
    if (names.length > 0) {
      this.httpColumns = new Set(names);
    }
  }

  findHttpColumn(pattern: RegExp): string | undefined {
    if (!this.httpColumns) return undefined;
    for (const col of this.httpColumns) {
      if (pattern.test(col)) return col;
    }
    return undefined;
  }

  async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T | undefined> {
    const res = await this.rawRequest("/graphql", { query, variables });
    if (res.status === 401) throw new AuthError();
    if (res.status < 200 || res.status >= 300) return undefined;
    const body = res.json as { data?: T; errors?: unknown[] };
    if (body?.data) return body.data;
    return undefined;
  }

  async sql(
    scope: Scope,
    table: AnalyticsTable,
    fields: string,
    from: number,
    to: number,
    clause = "",
    filter = "",
    params: Record<string, string> = {},
  ): Promise<Row[]> {
    const name = "events." + table;
    if (this.catalog?.size && !this.catalog.has(name)) {
      throw new ApiError(404);
    }
    const query =
      "SELECT " +
      fields +
      " FROM " +
      name +
      " WHERE timestamp >= $since AND timestamp < $until" +
      (filter ? " AND " + filter : "") +
      (clause ? " " + clause : "") +
      " FORMAT JSON";

    const fmtDate = (d: number) => new Date(d).toISOString().replace(/\.\d+Z$/, "Z");
    const { data } = await this.call("/analytics/sql", {
      query,
      scope,
      params: { since: fmtDate(from), until: fmtDate(to), ...params },
    });
    if (!Array.isArray(data)) throw new ApiError(502);
    return data;
  }
}

export async function optional<T>(promise: Promise<T>): Promise<T | undefined> {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof AuthError) throw e;
    return undefined;
  }
}
