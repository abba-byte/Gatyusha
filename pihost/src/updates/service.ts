import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { updateMaintenance } from "./maintenance.ts";

export const UPDATE_REPO = "abba-byte/Gatyusha";
export const currentVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  .version as string;
export function compareVersions(left: string, right: string): number | null {
  const parse = (value: string) => /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value)?.slice(1).map(Number);
  const a = parse(left),
    b = parse(right);
  if (!a || !b || a.concat(b).some((v) => !Number.isSafeInteger(v))) return null;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]! ? 1 : -1;
  return 0;
}
export class UpdateService {
  private cached: { at: number; value: Record<string, unknown> } | undefined;
  constructor(
    readonly pool: Pool,
    private readonly socket = process.env.GATYUSHA_UPDATE_SOCKET,
    private readonly runtimeIdle = () => true,
  ) {}
  private control<T>(route: string, body?: unknown): Promise<T> {
    if (!this.socket) return Promise.reject(new Error("更新器未连接，请先按部署说明启用更新服务"));
    return new Promise((resolve, reject) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const request = http.request(
        {
          socketPath: this.socket,
          path: route,
          method: bytes ? "POST" : "GET",
          timeout: 35_000,
          headers: bytes ? { "Content-Type": "application/json", "Content-Length": bytes.length } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1024 * 1024) res.destroy(new Error("更新器响应过大"));
            else chunks.push(chunk);
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              const value = JSON.parse(Buffer.concat(chunks).toString());
              if ((res.statusCode ?? 500) >= 400)
                reject(Object.assign(new Error(value.error ?? "更新器请求失败"), { status: res.statusCode }));
              else resolve(value);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      request.on("error", reject);
      request.on("timeout", () => request.destroy(new Error("更新器请求超时")));
      request.end(bytes);
    });
  }
  async check(force = false): Promise<Record<string, unknown>> {
    if (this.socket) {
      try {
        const status = await this.control<Record<string, unknown>>("/status" + (force ? "?force=1" : ""));
        const job = status.job as Record<string, unknown> | undefined;
        return {
          ...status,
          ...(job?.phase === "waiting" ? { job: this.withWaiting(job) } : {}),
          current: currentVersion,
        };
      } catch (error) {
        return this.fallback(force, (error as Error).message);
      }
    }
    return this.fallback(force, "本分支已禁用在线更新；请拉取仓库源码后执行 docker compose build gatyusha && docker compose up -d gatyusha 手动升级");
  }
  private async fallback(force: boolean, reason: string) {
    const base = {
      current: currentVersion,
      repo: UPDATE_REPO,
      mode: this.socket ? "docker" : "source",
      has_update: false,
      comparable: compareVersions(currentVersion, currentVersion) !== null,
      can_apply: false,
      reason,
    };
    if (!force && this.cached && Date.now() - this.cached.at < 1_800_000) return { ...base, ...this.cached.value };
    try {
      const response = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Gatyusha-Updater" },
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 404) return base;
      if (!response.ok) throw new Error("GitHub " + response.status);
      const release = (await response.json()) as {
        tag_name: string;
        draft: boolean;
        prerelease: boolean;
        body: string;
        html_url: string;
        published_at: string;
      };
      if (release.draft || release.prerelease) throw new Error("不是正式发布版本");
      const compared = compareVersions(release.tag_name, currentVersion);
      const value = {
        latest: release.tag_name,
        notes: release.body,
        html_url: `https://github.com/${UPDATE_REPO}/releases/tag/` + encodeURIComponent(release.tag_name),
        published_at: release.published_at,
        has_update: compared !== null && compared > 0,
        comparable: compared !== null,
      };
      this.cached = { at: Date.now(), value };
      return { ...base, ...value };
    } catch (error) {
      return { ...base, error: (error as Error).message };
    }
  }
  async job(): Promise<Record<string, unknown>> {
    const job = await this.control<Record<string, unknown>>("/job");
    return job.phase === "waiting" ? this.withWaiting(job) : job;
  }
  private withWaiting(job: Record<string, unknown>) {
    return { ...job, waiting: { ...updateMaintenance.diagnostics(), runtime_busy: !this.runtimeIdle() } };
  }
  apply(version: unknown) {
    if (typeof version !== "string" || compareVersions(version, currentVersion) !== 1)
      throw Object.assign(new Error("请选择高于当前版本的正式 Release"), { status: 400 });
    return this.control("/apply", { version });
  }
  cancel(id: unknown) {
    if (typeof id !== "string" || !/^\w{24}$/.test(id)) throw Object.assign(new Error("无效更新作业"), { status: 400 });
    return this.control("/cancel", { id });
  }
  authenticated(secret: unknown): boolean {
    if (!this.socket || typeof secret !== "string") return false;
    try {
      const expected = Buffer.from(readFileSync(path.join(path.dirname(this.socket), "token"), "utf8")),
        received = Buffer.from(secret);
      return expected.length === received.length && timingSafeEqual(expected, received);
    } catch {
      return false;
    }
  }
  async prepare(job: unknown): Promise<boolean> {
    if (typeof job !== "string" || !/^\w{24}$/.test(job))
      throw Object.assign(new Error("无效更新作业"), { status: 400 });
    const state = await this.job();
    if (state.id !== job || state.phase !== "waiting") return false;
    return updateMaintenance.prepare(job, async () => {
      const active = (
        await this.pool.query(
          "SELECT 1 FROM tasks WHERE (status='running' OR queued) AND NOT paused AND status IN('created','running') AND deleted_at IS NULL AND NOT archived LIMIT 1",
        )
      ).rowCount;
      const reports = (await this.pool.query("SELECT 1 FROM finding_report_jobs WHERE state='running' LIMIT 1"))
        .rowCount;
      return !active && !reports && this.runtimeIdle();
    });
  }
}
