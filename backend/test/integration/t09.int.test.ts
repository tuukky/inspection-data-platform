// T09: RUNNING 선점이 커밋된 직후 app을 강제 종료하고, 새 프로세스가 임대를 회수해 성공하는지 확인.
import { fork, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Db } from "../../src/db.js";
import { IngestRepository } from "../../src/ingest/ingest.repository.js";
import { payloadHash, validateInspection } from "../../src/ingest/protocol.js";
import { NO_VIOLATIONS, createTenant, eventsOf, frame, invariantViolations, jobOf, openDb, waitFor } from "../support/int.js";

const CHILD = resolve(dirname(fileURLToPath(import.meta.url)), "../support/t09-child.mjs");
let db: Db;
const children: ChildProcess[] = [];

function start(env: Record<string, string>): { child: ChildProcess; messages: Array<Record<string, unknown>> } {
  const messages: Array<Record<string, unknown>> = [];
  const child = fork(CHILD, [], { env: { ...process.env, LOG_SILENT: "1", ...env }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  child.on("message", (m) => messages.push(m as Record<string, unknown>));
  children.push(child);
  return { child, messages };
}

beforeAll(() => {
  db = openDb();
});
afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  expect(await invariantViolations(db)).toEqual(NO_VIOLATIONS);
  await db.close();
});

it("T09: 강제 종료 후 임대 회수, 다음 시도 성공, 결과 정확히 1개", async () => {
  const t = await createTenant(db, "t9");
  const v = validateInspection(frame([0, 1, -1, 0, 1, 0, 0, 12]));
  if (!v.ok) throw new Error("잘못된 프레임");
  const out = await new IngestRepository(db, "demo-peak-v1").ingest(
    { id: t.deviceUuid, tenantId: t.tenantId, externalId: t.deviceId }, v.value, payloadHash(v.value));
  if (out.status !== "ACCEPTED") throw new Error(out.status);

  const first = start({ T09_JOB_ID: out.jobId, T09_BARRIER: "1" });
  await waitFor(async () => first.messages.some((m) => m.type === "claimed"), 30_000, 100);
  expect(await jobOf(db, out.inspectionId)).toMatchObject({ state: "RUNNING", attempt: 1 });
  first.child.kill("SIGKILL");
  await new Promise((r) => first.child.once("exit", r));

  const second = start({});
  await waitFor(async () => (await jobOf(db, out.inspectionId)).state === "SUCCEEDED", 45_000, 500);
  second.child.send("stop");
  await new Promise((r) => second.child.once("exit", r));

  const codes = (await eventsOf(db, out.jobId)).map((e) => e[4]);
  expect(codes).toEqual(["ACCEPTED", "CLAIMED", "LEASE_EXPIRED", "CLAIMED", "COMPLETED"]);
  expect((await db.pool.query("SELECT count(*)::int AS n FROM analysis_results WHERE job_id = $1", [out.jobId])).rows[0].n).toBe(1);
});
