// @vitest-environment happy-dom

import { useEffect } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { ActionsContextValue } from "@/hooks/agent-contexts";
import {
  useActions,
  useModelState,
  useSessionState,
  useWorkspaceState,
} from "@/hooks/use-agent-state";
import {
  useActiveTranscriptContextMessages,
  useActiveTranscriptSnapshot,
} from "@/features/session-transcript/active-session-transcript-provider";
import { IdentityActorProvider } from "@/features/identity/identity-actor-context";
import { buildTurnFooterByMessageId } from "@/components/message-list/turn-footers";
import type { HostEvent, HostSessionSnapshot, HostSessionSummary } from "@/protocol/host-types";
import { STORAGE_KEYS } from "@/lib/constants";
import { makeProjectKey } from "@/hooks/agent-session-utils";

const host = vi.hoisted(() => ({
  health: vi.fn(),
  listModelConnections: vi.fn(),
  listProjects: vi.fn(),
  listSessions: vi.fn(),
  readSession: vi.fn(),
  subscribe: vi.fn(),
  registerProject: vi.fn(),
  unregisterProject: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  renameSession: vi.fn(),
  prompt: vi.fn(),
  abort: vi.fn(),
  setModel: vi.fn(),
  setReasoning: vi.fn(),
  findFiles: vi.fn(),
  listSkills: vi.fn(),
  listFollowUps: vi.fn(),
  removeFollowUp: vi.fn(),
  reorderFollowUps: vi.fn(),
  updateFollowUp: vi.fn(),
  sendFollowUpNow: vi.fn(),
}));
const persisted = vi.hoisted(() => ({ values: new Map<string, string>(), failWorkspaces: false }));

vi.mock("@/protocol/host-client", () => ({ createHostClient: () => host }));

import { HostProvider } from "./HostProvider";

const summary: HostSessionSummary = {
  id: "session-1",
  projectDirectory: "/project",
  title: "Existing session",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  status: "idle",
  accessRole: "owner",
};

const snapshot: HostSessionSnapshot = {
  ...summary,
  model: { connectionId: "provider-1", modelId: "model-1" },
  reasoning: "medium",
  entries: [
    {
      id: "entry-1",
      sessionId: "session-1",
      sequence: 1,
      kind: "user_message",
      payload: { text: "hydrated transcript" },
      createdAt: "2026-01-01T00:00:01.000Z",
    },
  ],
  followUps: [],
};

let actions: ActionsContextValue;
let state: ReturnType<typeof useSessionState>;
let models: ReturnType<typeof useModelState>;
let workspace: ReturnType<typeof useWorkspaceState>;
let messages: ReturnType<typeof useActiveTranscriptContextMessages>;
let transcript: ReturnType<typeof useActiveTranscriptSnapshot>;

function Probe() {
  actions = useActions();
  state = useSessionState();
  models = useModelState();
  workspace = useWorkspaceState();
  messages = useActiveTranscriptContextMessages();
  transcript = useActiveTranscriptSnapshot();
  useEffect(() => undefined);
  return <output data-testid="state">{workspace.bootState}</output>;
}

describe("HostProvider render integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    persisted.values.clear();
    persisted.failWorkspaces = false;
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => persisted.values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (persisted.failWorkspaces && key === STORAGE_KEYS.WORKSPACES) {
          throw new Error("storage full");
        }
        persisted.values.set(key, value);
      },
      removeItem: (key: string) => persisted.values.delete(key),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    Object.defineProperty(window, "electronAPI", { configurable: true, value: undefined });
    host.health.mockResolvedValue({ ok: true });
    host.listModelConnections.mockResolvedValue([
      { id: "provider-1", label: "Provider", modelIds: ["model-1"], defaultModelId: "model-1" },
    ]);
    host.listProjects.mockResolvedValue([{ directory: "/project" }]);
    host.listSessions.mockResolvedValue([summary]);
    host.readSession.mockResolvedValue(snapshot);
    host.subscribe.mockImplementation((_event, _session, connected) => {
      connected?.();
      return vi.fn();
    });
    host.registerProject.mockResolvedValue(undefined);
    host.unregisterProject.mockResolvedValue(undefined);
    host.deleteSession.mockResolvedValue(undefined);
    host.renameSession.mockResolvedValue(undefined);
    host.abort.mockResolvedValue(undefined);
    host.prompt.mockResolvedValue({ mode: "started", startedEntries: [] });
    host.setModel.mockResolvedValue(snapshot);
    host.setReasoning.mockResolvedValue(snapshot);
    host.findFiles.mockResolvedValue(["a.txt"]);
  });
  afterEach(cleanup);

  test("restores the visible transcript when returning while another chat is loading", async () => {
    const other = { ...summary, id: "session-2", title: "Other session" };
    host.listSessions.mockResolvedValue([summary, other]);
    let resolveOther!: (value: HostSessionSnapshot) => void;
    host.readSession.mockImplementation((id: string) =>
      id === "session-1"
        ? Promise.resolve(snapshot)
        : new Promise<HostSessionSnapshot>((resolve) => {
            resolveOther = resolve;
          }),
    );
    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession("session-1"));
    await waitFor(() => expect(transcript.phase).toBe("ready"));
    await act(() => actions.selectSession("session-2"));
    await waitFor(() => expect(host.readSession).toHaveBeenCalledWith("session-2"));
    await act(() => actions.selectSession("session-1"));
    await waitFor(() => {
      expect(transcript.scope?.sessionId).toBe("session-1");
      expect(transcript.phase).toBe("ready");
      expect(messages.length).toBeGreaterThan(0);
    });
    await act(async () => resolveOther({ ...snapshot, ...other, entries: [] }));
    expect(transcript.scope?.sessionId).toBe("session-1");
    expect(messages.length).toBeGreaterThan(0);
  });

  test("ends a failed chat load and lets the same selected chat be retried", async () => {
    host.readSession.mockRejectedValueOnce(new Error("Temporary connection failure"));
    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession("session-1"));
    await waitFor(() => expect(transcript.phase).toBe("error"));
    expect(transcript.error).toBe("sessionError.messagesLoadFailed");
    await act(() => actions.selectSession("session-1"));
    await waitFor(() => expect(transcript.phase).toBe("ready"));
    expect(messages.length).toBeGreaterThan(0);
  });

  test("reconciles a model switch into both live selection and session state", async () => {
    const lunaSnapshot: HostSessionSnapshot = {
      ...snapshot,
      model: { connectionId: "provider-1", modelId: "gpt-5.6-luna" },
      updatedAt: "2026-01-01T00:00:02.000Z",
    };
    host.listModelConnections.mockResolvedValue([
      {
        id: "provider-1",
        label: "Provider",
        modelIds: ["gpt-5.6-sol", "gpt-5.6-luna"],
        defaultModelId: "gpt-5.6-sol",
      },
    ]);
    host.setModel.mockResolvedValue(lunaSnapshot);

    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );

    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession("session-1"));
    await waitFor(() => expect(host.readSession).toHaveBeenCalledWith("session-1"));

    await act(() => actions.setModel({ providerID: "provider-1", modelID: "gpt-5.6-luna" }));

    expect(host.setModel).toHaveBeenCalledWith("session-1", {
      connectionId: "provider-1",
      modelId: "gpt-5.6-luna",
    });
    expect(models.selectedModel).toEqual({
      providerID: "provider-1",
      modelID: "gpt-5.6-luna",
    });
    expect(state.sessions.find((session) => session.id === "session-1")?.model).toEqual({
      providerID: "provider-1",
      id: "gpt-5.6-luna",
    });
  });

  function timerFixture() {
    const running: HostSessionSnapshot = {
      ...snapshot,
      status: "running",
      entries: [
        { ...snapshot.entries[0]!, payload: { text: "work", runId: "run-1" } },
        {
          id: "start-1",
          sessionId: summary.id,
          sequence: 2,
          kind: "run_started",
          payload: { runId: "run-1" },
          createdAt: "2026-01-01T00:00:01.000Z",
        },
        {
          id: "answer-1",
          sessionId: summary.id,
          sequence: 3,
          kind: "assistant_message",
          payload: { runId: "run-1", text: "Done" },
          createdAt: "2026-01-01T00:05:01.000Z",
        },
      ],
    };
    const terminal: HostEvent = {
      sessionId: summary.id,
      event: {
        type: "entry_appended",
        entry: {
          id: "done-1",
          sessionId: summary.id,
          sequence: 4,
          kind: "run_completed",
          payload: { runId: "run-1" },
          createdAt: "2026-01-01T00:05:01.000Z",
        },
      },
    };
    const finished: HostSessionSnapshot = {
      ...running,
      status: "idle",
      entries: [
        ...running.entries,
        terminal.event.type === "entry_appended" ? terminal.event.entry : neverEntry(),
      ],
    };
    return { running, terminal, finished };
  }

  function neverEntry(): never {
    throw new Error("Expected durable terminal entry");
  }

  async function renderRunningChat(running: HostSessionSnapshot) {
    host.listSessions.mockResolvedValue([{ ...summary, status: "running" }]);
    host.readSession.mockResolvedValue(running);
    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession(summary.id));
    await waitFor(() => {
      expect(messages.some((message) => message.info.id === "run:run-1")).toBe(true);
      expect(state.isBusy).toBe(true);
    });
  }

  test("a delayed Session list cannot restart an already completed turn", async () => {
    const { running, terminal } = timerFixture();
    await renderRunningChat(running);
    let resolveOldList!: (value: HostSessionSummary[]) => void;
    host.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldList = resolve;
        }),
    );
    let refresh!: Promise<unknown>;
    await act(async () => {
      refresh = actions.renameSession(summary.id, "renamed");
    });
    await waitFor(() => expect(resolveOldList).toBeTypeOf("function"));
    host.listSessions.mockResolvedValue([summary]);
    const dispatch = host.subscribe.mock.lastCall![0] as (event: HostEvent) => void;
    await act(async () => dispatch(terminal));
    expect(state.isBusy).toBe(false);
    expect(
      messages.find((message) => message.info.id === "run:run-1")?.info.time.completed,
    ).toBeDefined();
    await act(async () => {
      resolveOldList([{ ...summary, status: "running" }]);
      await refresh;
    });
    expect(state.isBusy).toBe(false);
    expect(buildTurnFooterByMessageId(messages, state.isBusy).get("run:run-1")?.running).toBe(
      false,
    );
  });

  test("a delayed reconnect read cannot erase a delivered run completion", async () => {
    const { running, terminal } = timerFixture();
    await renderRunningChat(running);
    let resolveOldRead!: (value: HostSessionSnapshot) => void;
    host.readSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldRead = resolve;
        }),
    );
    const connected = host.subscribe.mock.lastCall![2] as () => void;
    await act(async () => connected());
    await waitFor(() => expect(resolveOldRead).toBeTypeOf("function"));
    host.listSessions.mockResolvedValue([summary]);
    const dispatch = host.subscribe.mock.lastCall![0] as (event: HostEvent) => void;
    await act(async () => dispatch(terminal));
    expect(state.isBusy).toBe(false);
    await act(async () => resolveOldRead(running));
    expect(state.isBusy).toBe(false);
    expect(
      messages.find((message) => message.info.id === "run:run-1")?.info.time.completed,
    ).toBeDefined();
  });

  test("first stream readiness repairs a completion missed before subscription", async () => {
    const { running, finished } = timerFixture();
    host.subscribe.mockImplementation(() => vi.fn());
    await renderRunningChat(running);
    host.listSessions.mockResolvedValue([summary]);
    host.readSession.mockResolvedValue(finished);
    const connected = host.subscribe.mock.lastCall![2] as () => void;
    await act(async () => connected());
    await waitFor(() => expect(state.isBusy).toBe(false));
    expect(
      messages.find((message) => message.info.id === "run:run-1")?.info.time.completed,
    ).toBeDefined();
  });

  test("stream readiness during an initial read queues a gap-repair read", async () => {
    const { running, finished } = timerFixture();
    let resolveInitial!: (value: HostSessionSnapshot) => void;
    host.listSessions.mockResolvedValue([{ ...summary, status: "running" }]);
    host.readSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitial = resolve;
        }),
    );
    host.readSession.mockResolvedValue(finished);
    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    act(() => {
      void actions.selectSession(summary.id);
    });
    await waitFor(() => expect(resolveInitial).toBeTypeOf("function"));
    const connected = host.subscribe.mock.lastCall![2] as () => void;
    await act(async () => connected());
    await act(async () => resolveInitial(running));
    await waitFor(() => expect(state.isBusy).toBe(false));
    expect(host.readSession).toHaveBeenCalledTimes(2);
    expect(
      messages.find((message) => message.info.id === "run:run-1")?.info.time.completed,
    ).toBeDefined();
  });

  test("a list started before completion cannot undo it even while the newer refresh is pending", async () => {
    const { running, terminal } = timerFixture();
    await renderRunningChat(running);
    let resolveOldList!: (value: HostSessionSummary[]) => void;
    let resolveNewList!: (value: HostSessionSummary[]) => void;
    host.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOldList = resolve;
        }),
    );
    let refresh!: Promise<unknown>;
    await act(async () => {
      refresh = actions.renameSession(summary.id, "renamed");
    });
    host.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNewList = resolve;
        }),
    );
    const dispatch = host.subscribe.mock.lastCall![0] as (event: HostEvent) => void;
    await act(async () => dispatch(terminal));
    await act(async () => {
      resolveOldList([{ ...summary, status: "running" }]);
      await refresh;
    });
    expect(state.isBusy).toBe(false);
    await act(async () => resolveNewList([summary]));
  });

  test("a delayed idle list cannot clear a newer run-start event without a second list request", async () => {
    const { running, terminal } = timerFixture();
    await renderRunningChat(running);
    const dispatch = host.subscribe.mock.lastCall![0] as (event: HostEvent) => void;
    host.listSessions.mockResolvedValue([summary]);
    await act(async () => dispatch(terminal));
    expect(state.isBusy).toBe(false);
    let resolveList!: (value: HostSessionSummary[]) => void;
    host.listSessions.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );
    let refresh!: Promise<unknown>;
    await act(async () => {
      refresh = actions.renameSession(summary.id, "renamed");
    });
    await act(async () =>
      dispatch({
        sessionId: summary.id,
        event: {
          type: "entry_appended",
          entry: {
            id: "start-2",
            sessionId: summary.id,
            sequence: 5,
            kind: "run_started",
            payload: { runId: "run-2" },
            createdAt: "2026-01-01T00:06:00.000Z",
          },
        },
      }),
    );
    await act(async () => {
      resolveList([summary]);
      await refresh;
    });
    expect(state.isBusy).toBe(true);
  });

  test("a terminal event during the very first read schedules repair before a stream exists", async () => {
    const { running, terminal, finished } = timerFixture();
    let resolveInitial!: (value: HostSessionSnapshot) => void;
    host.listSessions.mockResolvedValue([{ ...summary, status: "running" }]);
    host.readSession.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitial = resolve;
        }),
    );
    host.readSession.mockResolvedValue(finished);
    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    act(() => {
      void actions.selectSession(summary.id);
    });
    await waitFor(() => expect(resolveInitial).toBeTypeOf("function"));
    host.listSessions.mockResolvedValue([summary]);
    const dispatch = host.subscribe.mock.lastCall![0] as (event: HostEvent) => void;
    await act(async () => dispatch(terminal));
    await act(async () => resolveInitial(running));
    await waitFor(() => expect(state.isBusy).toBe(false));
    expect(
      messages.find((message) => message.info.id === "run:run-1")?.info.time.completed,
    ).toBeDefined();
  });

  test("bootstraps, hydrates, orchestrates Host mutations, persists UI state, and cleans up", async () => {
    const unsubscribe = vi.fn();
    host.subscribe.mockImplementation((_event, _session, connected) => {
      connected?.();
      return unsubscribe;
    });
    const view = render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );

    expect(workspace.bootState).toBe("checking-server");
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    expect(workspace.activeDirectory).toBe("/project");
    expect(state.sessions.map((item) => item.id)).toEqual(["session-1"]);
    expect(models.selectedModel).toEqual({ providerID: "provider-1", modelID: "model-1" });

    await act(() => actions.selectSession("session-1"));
    await waitFor(() =>
      expect(messages[0]?.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "text", text: "hydrated transcript" }),
        ]),
      ),
    );
    expect(host.readSession).toHaveBeenCalledWith("session-1");

    await act(() => actions.renameSession("session-1", "Renamed"));
    // Existing transcript locks skill edits; first send still pins an explicit
    // allowlist into the Host prompt (and thus the system prompt catalog).
    host.listSkills.mockResolvedValue([
      {
        name: "code-review",
        description: "Review",
        source: "project",
        manual: false,
      },
      {
        name: "impeccable",
        description: "Design",
        source: "host",
        manual: true,
      },
    ]);
    await act(() => actions.sendPrompt("continue"));
    expect(host.renameSession).toHaveBeenCalledWith("session-1", "Renamed");
    expect(host.listSkills).toHaveBeenCalledWith("/project");
    expect(host.prompt).toHaveBeenCalledWith("session-1", "continue", {
      skills: ["code-review"],
    });
    expect(state.isBusy).toBe(true);

    await act(() => actions.setReasoningEffort?.("high"));
    expect(host.setReasoning).toHaveBeenCalledWith("session-1", "high");
    await act(() => actions.setModel({ providerID: "provider-1", modelID: "model-1" }));
    expect(host.setModel).toHaveBeenCalledWith("session-1", {
      connectionId: "provider-1",
      modelId: "model-1",
    });

    await act(() => actions.abortSession());
    expect(host.abort).toHaveBeenCalledWith("session-1");
    expect(await actions.findFiles({ directory: "/project" }, "a")).toEqual(["a.txt"]);

    await act(() => actions.connectToProject("/other"));
    expect(host.registerProject).toHaveBeenCalledWith("/other");
    expect(workspace.activeDirectory).toBe("/other");
    await act(() => actions.removeProject("/other"));
    expect(host.unregisterProject).toHaveBeenCalledWith("/other");

    act(() => actions.setSessionPinned("session-1", true));
    expect(state.sessionMeta["session-1"]?.pinnedAt).toEqual(expect.any(String));
    await act(() => actions.moveSessionToProject("session-1", "/other/"));
    expect(state.sessionMeta["session-1"]).toEqual(
      expect.objectContaining({
        sidebarSection: "projects",
        displayProjectDir: "/other",
        sidebarMovedAt: expect.any(Number),
      }),
    );
    expect(JSON.parse(persisted.values.get(STORAGE_KEYS.SESSION_META) ?? "{}")).toEqual(
      expect.objectContaining({
        "session-1": expect.objectContaining({
          sidebarSection: "projects",
          displayProjectDir: "/other",
        }),
      }),
    );
    await act(() => actions.removeSessionFromProject("session-1"));
    expect(state.sessionMeta["session-1"]).toEqual(
      expect.objectContaining({ sidebarSection: "chats", displayProjectDir: null }),
    );
    await act(() => actions.deleteSession("session-1"));
    expect(host.deleteSession).toHaveBeenCalledWith("session-1");

    view.unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });

  test("opens a new chat in the current project without waiting for other projects' session lists", async () => {
    const created: HostSessionSnapshot = {
      ...snapshot,
      id: "session-new",
      title: "New session",
      reasoning: "none",
      entries: [],
    };
    host.listProjects.mockResolvedValue([{ directory: "/other" }, { directory: "/project" }]);
    host.listSessions.mockImplementation(async (directory: string) =>
      directory === "/project" ? [summary] : [],
    );
    host.createSession.mockResolvedValue(created);

    render(
      <HostProvider>
        <Probe />
      </HostProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession(summary.id));
    expect(transcript.scope?.sessionId).toBe(summary.id);
    expect(messages.length).toBeGreaterThan(0);

    const olderList = Promise.withResolvers<HostSessionSummary[]>();
    const currentList = Promise.withResolvers<HostSessionSummary[]>();
    host.listSessions.mockImplementationOnce(() => olderList.promise);
    let olderRefresh!: Promise<void>;
    await act(async () => {
      olderRefresh = actions.renameSession(summary.id, summary.title);
    });
    host.listSessions.mockImplementation((directory: string) =>
      directory === "/other" ? currentList.promise : Promise.resolve([summary, created]),
    );
    host.readSession.mockImplementation((id: string) =>
      id === created.id ? new Promise<HostSessionSnapshot>(() => {}) : Promise.resolve(snapshot),
    );

    let opened = false;
    await act(async () => {
      void actions.startNewChat().then(() => {
        opened = true;
      });
    });
    expect(host.createSession).toHaveBeenCalledWith({
      directory: "/project",
      model: created.model,
      reasoning: created.reasoning,
    });
    expect(state.activeSessionId).toBe(created.id);
    expect(state.sessions).toContainEqual(
      expect.objectContaining({ id: created.id, directory: "/project", title: "New session" }),
    );
    expect(transcript.scope?.sessionId).toBe(created.id);
    expect(transcript.phase).toBe("ready");
    expect(messages).toEqual([]);
    expect(opened).toBe(true);

    await act(async () => {
      olderList.resolve([]);
      await olderRefresh;
    });
    expect(state.activeSessionId).toBe(created.id);
    expect(state.sessions.map((session) => session.id)).toContain(created.id);

    await act(async () => currentList.resolve([]));
    expect(state.activeSessionId).toBe(created.id);
    expect(state.sessions.filter((session) => session.id === created.id)).toHaveLength(1);
  });

  test("sends an explicit empty allowlist when every skill is disabled in a new chat", async () => {
    const created: HostSessionSnapshot = {
      ...snapshot,
      id: "session-new",
      title: "No skills",
      entries: [],
    };
    host.createSession.mockResolvedValue(created);
    host.listSessions.mockResolvedValue([]);

    render(
      <HostProvider>
        <Probe />
      </HostProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession(null));

    const catalog = [
      {
        name: "code-review",
        description: "Review",
        source: "project" as const,
        manual: false,
      },
    ];
    act(() => {
      actions.ensureSessionSkills(catalog);
      actions.toggleSessionSkill("code-review", catalog);
    });
    await waitFor(() => expect(state.enabledSkillNames).toEqual([]));

    await act(() => actions.sendPrompt("No skills", undefined, []));

    expect(host.prompt).toHaveBeenCalledWith("session-new", "No skills", { skills: [] });
  });

  test("submits only two selected skills from a large auto-enabled catalog", async () => {
    const created: HostSessionSnapshot = {
      ...snapshot,
      id: "session-two-skills",
      title: "Two skills",
      entries: [],
    };
    host.createSession.mockResolvedValue(created);
    host.listSessions.mockResolvedValue([]);

    render(
      <HostProvider>
        <Probe />
      </HostProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession(null));

    const names = [
      "agent-browser",
      "code-review",
      "codebase-design",
      "diagnosing-bugs",
      "dogfood",
      "domain-modeling",
      "grilling",
      "impeccable",
      "prototype",
      "research",
      "resolving-merge-conflicts",
      "tdd",
    ];
    const catalog = names.map((name) => ({
      name,
      description: name,
      source: "project" as const,
      manual: false,
    }));
    act(() => actions.ensureSessionSkills(catalog));
    await waitFor(() => expect(state.enabledSkillNames).toEqual(names));

    const selected = new Set(["dogfood", "impeccable"]);
    for (const name of names.filter((name) => !selected.has(name))) {
      act(() => actions.toggleSessionSkill(name, catalog));
    }
    await waitFor(() => expect(state.enabledSkillNames).toEqual(["dogfood", "impeccable"]));

    await act(() => actions.sendPrompt("Which skills?", undefined, ["dogfood", "impeccable"]));

    expect(host.prompt).toHaveBeenCalledWith("session-two-skills", "Which skills?", {
      skills: ["dogfood", "impeccable"],
    });
  });

  test("steer mode queues an after-part Follow-up without interrupting immediately", async () => {
    host.prompt.mockResolvedValue({
      mode: "follow_up",
      followUp: {
        id: "follow-steer",
        sequence: 1,
        prompt: { text: "steer me" },
        createdAt: "2026-01-01T00:00:02.000Z",
      },
    });

    render(
      <IdentityActorProvider
        actor={{ type: "user", id: "user-1", displayName: "Ada", role: "owner" }}
      >
        <HostProvider>
          <Probe />
        </HostProvider>
      </IdentityActorProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    await act(() => actions.selectSession("session-1"));
    await waitFor(() =>
      expect(messages[0]?.parts?.[0]).toMatchObject({ text: "hydrated transcript" }),
    );

    await act(() => actions.sendPrompt("steer me", "after-part", ["code-review"]));

    expect(host.prompt).toHaveBeenCalledWith("session-1", "steer me", {
      skills: ["code-review"],
    });
    expect(host.sendFollowUpNow).not.toHaveBeenCalled();
    expect(actions.getQueuedPrompts("session-1")).toEqual([
      expect.objectContaining({ id: "follow-steer", text: "steer me", mode: "after-part" }),
    ]);
  });

  test("surfaces bootstrap failure as a stable error state", async () => {
    host.health.mockRejectedValueOnce(new Error("Host offline"));
    render(
      <HostProvider>
        <Probe />
      </HostProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("error"));
    expect(workspace.bootError).toBe("Host offline");
  });

  test("persists Workspace add, switch, and remove while rolling back a failed write", async () => {
    vi.stubGlobal("navigator", { userAgent: "OpenGUI Electron/43.0" });
    render(
      <HostProvider>
        <Probe />
      </HostProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    const initialIds = workspace.workspaces.map(({ id }) => id);

    act(() => actions.createWorkspace({ name: "Remote", serverUrl: "https://remote.test" }));
    const remote = workspace.activeWorkspaceId;
    expect(remote).toMatch(/^host-/u);
    expect(JSON.parse(persisted.values.get(STORAGE_KEYS.WORKSPACES) ?? "[]")).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: remote, name: "Remote" })]),
    );

    act(() => actions.switchWorkspace(initialIds[0]!));
    expect(workspace.activeWorkspaceId).toBe(initialIds[0]);
    expect(persisted.values.get(STORAGE_KEYS.ACTIVE_WORKSPACE_ID)).toBe(initialIds[0]);
    await act(() => actions.removeWorkspace(remote!));
    expect(workspace.workspaces.some(({ id }) => id === remote)).toBe(false);

    const beforeFailure = workspace.workspaces.map(({ id }) => id);
    persisted.failWorkspaces = true;
    act(() => actions.createWorkspace({ name: "Rejected", serverUrl: "https://full.test" }));
    expect(workspace.workspaces.map(({ id }) => id)).toEqual(beforeFailure);
  });

  test("unpins a Project using its workspace-scoped metadata key", async () => {
    const projectKey = makeProjectKey("local", "/project");
    persisted.values.set(
      STORAGE_KEYS.PROJECT_META,
      JSON.stringify({ [projectKey]: { pinnedAt: "2026-01-01T00:00:00.000Z" } }),
    );

    render(
      <HostProvider>
        <Probe />
      </HostProvider>,
    );
    await waitFor(() => expect(workspace.bootState).toBe("ready"));
    expect(workspace.projectMeta[projectKey]?.pinnedAt).toBeTruthy();

    act(() => actions.setProjectPinned("/project", false));

    expect(workspace.projectMeta[projectKey]?.pinnedAt).toBeUndefined();
    expect(
      (
        JSON.parse(persisted.values.get(STORAGE_KEYS.PROJECT_META) ?? "{}") as Record<
          string,
          unknown
        >
      )[projectKey],
    ).toBeUndefined();
  });
});
