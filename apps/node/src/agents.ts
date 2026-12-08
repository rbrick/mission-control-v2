import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  AgentLoginSession,
  AgentPromptRequest,
  AgentPromptResponse,
  AgentProviderKind,
  AgentProviderStatus,
} from "@mission-control/protocol/agents";

export interface AgentCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface AgentProcessHandle {
  readonly onOutput: (listener: (chunk: string) => void) => void;
  readonly onExit: (listener: (exitCode: number | null) => void) => void;
  readonly kill: () => void;
}

export interface AgentServiceOptions {
  readonly baseDir: string;
  readonly getServerUrl: () => string;
  readonly getToken: () => Promise<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDir?: string | undefined;
  readonly runCommand?:
    | ((
        executable: string,
        args: ReadonlyArray<string>,
        opts?: { readonly timeoutMs?: number },
      ) => Promise<AgentCommandResult>)
    | undefined;
  readonly spawnCommand?:
    | ((executable: string, args: ReadonlyArray<string>) => AgentProcessHandle)
    | undefined;
  readonly resolveExecutable?:
    | ((candidates: ReadonlyArray<string>) => Promise<string | undefined>)
    | undefined;
}

export interface AgentService {
  readonly listProviders: () => Promise<ReadonlyArray<AgentProviderStatus>>;
  readonly startLogin: (provider: AgentProviderKind) => Promise<AgentLoginSession>;
  readonly getLoginSession: (id: string) => AgentLoginSession | undefined;
  readonly cancelLogin: (id: string) => AgentLoginSession | undefined;
  readonly logout: (
    provider: AgentProviderKind,
  ) => Promise<{ readonly ok: boolean; readonly detail?: string }>;
  readonly prompt: (request: AgentPromptRequest) => Promise<AgentPromptResponse>;
  readonly dispose: () => void;
}

interface ProviderDefinition {
  readonly id: AgentProviderKind;
  readonly name: string;
  readonly binaries: ReadonlyArray<string>;
  readonly loginCommand: string;
  readonly loginArgs: ReadonlyArray<string>;
  readonly logoutArgs?: ReadonlyArray<string> | undefined;
}

const PROVIDERS: ReadonlyArray<ProviderDefinition> = [
  {
    id: "claude",
    name: "Claude Code",
    binaries: ["claude"],
    loginCommand: "claude auth login",
    loginArgs: ["auth", "login"],
    logoutArgs: ["auth", "logout"],
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    binaries: ["codex"],
    loginCommand: "codex login",
    loginArgs: ["login"],
    logoutArgs: ["logout"],
  },
  {
    id: "opencode",
    name: "OpenCode",
    binaries: ["opencode"],
    loginCommand: "opencode auth login",
    loginArgs: ["auth", "login"],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    binaries: ["gemini"],
    loginCommand: "gemini",
    loginArgs: [],
  },
];

const URL_REGEX = /https?:\/\/[^\s"'<>]+/g;

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await NodeFSP.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function defaultResolveExecutable(
  candidates: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): Promise<string | undefined> {
  const isWin = process.platform === "win32";
  const pathSep = isWin ? ";" : ":";
  const rawPath = env["PATH"] ?? env["Path"] ?? "";
  const searchDirs = [
    ...rawPath.split(pathSep).filter(Boolean),
    NodePath.join(homeDir, ".local", "bin"),
    NodePath.join(homeDir, ".npm-global", "bin"),
    ...(isWin
      ? [
          env["APPDATA"] ? NodePath.join(env["APPDATA"], "npm") : "",
          env["LOCALAPPDATA"] ? NodePath.join(env["LOCALAPPDATA"], "Programs") : "",
        ].filter(Boolean)
      : ["/usr/local/bin", "/opt/homebrew/bin"]),
  ];

  const extensions = isWin
    ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [""];

  for (const name of candidates) {
    for (const dir of searchDirs) {
      const cleanDir = dir.replace(/^"|"$/g, "");
      for (const ext of extensions) {
        const fileName = isWin && !name.includes(".") ? `${name}${ext}` : name;
        const full = NodePath.join(cleanDir, fileName);
        if (await fileExists(full)) return full;
      }
    }
  }
  return undefined;
}

function defaultRunCommand(
  executable: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  opts?: { readonly timeoutMs?: number },
): Promise<AgentCommandResult> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      executable,
      [...args],
      {
        env,
        timeout: opts?.timeoutMs ?? 8_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as { code?: unknown }).code === "number"
            ? ((error as { code: number }).code ?? 1)
            : error
              ? 1
              : 0;
        resolve({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          exitCode: code,
        });
      },
    );
  });
}

function defaultSpawnCommand(
  executable: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): AgentProcessHandle {
  const child = NodeChildProcess.spawn(executable, [...args], {
    env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const outputListeners: Array<(chunk: string) => void> = [];
  const exitListeners: Array<(exitCode: number | null) => void> = [];
  const emit = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    for (const listener of outputListeners) listener(text);
  };
  child.stdout?.on("data", emit);
  child.stderr?.on("data", emit);
  child.once("exit", (code) => {
    for (const listener of exitListeners) listener(code);
  });
  child.once("error", () => {
    for (const listener of exitListeners) listener(1);
  });
  return {
    onOutput: (listener) => outputListeners.push(listener),
    onExit: (listener) => exitListeners.push(listener),
    kill: () => {
      try {
        child.kill();
      } catch {
        // Ignore process exit race.
      }
    },
  };
}

export function createAgentService(options: AgentServiceOptions): AgentService {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? NodeOS.homedir();
  const resolveExe =
    options.resolveExecutable ?? ((names) => defaultResolveExecutable(names, env, homeDir));
  const runCmd =
    options.runCommand ?? ((exe, args, opts) => defaultRunCommand(exe, args, env, opts));
  const spawnCmd = options.spawnCommand ?? ((exe, args) => defaultSpawnCommand(exe, args, env));

  interface SessionEntry {
    session: AgentLoginSession;
    handle?: AgentProcessHandle | undefined;
  }

  const loginSessions = new Map<string, SessionEntry>();

  const probeProvider = async (def: ProviderDefinition): Promise<AgentProviderStatus> => {
    const executablePath = await resolveExe(def.binaries);
    if (executablePath === undefined) {
      return {
        id: def.id,
        name: def.name,
        installed: false,
        authenticated: false,
        loginCommand: def.loginCommand,
        detail: `${def.name} CLI not found on PATH.`,
      };
    }

    const versionRes = await runCmd(executablePath, ["--version"], { timeoutMs: 4_000 }).catch(
      () => undefined,
    );
    const version = versionRes?.exitCode === 0 ? versionRes.stdout.trim().split(/\r?\n/)[0] : undefined;

    if (def.id === "claude") {
      const authRes = await runCmd(executablePath, ["auth", "status", "--json"], {
        timeoutMs: 5_000,
      }).catch(() => undefined);
      if (authRes && authRes.stdout.trim()) {
        try {
          const parsed = JSON.parse(authRes.stdout) as {
            loggedIn?: boolean;
            email?: string;
            authMethod?: string;
            subscriptionType?: string;
          };
          if (parsed.loggedIn === true) {
            return {
              id: def.id,
              name: def.name,
              installed: true,
              executablePath,
              ...(version ? { version } : {}),
              authenticated: true,
              ...(parsed.email ? { accountLabel: parsed.email } : {}),
              ...(parsed.authMethod ? { authMethod: parsed.authMethod } : {}),
              loginCommand: def.loginCommand,
              ...(parsed.subscriptionType ? { detail: `Plan: ${parsed.subscriptionType}` } : {}),
            };
          }
        } catch {
          // Fall through to env check.
        }
      }
      if (env["ANTHROPIC_API_KEY"]?.trim()) {
        return {
          id: def.id,
          name: def.name,
          installed: true,
          executablePath,
          ...(version ? { version } : {}),
          authenticated: true,
          authMethod: "apiKey",
          loginCommand: def.loginCommand,
          detail: "Authenticated via ANTHROPIC_API_KEY",
        };
      }
      return {
        id: def.id,
        name: def.name,
        installed: true,
        executablePath,
        ...(version ? { version } : {}),
        authenticated: false,
        loginCommand: def.loginCommand,
        detail: "Not signed in.",
      };
    }

    if (def.id === "codex") {
      const statusRes = await runCmd(executablePath, ["login", "status"], {
        timeoutMs: 5_000,
      }).catch(() => undefined);
      const output = `${statusRes?.stdout ?? ""}\n${statusRes?.stderr ?? ""}`.trim();
      if (statusRes?.exitCode === 0 && !/not logged in/i.test(output)) {
        return {
          id: def.id,
          name: def.name,
          installed: true,
          executablePath,
          ...(version ? { version } : {}),
          authenticated: true,
          authMethod: "chatgpt",
          loginCommand: def.loginCommand,
          ...(output ? { detail: output.split(/\r?\n/)[0] } : {}),
        };
      }
      if (
        (await fileExists(NodePath.join(homeDir, ".codex", "auth.json"))) ||
        Boolean(env["OPENAI_API_KEY"]?.trim())
      ) {
        return {
          id: def.id,
          name: def.name,
          installed: true,
          executablePath,
          ...(version ? { version } : {}),
          authenticated: true,
          authMethod: env["OPENAI_API_KEY"]?.trim() ? "apiKey" : "oauth",
          loginCommand: def.loginCommand,
        };
      }
      return {
        id: def.id,
        name: def.name,
        installed: true,
        executablePath,
        ...(version ? { version } : {}),
        authenticated: false,
        loginCommand: def.loginCommand,
        detail: "Not signed in.",
      };
    }

    if (def.id === "opencode") {
      const hasAuth =
        (await fileExists(NodePath.join(homeDir, ".local", "share", "opencode", "auth.json"))) ||
        Boolean(env["OPENCODE_API_KEY"]?.trim());
      return {
        id: def.id,
        name: def.name,
        installed: true,
        executablePath,
        ...(version ? { version } : {}),
        authenticated: hasAuth,
        loginCommand: def.loginCommand,
        ...(hasAuth ? {} : { detail: "Run `opencode auth login` or set an API key." }),
      };
    }

    const hasGeminiAuth =
      (await fileExists(NodePath.join(homeDir, ".gemini", "oauth_creds.json"))) ||
      Boolean(env["GEMINI_API_KEY"]?.trim());
    return {
      id: def.id,
      name: def.name,
      installed: true,
      executablePath,
      ...(version ? { version } : {}),
      authenticated: hasGeminiAuth,
      loginCommand: def.loginCommand,
      ...(hasGeminiAuth ? {} : { detail: "Run `gemini` to sign in or set GEMINI_API_KEY." }),
    };
  };

  return {
    listProviders: () => Promise.all(PROVIDERS.map(probeProvider)),

    startLogin: async (provider) => {
      const def = PROVIDERS.find((item) => item.id === provider);
      if (def === undefined) {
        throw new Error(`Unknown agent provider: ${provider}`);
      }
      const executablePath = await resolveExe(def.binaries);
      if (executablePath === undefined) {
        throw new Error(`${def.name} CLI is not installed on this machine.`);
      }
      if (def.id === "gemini") {
        throw new Error("Gemini CLI signs in interactively in a terminal or via GEMINI_API_KEY.");
      }

      const id = NodeCrypto.randomUUID();
      const startedAt = new Date().toISOString();
      const entry: SessionEntry = {
        session: {
          id,
          provider,
          state: "pending",
          output: "",
          startedAt,
        },
      };
      loginSessions.set(id, entry);

      const handle = spawnCmd(executablePath, def.loginArgs);
      entry.handle = handle;

      handle.onOutput((chunk) => {
        const nextOutput = (entry.session.output + chunk).slice(-8192);
        const urls = nextOutput.match(URL_REGEX);
        const loginUrl = urls?.at(-1);
        entry.session = {
          ...entry.session,
          output: nextOutput,
          ...(loginUrl ? { loginUrl } : {}),
        };
      });

      handle.onExit((exitCode) => {
        if (entry.session.state !== "pending") return;
        const ok = exitCode === 0;
        entry.session = {
          ...entry.session,
          state: ok ? "succeeded" : "failed",
          finishedAt: new Date().toISOString(),
          ...(ok ? {} : { error: `Login exited with status ${exitCode ?? "unknown"}.` }),
        };
      });

      return entry.session;
    },

    getLoginSession: (id) => loginSessions.get(id)?.session,

    cancelLogin: (id) => {
      const entry = loginSessions.get(id);
      if (entry === undefined) return undefined;
      if (entry.session.state === "pending") {
        entry.handle?.kill();
        entry.session = {
          ...entry.session,
          state: "canceled",
          finishedAt: new Date().toISOString(),
        };
      }
      return entry.session;
    },

    logout: async (provider) => {
      const def = PROVIDERS.find((item) => item.id === provider);
      if (def === undefined) return { ok: false, detail: `Unknown provider: ${provider}` };
      const executablePath = await resolveExe(def.binaries);
      if (executablePath === undefined) {
        return { ok: false, detail: `${def.name} CLI is not installed.` };
      }
      if (!def.logoutArgs) {
        return { ok: false, detail: `${def.name} logout is managed via its local auth files.` };
      }
      const res = await runCmd(executablePath, def.logoutArgs, { timeoutMs: 8_000 });
      return res.exitCode === 0
        ? { ok: true }
        : { ok: false, detail: (res.stderr || res.stdout || "Logout failed").trim() };
    },

    prompt: async (request) => {
      const def = PROVIDERS.find((item) => item.id === request.provider);
      if (def === undefined) throw new Error(`Unknown provider: ${request.provider}`);
      const executablePath = await resolveExe(def.binaries);
      if (executablePath === undefined) {
        throw new Error(`${def.name} CLI is not installed on this machine.`);
      }

      const started = Date.now();
      const rigContext = request.rigId ? `Target rig id: ${request.rigId}. ` : "";
      const systemPrompt = [
        "You are an observatory operations assistant for Mission Control.",
        rigContext + "Use the mission-control MCP tools to inspect rig status, catalog targets, sequences, and equipment safely.",
        "Never slew or start an imaging sequence if the safety monitor reports unsafe conditions.",
      ].join(" ");

      if (def.id === "claude") {
        const token = await options.getToken();
        const serverUrl = options.getServerUrl().replace(/\/+$/, "");
        const mcpFile = NodePath.join(
          options.baseDir,
          `.mcp-${NodeCrypto.randomUUID()}.json`,
        );
        await NodeFSP.mkdir(options.baseDir, { recursive: true });
        await NodeFSP.writeFile(
          mcpFile,
          JSON.stringify(
            {
              mcpServers: {
                "mission-control": {
                  type: "http",
                  url: `${serverUrl}/mcp`,
                  headers: { Authorization: `Bearer ${token}` },
                },
              },
            },
            null,
            2,
          ),
          { encoding: "utf8", mode: 0o600 },
        );
        try {
          const result = await runCmd(
            executablePath,
            [
              "-p",
              request.prompt,
              "--output-format",
              "json",
              "--mcp-config",
              mcpFile,
              "--strict-mcp-config",
              "--allowedTools",
              "mcp__mission-control__*",
              "--system-prompt",
              systemPrompt,
            ],
            { timeoutMs: 90_000 },
          );
          if (result.exitCode !== 0) {
            throw new Error((result.stderr || result.stdout || "Claude prompt failed").trim());
          }
          let reply = result.stdout.trim();
          try {
            const parsed = JSON.parse(reply) as { result?: unknown };
            if (typeof parsed.result === "string") {
              reply = parsed.result;
            }
          } catch {
            // Keep raw stdout when plain text was emitted.
          }
          return {
            provider: def.id,
            reply,
            durationMs: Date.now() - started,
          };
        } finally {
          await NodeFSP.rm(mcpFile, { force: true }).catch(() => undefined);
        }
      }

      const args =
        def.id === "codex"
          ? ["exec", `${systemPrompt}\n\nUser request: ${request.prompt}`]
          : def.id === "opencode"
            ? ["run", `${systemPrompt}\n\nUser request: ${request.prompt}`]
            : ["-p", `${systemPrompt}\n\nUser request: ${request.prompt}`];
      const result = await runCmd(executablePath, args, { timeoutMs: 90_000 });
      if (result.exitCode !== 0) {
        throw new Error((result.stderr || result.stdout || `${def.name} prompt failed`).trim());
      }
      return {
        provider: def.id,
        reply: result.stdout.trim(),
        durationMs: Date.now() - started,
      };
    },

    dispose: () => {
      for (const entry of loginSessions.values()) {
        if (entry.session.state === "pending") {
          entry.handle?.kill();
          entry.session = {
            ...entry.session,
            state: "canceled",
            finishedAt: new Date().toISOString(),
          };
        }
      }
    },
  };
}
