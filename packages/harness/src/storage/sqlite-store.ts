import { Buffer } from "node:buffer";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Kysely, sql, type Transaction } from "kysely";
import { Migrator } from "kysely/migration";
import { NodeNativeSqliteDialect } from "kysely-node-native-sqlite";
import type {
  CreateSessionInput,
  FollowUp,
  IdGenerator,
  ModelSelection,
  PromptInput,
  ReasoningLevel,
  SessionEntry,
  SessionEntryKind,
  SessionStatus,
  SessionSummary,
} from "../harness.ts";
import { HarnessMigrationProvider } from "./migrations.ts";
import type {
  HarnessDatabase,
  SessionEntryTable,
  SessionFollowUpTable,
  SessionTable,
} from "./schema.ts";

export const HARNESS_DATABASE_FILENAME = "opengui-harness-v1.sqlite";

/** Entry kinds that decide a Session's status; the latest one wins. */
const RUN_LIFECYCLE_KINDS = [
  "run_started",
  "run_failed",
  "run_interrupted",
  "run_aborted",
  "run_completed",
] as const satisfies readonly SessionEntryKind[];

const RUN_TERMINAL_KINDS = [
  "run_completed",
  "run_failed",
  "run_aborted",
  "run_interrupted",
] as const satisfies readonly SessionEntryKind[];

function statusFromRunKind(kind: string | null | undefined): SessionStatus | null {
  switch (kind) {
    case "run_started":
      return "running";
    case "run_failed":
      return "failed";
    case "run_interrupted":
      return "interrupted";
    case "run_aborted":
      return "stopped";
    case "run_completed":
      return "idle";
    default:
      return null;
  }
}

function statusFromEntries(entries: SessionEntry[]): SessionStatus {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const status = statusFromRunKind(entries[index]?.kind);
    if (status) return status;
  }
  return "idle";
}

/**
 * Default budget for decoded Session entries kept in memory, measured in
 * persisted payload bytes. Large Sessions (thousands of tool calls) are read on
 * every model turn and every client snapshot; re-reading and re-parsing them
 * from SQLite each time blocks the event loop.
 */
export const DEFAULT_SESSION_ENTRY_CACHE_BYTES = 64 * 1024 * 1024;

interface CachedSessionEntries {
  entries: SessionEntry[];
  lastSequence: number;
  bytes: number;
}

function decodeEntry(row: SessionEntryTable): SessionEntry {
  return {
    id: row.id,
    sessionId: row.session_id,
    sequence: Number(row.sequence),
    kind: row.kind as SessionEntryKind,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

function decodeFollowUp(
  row: Pick<SessionFollowUpTable, "id" | "sequence" | "prompt_json" | "created_at">,
): FollowUp {
  return {
    id: row.id,
    sequence: Number(row.sequence),
    prompt: JSON.parse(row.prompt_json) as PromptInput,
    createdAt: row.created_at,
  };
}

export class SqliteSessionStore {
  readonly databasePath: string;
  readonly #database: Kysely<HarnessDatabase>;
  readonly #ids: IdGenerator;
  readonly #ready: Promise<void>;
  /**
   * Decoded entries per Session, most recently used last. Entries are
   * append-only except for `pinSessionSkills` and `deleteSession`, which
   * invalidate; `readSession` therefore only fetches rows newer than
   * `lastSequence`.
   */
  readonly #entryCache = new Map<string, CachedSessionEntries>();
  /** Bumped on invalidation so in-flight reads do not re-cache stale entries. */
  readonly #entryCacheGenerations = new Map<string, number>();
  readonly #entryCacheMaxBytes: number;
  #entryCacheBytes = 0;

  constructor(
    dataDirectory: string,
    ids: IdGenerator,
    options: { entryCacheMaxBytes?: number } = {},
  ) {
    mkdirSync(dataDirectory, { recursive: true });
    this.databasePath = join(dataDirectory, HARNESS_DATABASE_FILENAME);
    this.#ids = ids;
    this.#entryCacheMaxBytes = Math.max(
      0,
      options.entryCacheMaxBytes ?? DEFAULT_SESSION_ENTRY_CACHE_BYTES,
    );
    this.#database = new Kysely<HarnessDatabase>({
      dialect: new NodeNativeSqliteDialect(this.databasePath),
    });
    this.#ready = this.#initialize();
  }

  async #initialize() {
    await sql`PRAGMA foreign_keys = ON`.execute(this.#database);
    await sql`PRAGMA journal_mode = WAL`.execute(this.#database);
    const migrator = new Migrator({
      db: this.#database,
      provider: new HarnessMigrationProvider(),
    });
    const result = await migrator.migrateToLatest();
    if (result.error) throw result.error;
    const failed = result.results?.find((migration) => migration.status === "Error");
    if (failed) throw new Error(`Harness migration failed: ${failed.migrationName}`);
  }

  async #insertEntry(
    transaction: Transaction<HarnessDatabase>,
    sessionId: string,
    sequence: number,
    kind: SessionEntryKind,
    payload: Record<string, unknown>,
    now: string,
  ) {
    const entry: SessionEntry = {
      id: this.#ids.next("entry"),
      sessionId,
      sequence,
      kind,
      payload,
      createdAt: now,
    };
    await transaction
      .insertInto("session_entries")
      .values({
        id: entry.id,
        session_id: sessionId,
        sequence,
        kind,
        payload_json: JSON.stringify(payload),
        created_at: now,
      })
      .executeTakeFirstOrThrow();
    return entry;
  }

  async createSession(input: CreateSessionInput, sessionId: string, now: string) {
    await this.#ready;
    return this.#database.transaction().execute(async (transaction) => {
      const title = input.title?.trim() || "New session";
      await transaction
        .insertInto("sessions")
        .values({
          id: sessionId,
          project_directory: input.projectDirectory,
          title,
          created_at: now,
          updated_at: now,
        })
        .executeTakeFirstOrThrow();
      return [
        await this.#insertEntry(transaction, sessionId, 1, "session_created", { title }, now),
        await this.#insertEntry(
          transaction,
          sessionId,
          2,
          "model_changed",
          { model: input.model },
          now,
        ),
        await this.#insertEntry(
          transaction,
          sessionId,
          3,
          "reasoning_changed",
          { reasoning: input.reasoning },
          now,
        ),
      ];
    });
  }

  async appendEntry(
    sessionId: string,
    kind: SessionEntryKind,
    payload: Record<string, unknown>,
    now: string,
  ) {
    await this.#ready;
    return this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_entries")
        .select(sql<number>`coalesce(max(sequence), 0)`.as("sequence"))
        .where("session_id", "=", sessionId)
        .executeTakeFirstOrThrow();
      const entry = await this.#insertEntry(
        transaction,
        sessionId,
        Number(row.sequence) + 1,
        kind,
        payload,
        now,
      );
      await transaction
        .updateTable("sessions")
        .set({ updated_at: now })
        .where("id", "=", sessionId)
        .executeTakeFirst();
      return entry;
    });
  }

  async beginRun(input: {
    sessionId: string;
    runId: string;
    prompt: PromptInput;
    model: ModelSelection;
    reasoning: ReasoningLevel;
    followUpId?: string;
    now: string;
  }): Promise<[SessionEntry, SessionEntry]> {
    await this.#ready;
    return this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_entries")
        .select(sql<number>`coalesce(max(sequence), 0)`.as("sequence"))
        .where("session_id", "=", input.sessionId)
        .executeTakeFirstOrThrow();
      const sequence = Number(row.sequence);
      const userMessage = await this.#insertEntry(
        transaction,
        input.sessionId,
        sequence + 1,
        "user_message",
        {
          runId: input.runId,
          text: input.prompt.text,
          ...(input.prompt.actor ? { actor: input.prompt.actor } : {}),
          ...(input.prompt.skills !== undefined ? { skills: input.prompt.skills } : {}),
          ...(input.prompt.skillPins !== undefined ? { skillPins: input.prompt.skillPins } : {}),
          model: input.model,
          reasoning: input.reasoning,
          ...(input.followUpId ? { followUpId: input.followUpId } : {}),
        },
        input.now,
      );
      const runStarted = await this.#insertEntry(
        transaction,
        input.sessionId,
        sequence + 2,
        "run_started",
        { runId: input.runId },
        input.now,
      );
      if (input.followUpId) {
        const update = await transaction
          .updateTable("session_follow_ups")
          .set({ state: "completed" })
          .where("id", "=", input.followUpId)
          .where("session_id", "=", input.sessionId)
          .where("state", "=", "dispatched")
          .executeTakeFirst();
        if (update.numUpdatedRows !== 1n)
          throw new Error(`Follow-up is not dispatchable: ${input.followUpId}`);
      }
      await transaction
        .updateTable("sessions")
        .set({ updated_at: input.now })
        .where("id", "=", input.sessionId)
        .executeTakeFirst();
      return [userMessage, runStarted];
    });
  }

  async pinSessionSkills(
    sessionId: string,
    skillPins: NonNullable<PromptInput["skillPins"]>,
  ): Promise<void> {
    await this.#ready;
    await this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_entries")
        .select(["id", "payload_json"])
        .where("session_id", "=", sessionId)
        .where("kind", "=", "user_message")
        .orderBy("sequence", "asc")
        .executeTakeFirst();
      if (!row) throw new Error("Cannot pin Skills before the first user message");
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (Array.isArray(payload.skillPins)) return;
      payload.skillPins = skillPins;
      if (!Object.hasOwn(payload, "skills")) payload.skills = skillPins.map((pin) => pin.name);
      await transaction
        .updateTable("session_entries")
        .set({ payload_json: JSON.stringify(payload) })
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
    });
    // The only in-place entry rewrite: drop cached entries for this Session.
    this.#invalidateEntries(sessionId);
  }

  async enqueueFollowUp(sessionId: string, prompt: PromptInput, now: string) {
    await this.#ready;
    return this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_follow_ups")
        .select(sql<number>`coalesce(max(sequence), 0)`.as("sequence"))
        .where("session_id", "=", sessionId)
        .executeTakeFirstOrThrow();
      const followUp: FollowUp = {
        id: this.#ids.next("follow_up"),
        sequence: Number(row.sequence) + 1,
        prompt,
        createdAt: now,
      };
      await transaction
        .insertInto("session_follow_ups")
        .values({
          id: followUp.id,
          session_id: sessionId,
          sequence: followUp.sequence,
          prompt_json: JSON.stringify(followUp.prompt),
          state: "pending",
          created_at: now,
        })
        .executeTakeFirstOrThrow();
      return followUp;
    });
  }

  async listFollowUps(sessionId: string) {
    await this.#ready;
    const rows = await this.#database
      .selectFrom("session_follow_ups")
      .select(["id", "sequence", "prompt_json", "created_at"])
      .where("session_id", "=", sessionId)
      .where("state", "in", ["pending", "dispatched"])
      .orderBy("sequence")
      .execute();
    return rows.map(decodeFollowUp);
  }

  async updateFollowUp(sessionId: string, followUpId: string, prompt: PromptInput) {
    await this.#ready;
    await this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_follow_ups")
        .select("prompt_json")
        .where("session_id", "=", sessionId)
        .where("id", "=", followUpId)
        .where("state", "=", "pending")
        .executeTakeFirst();
      if (!row) throw new Error(`Pending follow-up not found: ${followUpId}`);
      await transaction
        .updateTable("session_follow_ups")
        .set({ prompt_json: JSON.stringify(prompt) })
        .where("id", "=", followUpId)
        .executeTakeFirstOrThrow();
    });
  }

  async removeFollowUp(sessionId: string, followUpId: string) {
    await this.#ready;
    // Deleting a Follow-up is intentionally idempotent. A completing Run may
    // dispatch the item between the frontend rendering it and this request
    // arriving; in that race the user's desired end state is already true.
    await this.#database
      .deleteFrom("session_follow_ups")
      .where("session_id", "=", sessionId)
      .where("id", "=", followUpId)
      .where("state", "=", "pending")
      .executeTakeFirst();
  }

  /** Atomically claim a pending follow-up for immediate dispatch (send-now). */
  async takePendingFollowUp(sessionId: string, followUpId: string) {
    await this.#ready;
    return this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_follow_ups")
        .select(["id", "sequence", "prompt_json", "created_at"])
        .where("session_id", "=", sessionId)
        .where("id", "=", followUpId)
        .where("state", "=", "pending")
        .executeTakeFirst();
      if (!row) throw new Error(`Pending follow-up not found: ${followUpId}`);
      const deleted = await transaction
        .deleteFrom("session_follow_ups")
        .where("id", "=", followUpId)
        .where("session_id", "=", sessionId)
        .where("state", "=", "pending")
        .executeTakeFirst();
      if (deleted.numDeletedRows !== 1n) {
        throw new Error(`Pending follow-up not found: ${followUpId}`);
      }
      return decodeFollowUp(row);
    });
  }

  async reorderFollowUp(sessionId: string, followUpId: string, requestedIndex: number) {
    await this.#ready;
    await this.#database.transaction().execute(async (transaction) => {
      const rows = await transaction
        .selectFrom("session_follow_ups")
        .select(["id", "sequence"])
        .where("session_id", "=", sessionId)
        .where("state", "=", "pending")
        .orderBy("sequence")
        .execute();
      const fromIndex = rows.findIndex((row) => row.id === followUpId);
      if (fromIndex < 0) throw new Error(`Pending follow-up not found: ${followUpId}`);
      const toIndex = Math.max(0, Math.min(Math.trunc(requestedIndex), rows.length - 1));
      if (fromIndex === toIndex) return;
      const reordered = [...rows];
      const [moved] = reordered.splice(fromIndex, 1);
      if (!moved) return;
      reordered.splice(toIndex, 0, moved);
      const sequences = rows.map((row) => row.sequence).sort((a, b) => a - b);
      for (let index = 0; index < reordered.length; index += 1) {
        await transaction
          .updateTable("session_follow_ups")
          .set({ sequence: -(index + 1) })
          .where("id", "=", reordered[index]!.id)
          .executeTakeFirstOrThrow();
      }
      for (let index = 0; index < reordered.length; index += 1) {
        await transaction
          .updateTable("session_follow_ups")
          .set({ sequence: sequences[index]! })
          .where("id", "=", reordered[index]!.id)
          .executeTakeFirstOrThrow();
      }
    });
  }

  async claimNextFollowUp(sessionId: string) {
    await this.#ready;
    return this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_follow_ups")
        .select(["id", "sequence", "prompt_json", "created_at"])
        .where("session_id", "=", sessionId)
        .where("state", "=", "pending")
        .orderBy("sequence")
        .limit(1)
        .executeTakeFirst();
      if (!row) return null;
      await transaction
        .updateTable("session_follow_ups")
        .set({ state: "dispatched" })
        .where("id", "=", row.id)
        .executeTakeFirst();
      return decodeFollowUp(row);
    });
  }

  async renameSession(sessionId: string, title: string, now: string) {
    await this.#ready;
    await this.#database.transaction().execute(async (transaction) => {
      const row = await transaction
        .selectFrom("session_entries")
        .select(sql<number>`coalesce(max(sequence), 0)`.as("sequence"))
        .where("session_id", "=", sessionId)
        .executeTakeFirstOrThrow();
      await this.#insertEntry(
        transaction,
        sessionId,
        Number(row.sequence) + 1,
        "session_renamed",
        { title },
        now,
      );
      await transaction
        .updateTable("sessions")
        .set({ title, updated_at: now })
        .where("id", "=", sessionId)
        .executeTakeFirst();
    });
  }

  async deleteSession(sessionId: string) {
    await this.#ready;
    try {
      const result = await this.#database
        .deleteFrom("sessions")
        .where("id", "=", sessionId)
        .executeTakeFirst();
      if (result.numDeletedRows === 0n) throw new Error(`Session not found: ${sessionId}`);
    } finally {
      this.#invalidateEntries(sessionId);
    }
  }

  async readSession(sessionId: string) {
    await this.#ready;
    const session = await this.#database
      .selectFrom("sessions")
      .selectAll()
      .where("id", "=", sessionId)
      .executeTakeFirst();
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const entries = await this.#readEntries(sessionId);
    return { summary: this.#summary(session, statusFromEntries(entries)), entries };
  }

  /**
   * Returns all entries of a Session in sequence order. Previously decoded
   * entries come from memory; only rows appended since the last read are
   * fetched. Callers get a fresh array but share the (read-only) entry objects.
   */
  async #readEntries(sessionId: string): Promise<SessionEntry[]> {
    const generation = this.#entryCacheGenerations.get(sessionId) ?? 0;
    const cached = this.#entryCache.get(sessionId);
    const rows = await this.#database
      .selectFrom("session_entries")
      .selectAll()
      .where("session_id", "=", sessionId)
      .where("sequence", ">", cached?.lastSequence ?? 0)
      .orderBy("sequence")
      .execute();
    if (cached && (this.#entryCacheGenerations.get(sessionId) ?? 0) !== generation) {
      // Cached prefix was invalidated while querying; read again from scratch.
      return this.#readEntries(sessionId);
    }
    const appended = rows.map(decodeEntry);
    const entries = cached ? cached.entries.concat(appended) : appended;
    if ((this.#entryCacheGenerations.get(sessionId) ?? 0) === generation) {
      let bytes = cached?.bytes ?? 0;
      for (const row of rows) bytes += row.payload_json.length;
      this.#storeEntries(sessionId, {
        entries,
        lastSequence: entries.at(-1)?.sequence ?? 0,
        bytes,
      });
    }
    return entries.slice();
  }

  #storeEntries(sessionId: string, next: CachedSessionEntries) {
    const previous = this.#entryCache.get(sessionId);
    // A concurrent read may already have cached a longer prefix; keep it.
    if (previous && previous.lastSequence > next.lastSequence) return;
    if (previous) {
      this.#entryCache.delete(sessionId);
      this.#entryCacheBytes -= previous.bytes;
    }
    if (next.bytes > this.#entryCacheMaxBytes) return;
    this.#entryCache.set(sessionId, next);
    this.#entryCacheBytes += next.bytes;
    for (const [oldestId, oldest] of this.#entryCache) {
      if (this.#entryCacheBytes <= this.#entryCacheMaxBytes) break;
      this.#entryCache.delete(oldestId);
      this.#entryCacheBytes -= oldest.bytes;
    }
  }

  #invalidateEntries(sessionId: string) {
    this.#entryCacheGenerations.set(
      sessionId,
      (this.#entryCacheGenerations.get(sessionId) ?? 0) + 1,
    );
    const cached = this.#entryCache.get(sessionId);
    if (!cached) return;
    this.#entryCache.delete(sessionId);
    this.#entryCacheBytes -= cached.bytes;
  }

  #summary(session: SessionTable, status: SessionStatus): SessionSummary {
    return {
      id: session.id,
      projectDirectory: session.project_directory,
      title: session.title,
      createdAt: session.created_at,
      updatedAt: session.updated_at,
      status,
    };
  }

  /**
   * Summaries for many Sessions without loading their entries: the status is
   * derived from each Session's latest run lifecycle entry.
   */
  async #listSummaries(projectDirectory?: string) {
    let query = this.#database
      .selectFrom("sessions")
      .selectAll("sessions")
      .select((eb) =>
        eb
          .selectFrom("session_entries")
          .select("session_entries.kind")
          .whereRef("session_entries.session_id", "=", "sessions.id")
          .where("session_entries.kind", "in", RUN_LIFECYCLE_KINDS)
          .orderBy("session_entries.sequence", "desc")
          .limit(1)
          .as("last_run_kind"),
      );
    if (projectDirectory !== undefined)
      query = query.where("sessions.project_directory", "=", projectDirectory);
    const rows = await query
      .orderBy("sessions.updated_at", "desc")
      .orderBy("sessions.id", "desc")
      .execute();
    return rows.map(({ last_run_kind, ...session }) =>
      this.#summary(session, statusFromRunKind(last_run_kind) ?? "idle"),
    );
  }

  async listSessions(projectDirectory: string) {
    await this.#ready;
    return this.#listSummaries(projectDirectory);
  }

  async searchSessionMessages(projectDirectories: readonly string[], query: string) {
    await this.#ready;
    const tokens =
      query
        .normalize("NFKC")
        .match(/[\p{L}\p{N}_]+/gu)
        ?.slice(0, 16) ?? [];
    const projectScopes = Array.from(
      new Set(
        projectDirectories.map(
          (directory) => `scope${Buffer.from(directory, "utf8").toString("hex")}`,
        ),
      ),
    );
    if (tokens.length === 0 || projectScopes.length === 0) return [];
    const scopeQuery = projectScopes.map((scope) => `project_scope:"${scope}"`).join(" OR ");
    const contentQuery = tokens
      .map((token) => `content:"${token.replaceAll('"', '""')}"*`)
      .join(" AND ");
    const matchQuery = `(${scopeQuery}) AND ${contentQuery}`;
    const result = await sql<{ session_id: string }>`
      SELECT DISTINCT session_id
      FROM session_message_search
      WHERE session_message_search MATCH ${matchQuery}
    `.execute(this.#database);
    return result.rows.map((row) => row.session_id);
  }

  async listAllSessions() {
    await this.#ready;
    return this.#listSummaries();
  }

  async recoverInterruptedRuns(now: string) {
    await this.#ready;
    await this.#database
      .updateTable("session_follow_ups")
      .set({ state: "pending" })
      .where("state", "=", "dispatched")
      .execute();
    // Only run lifecycle entries matter here; avoid decoding whole Sessions.
    const rows = await this.#database
      .selectFrom("session_entries")
      .select([
        "session_id",
        "kind",
        sql<unknown>`json_extract(payload_json, '$.runId')`.as("run_id"),
      ])
      .where("kind", "in", RUN_LIFECYCLE_KINDS)
      .orderBy("session_id")
      .orderBy("sequence")
      .execute();
    const terminalKinds = new Set<string>(RUN_TERMINAL_KINDS);
    const unfinished = new Map<string, Set<string>>();
    for (const row of rows) {
      if (typeof row.run_id !== "string" || !row.run_id) continue;
      let runIds = unfinished.get(row.session_id);
      if (!runIds) unfinished.set(row.session_id, (runIds = new Set()));
      if (row.kind === "run_started") runIds.add(row.run_id);
      if (terminalKinds.has(row.kind)) runIds.delete(row.run_id);
    }
    for (const [sessionId, runIds] of unfinished) {
      for (const runId of runIds) {
        await this.appendEntry(sessionId, "run_interrupted", { runId }, now);
      }
    }
  }

  async close() {
    await this.#ready;
    await this.#database.destroy();
  }
}
