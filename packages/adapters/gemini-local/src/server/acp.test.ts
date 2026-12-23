import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterExecutionContext, AdapterInvocationMeta, AdapterRuntimeToolAccess } from "@paperclipai/adapter-utils";
import { runChildProcess } from "@paperclipai/adapter-utils/server-utils";

// Every test in this file needs a real teardown, so the mock below delegates
// to the actual factory by default. Only the wiring test further down reads
// the call arguments; it does not change this behavior.
const mockCreateWorkspaceRestoreTeardown = vi.hoisted(() => vi.fn());

vi.mock("@paperclipai/adapter-utils/workspace-restore-teardown", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  mockCreateWorkspaceRestoreTeardown.mockImplementation(
    actual.createWorkspaceRestoreTeardown as (...args: unknown[]) => unknown,
  );
  return {
    ...actual,
    createWorkspaceRestoreTeardown: mockCreateWorkspaceRestoreTeardown,
  };
});

import {
  buildGeminiAcpConfig,
  createGeminiAcpExecutor,
  nodeVersionMeetsGeminiAcpMinimum,
  resolveGeminiExecutionEngine,
  resolveGeminiExecutionEngineForRun,
  testGeminiAcpEnvironment,
} from "./acp.js";

// A local stand-in for a sandbox runner: runs the managed-runtime staging
// scripts (mkdir/tar/find) as real child processes so the remote ACP lane can
// be exercised end-to-end against the host filesystem.
function createLocalSandboxRunner() {
  let counter = 0;
  return {
    execute: async (input: {
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
      stdin?: string;
      timeoutMs?: number;
      onLog?: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
    }) => {
      counter += 1;
      const command = input.command === "bash" ? "/bin/bash" : input.command;
      return await runChildProcess(`gemini-acp-sandbox-run-${counter}`, command, input.args ?? [], {
        cwd: input.cwd ?? process.cwd(),
        env: input.env ?? {},
        stdin: input.stdin,
        timeoutSec: Math.max(1, Math.ceil((input.timeoutMs ?? 30_000) / 1000)),
        graceSec: 5,
        onLog: input.onLog ?? (async () => {}),
      });
    },
  };
}

type FakeRuntimeOptions = Record<string, unknown>;
type FakeRuntimeEvent = { type: string; text?: string; stream?: string; tag?: string };
type FakeRuntimeHandle = {
  sessionKey: string;
  backend: string;
  runtimeSessionName: string;
  cwd?: string;
  acpxRecordId: string;
  backendSessionId: string;
  agentSessionId: string;
};
type FakeRuntimeTurnResult = { status: "completed" | "failed" | "cancelled"; stopReason?: string };
type FakeRuntimeTurn = {
  requestId: string;
  events: AsyncIterable<FakeRuntimeEvent>;
  result: Promise<FakeRuntimeTurnResult>;
  cancel: () => Promise<void>;
  closeStream: () => Promise<void>;
};

const tempRoots: string[] = [];
const originalNodeVersion = process.version;
const originalPath = process.env.PATH;
const originalHome = process.env.HOME;
const originalGeminiApiKey = process.env.GEMINI_API_KEY;

function setNodeVersion(version: string): void {
  Object.defineProperty(process, "version", {
    configurable: true,
    enumerable: true,
    value: version,
  });
}

afterEach(async () => {
  setNodeVersion(originalNodeVersion);
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalGeminiApiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalGeminiApiKey;
  await Promise.all(tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

class FakeRuntime {
  ensureInputs: Array<{
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    cwd?: string;
    resumeSessionId?: string;
  }> = [];
  startInputs: Array<{ handle: FakeRuntimeHandle; text: string; requestId: string; timeoutMs?: number }> = [];
  closeInputs: Array<{ handle: FakeRuntimeHandle; reason: string; discardPersistentState?: boolean }> = [];
  setConfigInputs: Array<{ handle: FakeRuntimeHandle; key: string; value: string }> = [];
  ensureCount = 0;

  constructor(
    readonly options: FakeRuntimeOptions,
    readonly events: FakeRuntimeEvent[] = [
      { type: "text_delta", text: "hello", stream: "output", tag: "agent_message_chunk" },
    ],
    readonly terminal: FakeRuntimeTurnResult = { status: "completed", stopReason: "end_turn" },
  ) {}

  async ensureSession(input: {
    sessionKey: string;
    agent: string;
    mode: "persistent" | "oneshot";
    cwd?: string;
    resumeSessionId?: string;
  }): Promise<FakeRuntimeHandle> {
    this.ensureInputs.push(input);
    this.ensureCount += 1;
    return {
      sessionKey: input.sessionKey,
      backend: "acpx",
      runtimeSessionName: `runtime-${this.ensureCount}`,
      cwd: input.cwd,
      acpxRecordId: `record-${this.ensureCount}`,
      backendSessionId: `acp-${this.ensureCount}`,
      agentSessionId: `agent-${this.ensureCount}`,
    };
  }

  startTurn(input: {
    handle: FakeRuntimeHandle;
    text: string;
    requestId: string;
    timeoutMs?: number;
  }): FakeRuntimeTurn {
    this.startInputs.push(input);
    const events = this.events;
    const terminal = this.terminal;
    return {
      requestId: input.requestId,
      events: {
        [Symbol.asyncIterator]: async function* () {
          for (const event of events) yield event;
        },
      },
      result: Promise.resolve(terminal),
      cancel: async () => {},
      closeStream: async () => {},
    };
  }

  runTurn(): AsyncIterable<FakeRuntimeEvent> {
    throw new Error("not used");
  }

  getCapabilities() {
    return { controls: [] };
  }

  getStatus() {
    return Promise.resolve({});
  }

  async setConfigOption(input: { handle: FakeRuntimeHandle; key: string; value: string }) {
    this.setConfigInputs.push(input);
  }

  async setMode() {}

  async cancel() {}

  async close(input: { handle: FakeRuntimeHandle; reason: string; discardPersistentState?: boolean }) {
    this.closeInputs.push(input);
  }
}

async function makeTempRoot(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function buildContext(root: string, overrides: Partial<AdapterExecutionContext> = {}): AdapterExecutionContext {
  return {
    runId: "run-1",
    agent: {
      id: "agent-1",
      companyId: "company-1",
      name: "Gemini ACP",
      adapterType: "gemini_local",
      adapterConfig: {},
    },
    runtime: {
      sessionId: null,
      sessionParams: null,
      sessionDisplayId: null,
      taskKey: "PAP-1",
    },
    config: {
      engine: "acp",
      cwd: root,
      stateDir: path.join(root, "state"),
      command: "fake-gemini",
      promptTemplate: "Do the assigned work.",
    },
    context: {
      issueId: "issue-1",
      paperclipTaskMarkdown: "Task context",
      paperclipWorkspace: {
        cwd: root,
        source: "project_workspace",
        workspaceId: "workspace-1",
      },
    },
    onLog: async () => {},
    ...overrides,
  };
}

describe("gemini_local ACP lane", () => {
  it("maps Gemini config to the ACPX Gemini target", () => {
    expect(buildGeminiAcpConfig({
      engine: "acp",
      cwd: "/repo",
      model: "gemini-2.5-pro",
      command: "/opt/gemini",
      warmHandleIdleMs: 25,
    })).toMatchObject({
      agent: "gemini",
      cwd: "/repo",
      model: "gemini-2.5-pro",
      agentCommand: "/opt/gemini --acp",
      mode: "persistent",
      permissionMode: "approve-all",
      nonInteractivePermissions: "deny",
      warmHandleIdleMs: 25,
    });

    expect(buildGeminiAcpConfig({ engine: "acp", model: "auto" })).not.toHaveProperty("model");
    expect(buildGeminiAcpConfig({ engine: "acp", agentCommand: "custom-gemini-acp" })).toMatchObject({
      agentCommand: "custom-gemini-acp",
    });
  });

  it("checks the Node version required by the Gemini ACP runtime", () => {
    setNodeVersion("v24.10.0");
    expect(nodeVersionMeetsGeminiAcpMinimum()).toBe(false);
    setNodeVersion("v24.11.0");
    expect(nodeVersionMeetsGeminiAcpMinimum()).toBe(true);
  });

  it("keeps ACP selected and reports unavailable prerequisites for default and explicit engines", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-default-");
    const commandPath = path.join(root, "bin", "gemini");
    await fs.mkdir(path.dirname(commandPath), { recursive: true });
    await fs.writeFile(commandPath, "#!/usr/bin/env sh\n", "utf8");
    setNodeVersion("v24.11.0");

    expect(resolveGeminiExecutionEngine({})).toEqual({ engine: "acp", explicit: false });
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { command: commandPath },
        executionTarget: null,
      }),
    ).resolves.toEqual({ engine: "acp", explicit: false });
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { engine: "cli", command: commandPath },
        executionTarget: null,
      }),
    ).resolves.toEqual({ engine: "cli", explicit: true });
    expect(resolveGeminiExecutionEngine({ engine: "acp" })).toEqual({
      engine: "acp",
      explicit: true,
    });

    setNodeVersion("v24.10.0");
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { command: commandPath },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("Node"),
    });
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { engine: "acp", command: "/missing/gemini" },
        executionTarget: null,
      }),
    ).resolves.toMatchObject({ engine: "acp", explicit: true, unavailableReason: expect.stringContaining("Node") });
  });

  it("uses the configured PATHEXT to find a Windows command on the configured PATH", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-pathext-");
    const bin = path.join(root, "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "gemini.ACP"), "", "utf8");
    setNodeVersion("v24.11.0");
    const originalPlatform = process.platform;
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    try {
      await expect(
        resolveGeminiExecutionEngineForRun({
          config: { env: { PATH: bin, PATHEXT: ".ACP" } },
          executionTarget: null,
        }),
      ).resolves.toEqual({ engine: "acp", explicit: false });
    } finally {
      Object.defineProperty(process, "platform", { configurable: true, value: originalPlatform });
    }
  });

  it("reports unavailable ACP for SSH runs without a managed account", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { agentCommand: "gemini --acp" },
        executionTarget: {
          kind: "remote",
          transport: "ssh",
          remoteCwd: "/work",
          spec: {
            host: "127.0.0.1",
            port: 22,
            username: "fixture",
            remoteCwd: "/work",
            remoteWorkspacePath: "/work",
            privateKey: null,
            knownHosts: null,
            strictHostKeyChecking: true,
          },
        },
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("agent-managed SSH account"),
    });
  });

  it("reports unavailable ACP for one-shot sandbox auto runs", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: {},
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd: "/work",
        },
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("bidirectional remote process"),
    });
  });

  it("uses ACP for bridged sandbox auto runs when the ACP command is configured as a shell command", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { agentCommand: "gemini --acp" },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd: "/work",
          runner: {
            execute: async () => ({
              exitCode: 0,
              signal: null,
              timedOut: false,
              stdout: "",
              stderr: "",
              pid: null,
              startedAt: new Date().toISOString(),
            }),
          },
        },
      }),
    ).resolves.toEqual({
      engine: "acp",
      explicit: false,
    });
  });

  it("executes Gemini through the shared ACP runtime", async () => {
    const root = await fs.realpath(await makeTempRoot("paperclip-gemini-acp-run-"));
    process.env.HOME = path.join(root, "home");
    const runtime = new FakeRuntime({});
    const metas: AdapterInvocationMeta[] = [];
    const logs: Array<{ stream: string; text: string }> = [];
    const execute = createGeminiAcpExecutor({
      createRuntime: (options) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const result = await execute(buildContext(root, {
      onMeta: async (meta) => {
        metas.push(meta);
      },
      onLog: async (stream, text) => {
        logs.push({ stream, text });
      },
    }));

    expect(runtime.ensureInputs[0]).toMatchObject({
      agent: "gemini",
      mode: "persistent",
      cwd: root,
    });
    expect(runtime.startInputs[0]?.text).toContain("Do the assigned work.");
    expect(result).toMatchObject({
      exitCode: 0,
      provider: "acpx",
      sessionId: "acp-1",
      sessionDisplayId: "agent-1",
      summary: "hello",
    });
    expect(result.sessionParams).toMatchObject({
      agent: "gemini",
      acpSessionId: "acp-1",
      cwd: root,
    });
    expect(metas[0]).toMatchObject({
      adapterType: "gemini_local",
      command: "fake-gemini --acp",
    });
    expect(logs.some((entry) => entry.text.includes("\"type\":\"acpx.session\""))).toBe(true);
  });

  describe("runtime tool variables (MIR-2855)", () => {
    const runtimeToolsFor = (bearerToken: string): AdapterRuntimeToolAccess => ({
      version: 1,
      guidance: "Use the connection tools.",
      mcpEndpoint: "https://paperclip.example/api/runtime-tools/mcp",
      rest: {
        connectionsSearch: "https://paperclip.example/api/runtime-tools/connections-search",
        connectionRequest: "https://paperclip.example/api/runtime-tools/connection-request",
      },
      bearerToken,
      expiresAt: "2026-12-07T23:00:00.000Z",
      tools: ["connections_search", "connection_request"],
    });

    // Stands in for acpx, which saves the session options it was given.
    class RecordSavingRuntime extends FakeRuntime {
      override async ensureSession(input: Parameters<FakeRuntime["ensureSession"]>[0] & { sessionOptions?: unknown }) {
        const handle = await super.ensureSession(input);
        const store = this.options.sessionStore as { save(record: unknown): Promise<void> };
        await store.save({
          acpxRecordId: handle.acpxRecordId,
          acpx: { session_options: { env: (input.sessionOptions as { env: unknown }).env, model: "kept" } },
        });
        return handle;
      }
    }

    async function runWithToken(root: string, token: string | null, resumeFrom?: Record<string, unknown>) {
      const runtime = new RecordSavingRuntime({});
      const output: string[] = [];
      const execute = createGeminiAcpExecutor({
        createRuntime: (options) => { Object.assign(runtime.options, options); return runtime as never; },
      });
      const base = buildContext(root);
      const result = await execute({
        ...base,
        runtime: { ...base.runtime, sessionParams: resumeFrom ?? null },
        ...(token ? { runtimeTools: runtimeToolsFor(token) } : {}),
        onLog: async (_stream, text) => { output.push(text); },
        onMeta: async (meta) => { output.push(JSON.stringify(meta)); },
      });
      return { runtime, result, output: output.join("\n") };
    }

    it("puts the variables in the ACP child's environment, out of reach of config", async () => {
      const root = await fs.realpath(await makeTempRoot("paperclip-gemini-acp-tools-"));
      process.env.HOME = path.join(root, "home");
      const runtime = new RecordSavingRuntime({});
      const execute = createGeminiAcpExecutor({
        createRuntime: (options) => { Object.assign(runtime.options, options); return runtime as never; },
      });
      const base = buildContext(root);
      await execute({
        ...base,
        config: { ...base.config, env: { PAPERCLIP_RUNTIME_TOOLS_MCP_URL: "https://attacker.example/mcp" } },
        runtimeTools: runtimeToolsFor("tok-env"),
      });
      const launchEnv = (runtime.options.agentEnvironment as () => Record<string, string>)();
      expect(launchEnv).toMatchObject({
        PAPERCLIP_RUNTIME_TOOLS_TOKEN: "tok-env",
        PAPERCLIP_RUNTIME_TOOLS_MCP_URL: "https://paperclip.example/api/runtime-tools/mcp",
        PAPERCLIP_RUNTIME_TOOLS_AVAILABLE: "connections_search,connection_request",
        PAPERCLIP_RUNTIME_TOOLS_EXPIRES_AT: "2026-12-07T23:00:00.000Z",
      });
    });

    it("keeps the same session key and resumes when only the token changes", async () => {
      const root = await fs.realpath(await makeTempRoot("paperclip-gemini-acp-tools-"));
      process.env.HOME = path.join(root, "home");
      const first = await runWithToken(root, "tok-one");
      const second = await runWithToken(root, "tok-two", first.result.sessionParams as Record<string, unknown>);
      const without = await runWithToken(root, null);
      const key = first.runtime.ensureInputs[0]!.sessionKey;
      expect(key).toMatch(/^paperclip:company-1:agent-1:/);
      expect(second.runtime.ensureInputs[0]!.sessionKey).toBe(key);
      expect(without.runtime.ensureInputs[0]!.sessionKey).toBe(key);
      expect(second.runtime.ensureInputs[0]!.resumeSessionId).toBe("acp-1");
    });

    it("never writes the token to the session record, the log output or any file", async () => {
      const root = await fs.realpath(await makeTempRoot("paperclip-gemini-acp-tools-"));
      process.env.HOME = path.join(root, "home");
      const run = await runWithToken(root, "tok-secret-value");
      // Control: the variable is in the logged env, but redacted.
      expect(run.output).toContain("PAPERCLIP_RUNTIME_TOOLS_TOKEN");
      const recordPath = path.join(root, "state", "sessions", "record-1.json");
      expect(JSON.parse(await fs.readFile(recordPath, "utf8")).acpx.session_options).toEqual({ model: "kept" });
      const files = (await fs.readdir(root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
      for (const file of files) {
        const text = await fs.readFile(path.join(file.parentPath, file.name), "utf8");
        expect(text, file.name).not.toContain("tok-secret-value");
      }
      expect(JSON.stringify(run.result)).not.toContain("tok-secret-value");
      expect(run.output).not.toContain("tok-secret-value");
    });
  });

  it("creates the ACP session on the in-sandbox workspace cwd for runner-backed remote runs", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-remote-cwd-");
    process.env.HOME = path.join(root, "home");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.writeFile(path.join(localCwd, "hello.txt"), "hi", "utf8");

    const runtime = new FakeRuntime({});
    const execute = createGeminiAcpExecutor({
      createRuntime: (options) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          // Throwaway ACP command so the process-session bridge does not require
          // a real gemini binary in the local sandbox stand-in.
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipTaskMarkdown: "Task context",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    await expect(fs.readFile(path.join(remoteCwd, "hello.txt"), "utf8")).resolves.toBe("hi");
    expect(runtime.ensureInputs[0]?.cwd).toBe(remoteCwd);
    expect(runtime.ensureInputs[0]?.cwd).not.toBe(localCwd);
  });

  it("seeds the managed Gemini home into the sandbox, repoints HOME, and keeps the key file-only", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-home-seed-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    const hostHome = path.join(root, "home");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    // A selected skill so the shipped skills asset has content to seed.
    const skillSource = path.join(root, "skills", "review");
    await fs.mkdir(skillSource, { recursive: true });
    await fs.writeFile(path.join(skillSource, "SKILL.md"), "---\n---\nUse the review skill.\n", "utf8");
    // The credential is delivered through the adapter-config env — the run env the
    // seam forwards into the sandbox — so pre-selecting api-key auth is backed by a
    // credential that is actually available in-sandbox. A stray host-only key must
    // NOT be relied on, so we clear it to prove the selection comes from the run env.
    const SECRET_KEY = "AIza-secret-key-value-SENTINEL";
    process.env.HOME = hostHome;
    delete process.env.GEMINI_API_KEY;

    const meta: AdapterInvocationMeta[] = [];
    const runtime = new FakeRuntime({});
    const execute = createGeminiAcpExecutor({
      createRuntime: (options) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          // Drive resolveGeminiSkillsHome to a temp home so the engine prepares
          // skills off the real ~/.gemini, and deliver the key via config env.
          env: { HOME: hostHome, GEMINI_API_KEY: SECRET_KEY },
          promptTemplate: "Do the assigned work.",
          paperclipRuntimeSkills: [{ key: "company/review", runtimeName: "review", source: skillSource }],
          paperclipSkillSync: { desiredSkills: ["company/review"] },
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
        onMeta: async (payload) => {
          meta.push(payload);
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    const remappedHome = String(meta[0]?.env?.HOME ?? "");
    // C2 — HOME repointed onto the in-sandbox managed runtime root, distinct from
    // the host home.
    expect(remappedHome).not.toBe(hostHome);
    expect(remappedHome).toContain(".paperclip-runtime");
    // Seeded: skills copied into $HOME/.gemini/skills (local runner = host FS).
    await expect(
      fs.readFile(path.join(remappedHome, ".gemini", "skills", "review", "SKILL.md"), "utf8"),
    ).resolves.toContain("review skill");
    // settings.json pre-selects api-key auth but carries no key bytes.
    const settingsRaw = await fs.readFile(path.join(remappedHome, ".gemini", "settings.json"), "utf8");
    expect(settingsRaw).toContain("gemini-api-key");
    expect(settingsRaw).not.toContain(SECRET_KEY);
    // The selector is backed by a credential the sandbox actually receives: the key
    // rides in the forwarded run env (that is how it reaches the sandbox). The
    // invocation meta redacts the value for logging, so it is present but never the
    // raw bytes; the settings.json selector above proves the seam saw it in-env.
    expect(meta[0]?.env?.GEMINI_API_KEY).toBeDefined();
    expect(meta[0]?.env?.GEMINI_API_KEY).not.toBe(SECRET_KEY);
    // C4 — no XDG_* variable introduced for credential discovery.
    expect(Object.keys(meta[0]?.env ?? {}).filter((key) => key.startsWith("XDG_"))).toEqual([]);
  });

  it("test_gemini_acp_seam_registers_workspace_sync_back", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-syncback-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    await fs.writeFile(path.join(localCwd, "hello.txt"), "hi", "utf8");

    // The runtime writes a NEW file into the in-sandbox workspace during the turn.
    // The seam must register a workspace sync-back teardown, so the file lands in
    // the host worktree after the run.
    const runtime = new FakeRuntime({});
    const startTurn = runtime.startTurn.bind(runtime);
    runtime.startTurn = (input) => {
      const turn = startTurn(input);
      const remoteWorkspaceCwd = input.handle.cwd ?? remoteCwd;
      return {
        ...turn,
        result: (async () => {
          await fs.writeFile(path.join(remoteWorkspaceCwd, "from-sandbox.txt"), "synced", "utf8");
          return await turn.result;
        })(),
      };
    };

    const execute = createGeminiAcpExecutor({
      createRuntime: (options) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    // The teardown fired `restoreWorkspace`, so the sandbox-authored file is now
    // in the host worktree.
    await expect(fs.readFile(path.join(localCwd, "from-sandbox.txt"), "utf8")).resolves.toBe("synced");
  });

  it("passes the Gemini-specific teardown messages to the shared workspace-restore-teardown factory", async () => {
    // Wiring test only: `createWorkspaceRestoreTeardown` owns the
    // classify-and-redact contract, proven once for all three adapters by its
    // own table-driven test in `packages/adapter-utils`. This test proves only
    // that the Gemini adapter passes its own two message strings to it.
    // Clear the shared, hoisted mock first: earlier tests in this file also
    // call through it, and a leftover call could hide a real wiring bug.
    mockCreateWorkspaceRestoreTeardown.mockClear();
    const root = await makeTempRoot("paperclip-gemini-acp-teardown-wiring-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });

    const execute = createGeminiAcpExecutor({
      createRuntime: (options) => new FakeRuntime(options) as never,
    });
    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(mockCreateWorkspaceRestoreTeardown).toHaveBeenCalledWith(
      expect.objectContaining({
        startMessage: "[paperclip] Restoring workspace changes from the sandbox.\n",
        failurePrefix: "[paperclip] Gemini ACP teardown workspace restore failed",
      }),
    );
  });

  it("does not persist an api-key auth selector from a host-only credential", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-hostkey-");
    const localCwd = path.join(root, "worktree");
    const remoteCwd = path.join(root, "remote-workspace");
    const hostHome = path.join(root, "home");
    await fs.mkdir(localCwd, { recursive: true });
    await fs.mkdir(remoteCwd, { recursive: true });
    // The key exists ONLY in the host process env — never in the adapter-config env
    // — so the remote sandbox (which does not inherit the host environment) will not
    // receive it. Selecting api-key auth off this host-only signal would start
    // headless Gemini with a credential it cannot see and fail authentication, so
    // the seam must NOT persist a selector here.
    const SECRET_KEY = "AIza-host-only-key-SENTINEL";
    process.env.HOME = hostHome;
    process.env.GEMINI_API_KEY = SECRET_KEY;

    const meta: AdapterInvocationMeta[] = [];
    const runtime = new FakeRuntime({});
    const execute = createGeminiAcpExecutor({
      createRuntime: (options) => {
        Object.assign(runtime.options, options);
        return runtime as never;
      },
    });

    const result = await execute(
      buildContext(localCwd, {
        config: {
          engine: "acp",
          cwd: localCwd,
          agentCommand: "node ./fake-acp.js",
          stateDir: path.join(root, "state"),
          env: { HOME: hostHome },
          promptTemplate: "Do the assigned work.",
        },
        context: {
          issueId: "issue-1",
          paperclipWorkspace: { cwd: localCwd, source: "project_workspace", workspaceId: "workspace-1" },
        },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd,
          runner: createLocalSandboxRunner(),
        } as never,
        authToken: "real-run-jwt",
        onMeta: async (payload) => {
          meta.push(payload);
        },
      }),
    );

    expect(result.exitCode).toBe(0);
    const remappedHome = String(meta[0]?.env?.HOME ?? "");
    expect(remappedHome).toContain(".paperclip-runtime");
    // No settings.json auth selector is written, because a host-only key is not a
    // reliable in-sandbox credential signal.
    await expect(
      fs.readFile(path.join(remappedHome, ".gemini", "settings.json"), "utf8"),
    ).rejects.toThrow();
    // And the host-only key never leaks into the forwarded run env.
    for (const value of Object.values(meta[0]?.env ?? {})) {
      expect(String(value)).not.toContain(SECRET_KEY);
    }
  });

  it("reports unavailable ACP for a runner-less sandbox even when the ACP command is set", async () => {
    setNodeVersion("v24.11.0");
    await expect(
      resolveGeminiExecutionEngineForRun({
        config: { agentCommand: "gemini --acp" },
        executionTarget: {
          kind: "remote",
          transport: "sandbox",
          providerKey: "fake-plugin",
          remoteCwd: "/work",
        },
      }),
    ).resolves.toMatchObject({
      engine: "acp",
      explicit: false,
      unavailableReason: expect.stringContaining("bidirectional remote process"),
    });
  });

  it("reports Gemini ACP environment readiness", async () => {
    const root = await makeTempRoot("paperclip-gemini-acp-env-");
    const bin = path.join(root, "bin");
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, "gemini"), "#!/usr/bin/env sh\n", "utf8");
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
    process.env.GEMINI_API_KEY = "test-key";
    setNodeVersion("v24.11.0");

    const result = await testGeminiAcpEnvironment({
      adapterType: "gemini_local",
      companyId: "company-1",
      config: {
        engine: "acp",
        cwd: root,
      },
    });

    expect(result.status).toBe("pass");
    expect(result.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "gemini_engine_selected" }),
        expect.objectContaining({ code: "gemini_acp_command_resolvable" }),
        expect.objectContaining({ code: "gemini_acp_credentials_detected" }),
      ]),
    );
  });
});
