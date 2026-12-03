import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { SequenceIdGenerator } from "../test/index.ts";
import { HARNESS_DATABASE_FILENAME, SqliteSessionStore } from "./sqlite-store.ts";

const temporaryDirectories: string[] = [];
const stores: SqliteSessionStore[] = [];

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })));
});

const NOW = "2026-12-02T10:00:00.000Z";
const MODEL = { connectionId: "fake", modelId: "fake" };

async function openStore(options?: { entryCacheMaxBytes?: number }) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "opengui-sqlite-store-"));
  temporaryDirectories.push(dataDirectory);
  const store = new SqliteSessionStore(dataDirectory, new SequenceIdGenerator(), options);
  stores.push(store);
  return { store, dataDirectory };
}

async function createSession(store: SqliteSessionStore, id: string, projectDirectory = "/project") {
  await store.createSession({ projectDirectory, model: MODEL, reasoning: "none" }, id, NOW);
}

function externalUpdate(dataDirectory: string, statement: string, ...params: string[]) {
  const database = new DatabaseSync(join(dataDirectory, HARNESS_DATABASE_FILENAME));
  try {
    database.prepare(statement).run(...params);
  } finally {
    database.close();
  }
}

describe("SqliteSessionStore entry reads", () => {
  test("repeated reads include entries appended after the previous read", async () => {
    const { store } = await openStore();
    await createSession(store, "s1");
    const first = await store.readSession("s1");

    await store.appendEntry("s1", "assistant_message", { text: "one" }, NOW);
    const [, started] = await store.beginRun({
      sessionId: "s1",
      runId: "run-1",
      prompt: { text: "hi" },
      model: MODEL,
      reasoning: "none",
      now: NOW,
    });
    const second = await store.readSession("s1");

    expect(second.entries.slice(0, first.entries.length)).toEqual(first.entries);
    expect(second.entries.slice(first.entries.length).map((entry) => entry.kind)).toEqual([
      "assistant_message",
      "user_message",
      "run_started",
    ]);
    expect(second.entries.at(-1)).toEqual(started);
    expect(second.entries.map((entry) => entry.sequence)).toEqual(
      second.entries.map((_, index) => index + 1),
    );
    expect(second.summary.status).toBe("running");
  });

  test("serves previously read entries from memory instead of re-reading them", async () => {
    const { store, dataDirectory } = await openStore();
    await createSession(store, "s1");
    await store.readSession("s1");

    // Entries are append-only for everyone but the store itself; a cached
    // read must not touch (and therefore not re-decode) already-read rows.
    externalUpdate(
      dataDirectory,
      "UPDATE session_entries SET payload_json = '{corrupt' WHERE session_id = ? AND sequence = 1",
      "s1",
    );

    await expect(store.readSession("s1")).resolves.toMatchObject({ summary: { id: "s1" } });
  });

  test("callers cannot corrupt later reads by mutating the returned array", async () => {
    const { store } = await openStore();
    await createSession(store, "s1");
    const first = await store.readSession("s1");
    const count = first.entries.length;
    first.entries.reverse();
    first.entries.pop();

    const second = await store.readSession("s1");
    expect(second.entries).toHaveLength(count);
    expect(second.entries[0]?.sequence).toBe(1);
  });

  test("pinning Skills rewrites the cached first user message", async () => {
    const { store } = await openStore();
    await createSession(store, "s1");
    await store.beginRun({
      sessionId: "s1",
      runId: "run-1",
      prompt: { text: "hi" },
      model: MODEL,
      reasoning: "none",
      now: NOW,
    });
    await store.readSession("s1");

    const pins = [{ name: "tdd", revision: "r1", directory: "/skills/tdd" }];
    await store.pinSessionSkills("s1", pins);

    const userMessage = (await store.readSession("s1")).entries.find(
      (entry) => entry.kind === "user_message",
    );
    expect(userMessage?.payload).toMatchObject({ skillPins: pins, skills: ["tdd"] });
  });

  test("deleted Sessions are not served from memory", async () => {
    const { store } = await openStore();
    await createSession(store, "s1");
    await store.readSession("s1");

    await store.deleteSession("s1");

    await expect(store.readSession("s1")).rejects.toThrow("Session not found: s1");
  });

  test("reads stay correct when Sessions exceed the memory budget", async () => {
    const { store, dataDirectory } = await openStore({ entryCacheMaxBytes: 0 });
    await createSession(store, "s1");
    await store.readSession("s1");
    externalUpdate(
      dataDirectory,
      'UPDATE session_entries SET payload_json = \'{"title":"Edited"}\' WHERE session_id = ? AND sequence = 1',
      "s1",
    );

    const entries = (await store.readSession("s1")).entries;
    expect(entries[0]?.payload).toEqual({ title: "Edited" });
  });
});

describe("SqliteSessionStore summaries", () => {
  test("list status comes from the latest run lifecycle entry", async () => {
    const { store } = await openStore();
    const expected: Record<string, string> = {};
    const cases = [
      ["fresh", [], "idle"],
      ["running", ["run_started"], "running"],
      ["completed", ["run_started", "run_completed"], "idle"],
      ["failed", ["run_started", "run_failed"], "failed"],
      ["aborted", ["run_started", "run_aborted"], "stopped"],
      ["interrupted", ["run_started", "run_interrupted"], "interrupted"],
      // Non-lifecycle entries after the terminal entry do not change status.
      ["trailing", ["run_started", "run_completed", "assistant_message"], "idle"],
      ["restarted", ["run_started", "run_failed", "run_started"], "running"],
    ] as const;
    for (const [id, kinds, status] of cases) {
      await createSession(store, id);
      for (const kind of kinds) await store.appendEntry(id, kind, { runId: `${id}-run` }, NOW);
      expected[id] = status;
    }
    await createSession(store, "elsewhere", "/other");
    await store.appendEntry("elsewhere", "run_started", { runId: "x" }, NOW);

    const listed = await store.listSessions("/project");
    expect(Object.fromEntries(listed.map((summary) => [summary.id, summary.status]))).toEqual(
      expected,
    );
    for (const summary of listed) {
      expect(summary).toEqual((await store.readSession(summary.id)).summary);
    }

    const all = await store.listAllSessions();
    expect(all.map((summary) => summary.id).sort()).toEqual(
      [...Object.keys(expected), "elsewhere"].sort(),
    );
    expect(all.find((summary) => summary.id === "elsewhere")?.status).toBe("running");
  });

  test("listing Sessions does not decode entry payloads", async () => {
    const { store, dataDirectory } = await openStore();
    await createSession(store, "s1");
    await store.appendEntry("s1", "run_started", { runId: "run-1" }, NOW);
    externalUpdate(
      dataDirectory,
      "UPDATE session_entries SET payload_json = '{corrupt' WHERE session_id = ? AND kind = 'session_created'",
      "s1",
    );

    await expect(store.listSessions("/project")).resolves.toMatchObject([
      { id: "s1", status: "running" },
    ]);
  });
});

describe("SqliteSessionStore interrupted run recovery", () => {
  test("marks only unfinished runs as interrupted, per Session", async () => {
    const { store } = await openStore();
    await createSession(store, "a");
    await createSession(store, "b");
    await store.appendEntry("a", "run_started", { runId: "a1" }, NOW);
    await store.appendEntry("a", "run_completed", { runId: "a1" }, NOW);
    await store.appendEntry("a", "run_started", { runId: "a2" }, NOW);
    await store.appendEntry("a", "tool_call", { runId: "a2", name: "shell" }, NOW);
    await store.appendEntry("b", "run_started", { runId: "b1" }, NOW);
    await store.appendEntry("b", "run_aborted", { runId: "b1" }, NOW);
    // Read first so recovery also has to refresh a cached Session.
    await store.readSession("a");

    await store.recoverInterruptedRuns("2026-12-02T11:00:00.000Z");

    const a = await store.readSession("a");
    expect(a.entries.at(-1)).toMatchObject({
      kind: "run_interrupted",
      payload: { runId: "a2" },
      createdAt: "2026-12-02T11:00:00.000Z",
    });
    expect(a.entries.filter((entry) => entry.kind === "run_interrupted")).toHaveLength(1);
    expect(a.summary.status).toBe("interrupted");
    const b = await store.readSession("b");
    expect(b.entries.some((entry) => entry.kind === "run_interrupted")).toBe(false);
    expect(b.summary.status).toBe("stopped");

    // Recovery is idempotent.
    await store.recoverInterruptedRuns("2026-12-02T12:00:00.000Z");
    expect((await store.readSession("a")).entries).toHaveLength(a.entries.length);
  });
});
