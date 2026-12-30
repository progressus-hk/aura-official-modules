export type GitWorktreeEntry = {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  detached: boolean;
};

type ExecResult = {
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
};

type ExecCapability = {
  exec: (
    command: string,
    args?: string[],
    options?: { timeoutMs?: number },
  ) => Promise<ExecResult>;
};

type WorkspaceCapabilities = {
  workspace?: {
    exec?: ExecCapability;
  };
};

type HttpHandler = (request: Request) => Response | Promise<Response>;

type ModuleHostContext = WorkspaceCapabilities & {
  host?: WorkspaceCapabilities;
  capabilities?: WorkspaceCapabilities;
  registerTool?: (name: string, handler: (input: unknown) => unknown) => void;
  onFetch?: (handler: HttpHandler) => void;
  registerHttpHandler?: (handler: HttpHandler) => void;
};

class GitWorktreeBackendError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "GitWorktreeBackendError";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function resolveExecFn(ctx: ModuleHostContext): ExecCapability["exec"] {
  const execFn =
    ctx.workspace?.exec?.exec ??
    ctx.host?.workspace?.exec?.exec ??
    ctx.capabilities?.workspace?.exec?.exec;
  if (typeof execFn !== "function") {
    throw new GitWorktreeBackendError(
      503,
      "capability_unavailable",
      "workspace.exec capability is unavailable.",
    );
  }
  return execFn;
}

function validateSafeArg(
  raw: unknown,
  field: string,
  options: { allowSpaces?: boolean } = {},
): string {
  if (typeof raw !== "string") {
    throw new GitWorktreeBackendError(
      400,
      "validation_error",
      `${field} must be a non-empty string.`,
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new GitWorktreeBackendError(
      400,
      "validation_error",
      `${field} must be a non-empty string.`,
    );
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new GitWorktreeBackendError(
      400,
      "validation_error",
      `${field} contains forbidden control characters.`,
    );
  }
  if (!options.allowSpaces && /\s/.test(trimmed)) {
    throw new GitWorktreeBackendError(
      400,
      "validation_error",
      `${field} must not contain whitespace.`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new GitWorktreeBackendError(
      400,
      "validation_error",
      `${field} must not start with "-".`,
    );
  }
  return trimmed;
}

export function parseGitWorktreePorcelain(output: string): GitWorktreeEntry[] {
  const worktrees: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;

  const flush = () => {
    if (current) {
      worktrees.push(current);
      current = null;
    }
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      flush();
      continue;
    }

    if (line.startsWith("worktree ")) {
      flush();
      current = {
        path: line.slice("worktree ".length),
        head: "",
        branch: null,
        bare: false,
        detached: false,
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : ref;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "detached") {
      current.detached = true;
    }
  }

  flush();
  return worktrees;
}

function classifyError(error: unknown): {
  status: number;
  code: string;
  message: string;
} {
  if (error instanceof GitWorktreeBackendError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
    };
  }
  if (error && typeof error === "object") {
    const record = error as {
      code?: unknown;
      status?: unknown;
      message?: unknown;
    };
    const code =
      typeof record.code === "string" && record.code.length > 0
        ? record.code
        : "git_worktree_error";
    const message =
      typeof record.message === "string" && record.message.length > 0
        ? record.message
        : String(error);
    if (code === "space_root_missing" || /no attached folder/i.test(message)) {
      return {
        status: 409,
        code: "space_root_missing",
        message,
      };
    }
    const status =
      typeof record.status === "number" &&
      record.status >= 400 &&
      record.status < 600
        ? record.status
        : 500;
    return { status, code, message };
  }
  return {
    status: 500,
    code: "git_worktree_error",
    message: String(error),
  };
}

function normalizeRoutePath(pathname: string): string {
  if (pathname === "/api") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4);
  return pathname;
}

export function activate(ctx: ModuleHostContext) {
  const exec = resolveExecFn(ctx);

  const runGit = async (args: string[]): Promise<ExecResult> => {
    const result = await exec("git", args);
    if (result.timedOut) {
      throw new GitWorktreeBackendError(
        504,
        "git_timeout",
        "Git command timed out.",
      );
    }
    return result;
  };

  const listWorktrees = async (
    includeBare = true,
  ): Promise<GitWorktreeEntry[]> => {
    const res = await runGit(["worktree", "list", "--porcelain"]);
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim();
      if (/not a git repository/i.test(detail)) {
        throw new GitWorktreeBackendError(
          409,
          "not_git_repository",
          detail || "Attached Space folder is not a Git repository.",
        );
      }
      throw new GitWorktreeBackendError(
        400,
        "git_worktree_list_failed",
        detail || "Failed to list Git worktrees.",
      );
    }
    const entries = parseGitWorktreePorcelain(res.stdout);
    return includeBare ? entries : entries.filter((entry) => !entry.bare);
  };

  const worktreeList = async (rawInput: unknown) => {
    const input = asRecord(rawInput);
    const includeBare =
      input.include_bare !== undefined
        ? Boolean(input.include_bare)
        : input.includeBare !== undefined
          ? Boolean(input.includeBare)
          : true;
    const worktrees = await listWorktrees(includeBare);
    return { worktrees };
  };

  const worktreeCreate = async (rawInput: unknown) => {
    const input = asRecord(rawInput);
    const branch = validateSafeArg(input.branch, "branch");
    const targetPath = validateSafeArg(input.path, "path", {
      allowSpaces: true,
    });
    const rawBaseRef = input.baseRef ?? input.base_ref;
    const baseRef =
      typeof rawBaseRef === "string" && rawBaseRef.trim().length > 0
        ? validateSafeArg(rawBaseRef, "baseRef")
        : undefined;

    const addArgs = ["worktree", "add", "-b", branch, targetPath];
    if (baseRef) {
      addArgs.push(baseRef);
    }

    let res = await runGit(addArgs);
    if (res.exitCode !== 0) {
      const branchCheck = await runGit([
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]);
      if (branchCheck.exitCode === 0) {
        res = await runGit(["worktree", "add", targetPath, branch]);
      }
    }

    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim();
      if (/not a git repository/i.test(detail)) {
        throw new GitWorktreeBackendError(409, "not_git_repository", detail);
      }
      throw new GitWorktreeBackendError(
        400,
        "git_worktree_create_failed",
        detail || `Failed to create worktree for branch "${branch}".`,
      );
    }

    const worktrees = await listWorktrees(true);
    return {
      ok: true,
      branch,
      path: targetPath,
      worktrees,
    };
  };

  const worktreeRemove = async (rawInput: unknown) => {
    const input = asRecord(rawInput);
    const targetPath = validateSafeArg(input.path, "path", {
      allowSpaces: true,
    });
    const force = input.force === true;

    const args = ["worktree", "remove"];
    if (force) {
      args.push("--force");
    }
    args.push(targetPath);

    const res = await runGit(args);
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim();
      if (/not a git repository/i.test(detail)) {
        throw new GitWorktreeBackendError(409, "not_git_repository", detail);
      }
      throw new GitWorktreeBackendError(
        400,
        "git_worktree_remove_failed",
        detail || `Failed to remove worktree "${targetPath}".`,
      );
    }

    const worktrees = await listWorktrees(true);
    return {
      ok: true,
      path: targetPath,
      worktrees,
    };
  };

  const handleHttp: HttpHandler = async (request) => {
    const url = new URL(request.url, "http://localhost");
    const routePath = normalizeRoutePath(url.pathname);
    const method = request.method.toUpperCase();

    if (routePath !== "/worktrees") {
      return Response.json(
        { error: "not_found", message: `Unknown route: ${routePath}` },
        { status: 404 },
      );
    }

    try {
      if (method === "GET") {
        const includeBareParam = url.searchParams.get("include_bare");
        const includeBare = includeBareParam !== "false";
        const result = await worktreeList({ include_bare: includeBare });
        return Response.json(result);
      }

      if (method === "POST") {
        let payload: unknown;
        try {
          payload = await request.json();
        } catch {
          throw new GitWorktreeBackendError(
            400,
            "invalid_json",
            "Request body must be valid JSON.",
          );
        }
        const result = await worktreeCreate(payload);
        return Response.json(result, { status: 201 });
      }

      if (method === "DELETE") {
        let payload: Record<string, unknown> = {};
        const text = await request.text().catch(() => "");
        if (text.trim().length > 0) {
          try {
            payload = asRecord(JSON.parse(text));
          } catch {
            throw new GitWorktreeBackendError(
              400,
              "invalid_json",
              "Request body must be valid JSON.",
            );
          }
        }
        const pathValue = payload.path ?? url.searchParams.get("path");
        const forceValue =
          payload.force !== undefined
            ? payload.force === true
            : url.searchParams.get("force") === "true";
        const result = await worktreeRemove({
          path: pathValue,
          force: forceValue,
        });
        return Response.json(result);
      }

      return Response.json(
        {
          error: "method_not_allowed",
          message: `Unsupported method ${method}`,
        },
        { status: 405 },
      );
    } catch (error) {
      const classified = classifyError(error);
      return Response.json(
        {
          error: classified.code,
          message: classified.message,
        },
        { status: classified.status },
      );
    }
  };

  ctx.registerTool?.("worktree_list", worktreeList);
  ctx.registerTool?.("worktree_create", worktreeCreate);
  ctx.registerTool?.("worktree_remove", worktreeRemove);

  if (typeof ctx.registerHttpHandler === "function") {
    ctx.registerHttpHandler(handleHttp);
  } else {
    ctx.onFetch?.(handleHttp);
  }

  return {
    fetch: handleHttp,
    tools: {
      worktree_list: worktreeList,
      worktree_create: worktreeCreate,
      worktree_remove: worktreeRemove,
    },
  };
}
