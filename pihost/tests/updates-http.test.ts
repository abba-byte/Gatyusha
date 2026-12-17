import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { routeRequest } from "../src/api/server.ts";
import { updateMaintenance } from "../src/updates/maintenance.ts";
import { UpdateSessionLifetime } from "../src/updates/session-lifetime.ts";
const currentVersion=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8')).version as string;
const [major,minor,patch]=currentVersion.split('.').map(Number);
const nextVersion=`v${major}.${minor}.${patch!+1}`;

test("updates are authenticated, forwarded to the private controller, and gated atomically until idle", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "gatyusha-update-http-"));
  const socket = path.join(directory, "control.sock"),
    secret = "fixture-controller-secret",
    identifier = "a".repeat(24);
  let phase = "waiting",
    active = 1,
    runtimeBusy = true;
  const forwarded: any[] = [];
  await writeFile(path.join(directory, "token"), secret);
  async function state(value: string) {
    phase = value;
    await writeFile(
      path.join(directory, "job.json"),
      JSON.stringify({ id: identifier, phase, updated_at: Date.now() / 1000 }),
    );
  }
  await state("waiting");
  const control = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (chunks.length) forwarded.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.url === "/job"
          ? { id: identifier, phase }
          : req.url?.startsWith("/status")
            ? {
                current: currentVersion,
                can_apply: true,
                latest: nextVersion,
                has_update: true,
                comparable: true,
                repo: "abba-byte/Gatyusha",
                mode: "docker",
              }
            : { id: identifier, phase: "downloading" },
      ),
    );
  });
  const pool = { query: async (query: string) => ({ rowCount: query.includes("FROM tasks") ? active : 0, rows: [] }) };
  const app = createServer(
    (req, res) =>
      void routeRequest(req, res, {
        pool,
        auth: { verifyToken: async (token: string) => token === "fixture-admin" },
        conversations: { updateBusy: () => runtimeBusy },
      } as any),
  );
  const original = process.env.GATYUSHA_UPDATE_SOCKET;
  process.env.GATYUSHA_UPDATE_SOCKET = socket;
  try {
    await new Promise<void>((r) => control.listen(socket, r));
    await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
    const base = "http://127.0.0.1:" + (app.address() as any).port;
    async function call(
      route: string,
      method = "GET",
      body?: unknown,
      authenticated = true,
      headers: Record<string, string> = {},
    ) {
      const response = await fetch(base + route, {
        method,
        headers: {
          ...(authenticated ? { authorization: "Bearer fixture-admin" } : {}),
          "content-type": "application/json",
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as any };
    }
    assert.equal((await call("/api/update/check", "GET", undefined, false)).status, 401);
    assert.equal((await call("/api/update/apply", "POST", { version: nextVersion }, false)).status, 401);
    const info = await call("/api/update/check");
    assert.equal(info.body.latest, nextVersion);
    assert.equal(info.body.can_apply, true);
    assert.equal((await call("/api/update/apply", "POST", { version: "https://example.com" })).status, 400);
    assert.equal((await call("/api/update/apply", "POST", { version: "v0.2.0" })).status, 400);
    assert.equal((await call("/api/update/apply", "POST", { version: nextVersion })).status, 202);
    assert.deepEqual(forwarded.at(-1), { url: "/apply", body: { version: nextVersion } });
    assert.equal((await call("/api/update/prepare", "POST", { job: identifier }, false)).status, 401);
    const ready = () =>
      call("/api/update/prepare", "POST", { job: identifier }, false, { "x-gatyusha-updater": secret });
    assert.equal((await ready()).body.ready, false);
    active = 0;
    // A real turn can still be writing its final records after the native
    // model stream has ended. Database task flags alone are not sufficient.
    const idleSession = new UpdateSessionLifetime(updateMaintenance, { task_id:17, worker:"planner", operation:"round" });
    let closed = false;
    idleSession.attach(() => false, async () => { closed = true; });
    assert.equal((await ready()).body.ready, false);
    assert.equal(closed, false);
    const waiting = (await call("/api/update/status")).body.waiting;
    assert.equal(waiting.runtime_busy, true);
    assert.equal(waiting.sessions, 1);
    assert.equal(waiting.blockers[0].worker, "planner");
    runtimeBusy = false;
    assert.equal((await ready()).body.ready, true);
    assert.equal(closed, true);
    assert.equal((await call("/api/update/apply", "POST", { version: nextVersion })).status, 503);
    assert.equal((await call("/api/update/status")).status, 200);
    await state("cancelled");
    assert.equal((await call("/api/update/cancel", "POST", { id: identifier })).status, 202);
  } finally {
    await state("cancelled");
    for (const server of [app, control]) {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
    if (original === undefined) delete process.env.GATYUSHA_UPDATE_SOCKET;
    else process.env.GATYUSHA_UPDATE_SOCKET = original;
    await rm(directory, { recursive: true, force: true });
  }
});
