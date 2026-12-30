export type ExecResult = {
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
};

export type WorkspaceFsCapability = {
  readFile(relPath: string): Promise<string>;
  readBytes(relPath: string): Promise<Buffer>;
  writeFile(relPath: string, content: string): Promise<void>;
  listDir(
    dir?: string,
  ): Promise<Array<{ name: string; path: string; kind: string }>>;
  stat(targetPath: string): Promise<{
    path: string;
    kind: string;
    size: number;
    modifiedAt: string;
  }>;
  mkdir(dirPath: string): Promise<void>;
  deleteFile(targetPath: string): Promise<void>;
};

export type WorkspaceExecCapability = {
  exec(
    command: string,
    args?: string[],
    options?: { timeoutMs?: number },
  ): Promise<ExecResult>;
};

export type StateCapability = {
  get<T = unknown>(key: string): Promise<T | null>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(): Promise<string[]>;
};

export type AiCapability = {
  complete(input: {
    role?: string;
    providerId?: string;
    model?: string;
    tier?: number | null;
    prompt: string;
    system?: string;
    maxTokens?: number;
    jsonSchema?: unknown;
  }): Promise<{ text: string; object?: unknown }>;
};

export type ModuleHostCapabilities = {
  workspace?: {
    fs?: WorkspaceFsCapability;
    exec?: WorkspaceExecCapability;
  };
  state?: StateCapability;
  ai?: AiCapability;
};

export type HttpHandler = (request: Request) => Response | Promise<Response>;

export type ModuleHostContext = ModuleHostCapabilities & {
  host?: ModuleHostCapabilities;
  capabilities?: ModuleHostCapabilities;
  registerTool?: (name: string, handler: (input: unknown) => unknown) => void;
  onCommand?: (
    commandId: string,
    handler: (payload?: unknown) => unknown,
  ) => void;
  onFetch?: (handler: HttpHandler) => void;
  registerHttpHandler?: (handler: HttpHandler) => void;
};

export class SourceTraceError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "SourceTraceError";
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function resolveExecFn(
  ctx: ModuleHostContext,
): WorkspaceExecCapability["exec"] {
  const execFn =
    ctx.workspace?.exec?.exec ??
    ctx.host?.workspace?.exec?.exec ??
    ctx.capabilities?.workspace?.exec?.exec;
  if (typeof execFn !== "function") {
    throw new SourceTraceError(
      503,
      "capability_unavailable",
      "workspace.exec capability is unavailable.",
    );
  }
  return execFn;
}

export function resolveFs(ctx: ModuleHostContext): WorkspaceFsCapability {
  const fsCap =
    ctx.workspace?.fs ??
    ctx.host?.workspace?.fs ??
    ctx.capabilities?.workspace?.fs;
  if (!fsCap || typeof fsCap.readFile !== "function") {
    throw new SourceTraceError(
      503,
      "capability_unavailable",
      "workspace.fs capability is unavailable.",
    );
  }
  return fsCap;
}

export function resolveState(ctx: ModuleHostContext): StateCapability | null {
  return ctx.state ?? ctx.host?.state ?? ctx.capabilities?.state ?? null;
}

export function resolveAi(ctx: ModuleHostContext): AiCapability | null {
  return ctx.ai ?? ctx.host?.ai ?? ctx.capabilities?.ai ?? null;
}

/**
 * Normalize and validate a relative path strictly inside the Space root.
 * Empty string or "." maps to ".". Rejects leading "/", "..", Windows drive prefixes,
 * backslashes, and control characters.
 */
export function normalizeRepoPath(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") {
    return ".";
  }
  if (typeof raw !== "string") {
    throw new SourceTraceError(
      400,
      "validation_error",
      "repoPath must be a string.",
    );
  }
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed === "" || trimmed === "." || trimmed === "./") {
    return ".";
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      "repoPath contains forbidden control characters.",
    );
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      "repoPath must be relative to the Space workspace root.",
    );
  }
  const cleaned = trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
  if (cleaned === "" || cleaned === ".") {
    return ".";
  }
  const segments = cleaned.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new SourceTraceError(
        400,
        "validation_error",
        `Invalid repoPath segment "${seg}".`,
      );
    }
  }
  return segments.join("/");
}

/**
 * Validate a file/directory path relative to a repo root.
 */
export function normalizeRelativeSubpath(raw: unknown, field = "path"): string {
  if (typeof raw !== "string") {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be a non-empty string.`,
    );
  }
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be a valid relative path.`,
    );
  }
  if (trimmed.startsWith("/") || /^[a-zA-Z]:/.test(trimmed)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be relative, not absolute.`,
    );
  }
  const cleaned = trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be non-empty.`,
    );
  }
  for (const seg of cleaned.split("/")) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new SourceTraceError(
        400,
        "validation_error",
        `${field} contains forbidden segment "${seg}".`,
      );
    }
  }
  return cleaned;
}

export function joinSpaceRelativePath(
  repoPath: string,
  relPath: string,
): string {
  const normRepo = normalizeRepoPath(repoPath);
  const cleanRel = relPath.replace(/^\/+/, "");
  if (normRepo === ".") return cleanRel;
  if (!cleanRel || cleanRel === ".") return normRepo;
  return `${normRepo}/${cleanRel}`;
}

export function validateGitRef(raw: unknown, field = "ref"): string {
  if (typeof raw !== "string") {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be a non-empty string.`,
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be a non-empty string.`,
    );
  }
  if (/[\0\r\n\s]/.test(trimmed)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} contains forbidden whitespace or control characters.`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must not start with "-".`,
    );
  }
  return trimmed;
}

export function validateCommitSha(raw: unknown, field = "sha"): string {
  const ref = validateGitRef(raw, field);
  if (!/^[0-9a-fA-F]{4,40}$/.test(ref)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be a valid hex commit SHA (4-40 chars).`,
    );
  }
  return ref;
}

export function validateSingleLine(
  raw: unknown,
  field: string,
  options: { allowEmpty?: boolean } = {},
): string {
  if (typeof raw !== "string") {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be a string.`,
    );
  }
  const trimmed = raw.trim();
  if (!options.allowEmpty && !trimmed) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must be non-empty.`,
    );
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new SourceTraceError(
      400,
      "validation_error",
      `${field} must not contain line breaks or null bytes.`,
    );
  }
  return trimmed;
}

export function validateCommitMessage(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new SourceTraceError(
      400,
      "validation_error",
      "Commit message must be a string.",
    );
  }
  if (raw.includes("\0")) {
    throw new SourceTraceError(
      400,
      "validation_error",
      "Commit message must not contain null bytes.",
    );
  }
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    throw new SourceTraceError(
      400,
      "validation_error",
      "Commit message cannot be empty.",
    );
  }
  return normalized;
}

export function classifyError(error: unknown): {
  status: number;
  code: string;
  message: string;
  details?: unknown;
} {
  if (error instanceof SourceTraceError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.details !== undefined ? { details: error.details } : {}),
    };
  }
  if (error && typeof error === "object") {
    const rec = error as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
      details?: unknown;
    };
    const code =
      typeof rec.code === "string" && rec.code.length > 0
        ? rec.code
        : "sourcetrace_error";
    const message =
      typeof rec.message === "string" && rec.message.length > 0
        ? rec.message
        : String(error);
    if (code === "space_root_missing" || /no attached folder/i.test(message)) {
      return { status: 409, code: "space_root_missing", message };
    }
    const status =
      typeof rec.status === "number" && rec.status >= 400 && rec.status < 600
        ? rec.status
        : 500;
    return {
      status,
      code,
      message,
      ...(rec.details !== undefined ? { details: rec.details } : {}),
    };
  }
  return {
    status: 500,
    code: "sourcetrace_error",
    message: String(error),
  };
}

export class GitRunner {
  constructor(private readonly execFn: WorkspaceExecCapability["exec"]) {}

  async run(
    repoPath: string,
    args: string[],
    options: { timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const normRepo = normalizeRepoPath(repoPath);
    const fullArgs =
      normRepo === "."
        ? ["--no-pager", ...args]
        : ["-C", normRepo, "--no-pager", ...args];

    const result = await this.execFn("git", fullArgs, options);
    if (result.timedOut) {
      throw new SourceTraceError(
        504,
        "git_timeout",
        `Git command timed out: git ${args[0] ?? ""}`,
      );
    }
    return result;
  }

  async runOrThrow(
    repoPath: string,
    args: string[],
    errorCode = "git_command_failed",
    options: { timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const res = await this.run(repoPath, args, options);
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim();
      if (/not a git repository/i.test(detail)) {
        throw new SourceTraceError(
          409,
          "not_git_repository",
          detail || "Selected directory is not a Git repository.",
        );
      }
      throw new SourceTraceError(
        400,
        errorCode,
        detail || `Git command failed (${args[0] ?? "git"}).`,
      );
    }
    return res;
  }
}
