import type {
  ResolvedGitRootInfo,
  WorkspaceDirEntry,
  WorkspaceRepoDiscoveryItem,
} from "../shared/types";
import {
  type GitRunner,
  joinSpaceRelativePath,
  normalizeRepoPath,
  SourceTraceError,
  type WorkspaceFsCapability,
} from "./git-runner";
import { parseStatusPorcelainV2 } from "./parsers";

const IGNORED_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".nuxt",
  ".vite",
  ".turbo",
  ".cache",
  ".pnpm-store",
  "coverage",
  "vendor",
  "Pods",
]);

function repoDisplayName(repoPath: string): string {
  if (repoPath === ".") return "Workspace Root";
  const parts = repoPath.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? repoPath;
}

export async function discoverWorkspaceRepos(
  fs: WorkspaceFsCapability,
  git: GitRunner,
  options: { maxDepth?: number } = {},
): Promise<WorkspaceRepoDiscoveryItem[]> {
  const maxDepth = Math.min(Math.max(1, options.maxDepth ?? 4), 6);
  const foundCandidates: Array<{
    repoPath: string;
    isWorktreeOrSubmodule: boolean;
  }> = [];

  const queue: Array<{ dir: string; depth: number }> = [{ dir: ".", depth: 0 }];
  const visitedDirs = new Set<string>();
  const MAX_VISITED = 250;

  while (queue.length > 0 && visitedDirs.size < MAX_VISITED) {
    const current = queue.shift();
    if (!current) break;
    if (visitedDirs.has(current.dir)) continue;
    visitedDirs.add(current.dir);

    let entries: Array<{ name: string; path: string; kind: string }>;
    try {
      entries = await fs.listDir(current.dir === "." ? undefined : current.dir);
    } catch (error) {
      if (current.dir === ".") {
        throw error;
      }
      continue;
    }

    const gitEntry = entries.find((e) => e.name === ".git");
    if (gitEntry) {
      foundCandidates.push({
        repoPath: current.dir,
        isWorktreeOrSubmodule: gitEntry.kind !== "directory",
      });
    }

    if (current.depth >= maxDepth) continue;

    for (const entry of entries) {
      if (entry.kind !== "directory") continue;
      if (IGNORED_SCAN_DIRS.has(entry.name)) continue;
      // Allow `.worktrees` and hidden repo containers while skipping noisy dot dirs
      if (
        entry.name.startsWith(".") &&
        entry.name !== ".worktrees" &&
        entry.name !== ".git-worktrees"
      ) {
        continue;
      }
      const nextDir = joinSpaceRelativePath(current.dir, entry.name);
      queue.push({ dir: nextDir, depth: current.depth + 1 });
    }
  }

  const results: WorkspaceRepoDiscoveryItem[] = [];
  for (const candidate of foundCandidates) {
    const statusRes = await git
      .run(candidate.repoPath, ["status", "--porcelain=v2", "--branch", "-z"])
      .catch(() => null);
    if (!statusRes || statusRes.exitCode !== 0) {
      continue;
    }
    const parsed = parseStatusPorcelainV2(statusRes.stdout);
    results.push({
      repoPath: candidate.repoPath,
      name: repoDisplayName(candidate.repoPath),
      isWorktreeOrSubmodule: candidate.isWorktreeOrSubmodule,
      branch: parsed.branch ?? (parsed.detached ? "detached" : null),
      head: parsed.head,
      dirtyCount: parsed.files.length,
    });
  }

  return results.sort((a, b) => {
    if (a.repoPath === ".") return -1;
    if (b.repoPath === ".") return 1;
    return a.repoPath.localeCompare(b.repoPath);
  });
}

export async function listWorkspaceDirectories(
  fs: WorkspaceFsCapability,
  rawDir: unknown,
): Promise<{ dir: string; entries: WorkspaceDirEntry[] }> {
  const dir = normalizeRepoPath(rawDir);
  const rawEntries = await fs.listDir(dir === "." ? undefined : dir);

  const dirsOnly = rawEntries
    .filter((entry) => entry.kind === "directory" && entry.name !== ".git")
    .sort((a, b) => a.name.localeCompare(b.name));

  const enriched: WorkspaceDirEntry[] = [];
  for (const entry of dirsOnly) {
    const entryPath = joinSpaceRelativePath(dir, entry.name);
    let hasGitMarker = false;
    try {
      await fs.stat(joinSpaceRelativePath(entryPath, ".git"));
      hasGitMarker = true;
    } catch {
      hasGitMarker = false;
    }
    enriched.push({
      name: entry.name,
      path: entryPath,
      kind: "directory",
      hasGitMarker,
    });
  }

  return { dir, entries: enriched };
}

/**
 * Resolve any workspace directory into its Git repository root (relative to space.rootPath)
 * and optional subdirectory scope filter (`scopeSubpath`).
 */
export async function resolveGitRootForDirectory(
  fs: WorkspaceFsCapability,
  git: GitRunner,
  rawDir: unknown,
): Promise<ResolvedGitRootInfo> {
  const requestedPath = normalizeRepoPath(rawDir);

  if (requestedPath !== ".") {
    try {
      const info = await fs.stat(requestedPath);
      if (info.kind !== "directory") {
        throw new SourceTraceError(
          400,
          "not_a_directory",
          `"${requestedPath}" is not a directory.`,
        );
      }
    } catch (error) {
      if (error instanceof SourceTraceError) throw error;
      throw new SourceTraceError(
        404,
        "directory_not_found",
        `Directory "${requestedPath}" does not exist in this Space.`,
      );
    }
  }

  const revRes = await git.run(requestedPath, [
    "rev-parse",
    "--is-inside-work-tree",
    "--show-prefix",
    "--git-dir",
  ]);
  if (revRes.exitCode !== 0) {
    return {
      requestedPath,
      isGitRepo: false,
      repoPath: null,
      scopeSubpath: null,
      gitDir: null,
      branch: null,
      head: null,
    };
  }

  const lines = revRes.stdout.split(/\r?\n/);
  const insideWorkTree = (lines[0] ?? "").trim() === "true";
  const prefix = (lines[1] ?? "").trim().replace(/\/+$/, "");
  const gitDir = (lines[2] ?? "").trim() || null;

  if (!insideWorkTree) {
    return {
      requestedPath,
      isGitRepo: false,
      repoPath: null,
      scopeSubpath: null,
      gitDir,
      branch: null,
      head: null,
    };
  }

  // Derive relative repo root inside the workspace from requestedPath & git --show-prefix.
  let repoPath = requestedPath;
  let scopeSubpath: string | null = null;

  if (prefix) {
    scopeSubpath = prefix;
    if (requestedPath === ".") {
      // Space root itself is a subdirectory of a parent repo outside space root;
      // keep repoPath = "." so every `git -C .` stays inside space root.
      repoPath = ".";
    } else if (requestedPath === prefix) {
      repoPath = ".";
    } else if (requestedPath.endsWith(`/${prefix}`)) {
      repoPath = requestedPath.slice(0, -(prefix.length + 1)) || ".";
    } else {
      repoPath = requestedPath;
    }
  }

  const statusRes = await git.run(repoPath, [
    "status",
    "--porcelain=v2",
    "--branch",
    "-z",
  ]);
  const parsed =
    statusRes.exitCode === 0 ? parseStatusPorcelainV2(statusRes.stdout) : null;

  return {
    requestedPath,
    isGitRepo: true,
    repoPath,
    scopeSubpath,
    gitDir,
    branch: parsed?.branch ?? (parsed?.detached ? "detached" : null),
    head: parsed?.head ?? null,
  };
}

export async function initGitRepository(
  git: GitRunner,
  rawDir: unknown,
): Promise<ResolvedGitRootInfo> {
  const repoPath = normalizeRepoPath(rawDir);
  await git.runOrThrow(repoPath, ["init"], "git_init_failed");
  return {
    requestedPath: repoPath,
    isGitRepo: true,
    repoPath,
    scopeSubpath: null,
    gitDir: ".git",
    branch: null,
    head: null,
  };
}
