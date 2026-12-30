import type { AuraClient } from "@aura/app-sdk";
import type {
  BlameResponse,
  BranchEntry,
  CommitDetails,
  ContributorEntry,
  GraphResponse,
  HistoryRewriteCheckpoint,
  HistoryRewriteResult,
  ParsedDiffFile,
  RemoteEntry,
  RepoStatusSummary,
  RepoTabState,
  ResolvedGitRootInfo,
  StashEntry,
  TagEntry,
  WorkspaceDirEntry,
  WorkspaceRepoDiscoveryItem,
  WorktreeEntry,
} from "../shared/types";

export class ApiRequestError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export const TABS_STATE_KEY = "sourcetrace:tabs:v1";

export type PersistedTabsPayload = {
  tabs: RepoTabState[];
  activeTabId: string | null;
};

function buildQuery(
  params: Record<string, string | number | boolean | undefined | null>,
): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    sp.set(k, String(v));
  }
  const str = sp.toString();
  return str ? `?${str}` : "";
}

export class SourceTraceApi {
  constructor(private readonly client: AuraClient) {}

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.client.backend.fetch(path, init);
    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      message?: string;
      details?: unknown;
    };
    if (!res.ok) {
      throw new ApiRequestError(
        body.error ?? "request_failed",
        body.message ?? `Request failed (${res.status})`,
        res.status,
        body.details,
      );
    }
    return body as T;
  }

  private postJson<T>(
    path: string,
    payload: Record<string, unknown>,
  ): Promise<T> {
    return this.requestJson<T>(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  // Workspace multi-repo discovery
  discoverRepos(
    maxDepth = 4,
  ): Promise<{ repos: WorkspaceRepoDiscoveryItem[] }> {
    return this.requestJson(`/api/workspace/repos${buildQuery({ maxDepth })}`);
  }

  listDirectories(
    dir = ".",
  ): Promise<{ dir: string; entries: WorkspaceDirEntry[] }> {
    return this.requestJson(`/api/workspace/dirs${buildQuery({ dir })}`);
  }

  resolveGitRoot(dir: string): Promise<ResolvedGitRootInfo> {
    return this.requestJson(
      `/api/workspace/resolve-root${buildQuery({ dir })}`,
    );
  }

  initRepo(dir: string): Promise<ResolvedGitRootInfo> {
    return this.postJson("/api/workspace/init", { dir });
  }

  // Repo status, files & contributors
  getStatus(repoPath: string): Promise<RepoStatusSummary> {
    return this.requestJson(`/api/repo/status${buildQuery({ repoPath })}`);
  }

  listFiles(
    repoPath: string,
    ref = "HEAD",
  ): Promise<{ repoPath: string; files: string[] }> {
    return this.requestJson(`/api/repo/files${buildQuery({ repoPath, ref })}`);
  }

  listContributors(
    repoPath: string,
    allBranches = false,
  ): Promise<{ contributors: ContributorEntry[] }> {
    return this.requestJson(
      `/api/repo/contributors${buildQuery({ repoPath, allBranches })}`,
    );
  }

  // Graph & commits
  getGraph(params: {
    repoPath: string;
    ref?: string;
    path?: string | null;
    author?: string;
    search?: string;
    limit?: number;
    skip?: number;
    allRefs?: boolean;
  }): Promise<GraphResponse> {
    return this.requestJson(
      `/api/graph${buildQuery({
        repoPath: params.repoPath,
        ref: params.ref,
        path: params.path ?? undefined,
        author: params.author,
        search: params.search,
        limit: params.limit,
        skip: params.skip,
        allRefs: params.allRefs,
      })}`,
    );
  }

  searchCommits(params: {
    repoPath: string;
    message?: string;
    author?: string;
    sha?: string;
    file?: string;
    change?: string;
    useRegex?: boolean;
    matchCase?: boolean;
    limit?: number;
  }): Promise<GraphResponse> {
    return this.requestJson(`/api/commits/search${buildQuery(params)}`);
  }

  getCommitDetails(repoPath: string, sha: string): Promise<CommitDetails> {
    return this.requestJson(
      `/api/commits/details${buildQuery({ repoPath, sha })}`,
    );
  }

  // Diff, compare, blame & history
  getDiff(params: {
    repoPath: string;
    sha?: string;
    baseRef?: string;
    targetRef?: string;
    staged?: boolean;
    path?: string;
    threeDot?: boolean;
    ignoreWhitespace?: boolean;
  }): Promise<{
    repoPath: string;
    files: ParsedDiffFile[];
    rawDiff: string;
    truncated: boolean;
  }> {
    return this.requestJson(`/api/diff${buildQuery(params)}`);
  }

  compareRefs(params: {
    repoPath: string;
    baseRef: string;
    targetRef: string;
    threeDot?: boolean;
  }): Promise<{
    repoPath: string;
    baseRef: string;
    targetRef: string;
    mergeBase: string | null;
    commits: GraphResponse["rows"];
    files: ParsedDiffFile[];
    truncated: boolean;
  }> {
    return this.requestJson(`/api/compare${buildQuery(params)}`);
  }

  getBlame(params: {
    repoPath: string;
    path: string;
    ref?: string;
    ignoreWhitespace?: boolean;
  }): Promise<BlameResponse> {
    return this.requestJson(`/api/blame${buildQuery(params)}`);
  }

  getFileHistory(params: {
    repoPath: string;
    path: string;
    followRenames?: boolean;
    noMerges?: boolean;
    limit?: number;
  }): Promise<GraphResponse> {
    return this.requestJson(`/api/history/file${buildQuery(params)}`);
  }

  getLineHistory(params: {
    repoPath: string;
    path: string;
    startLine: number;
    endLine: number;
    limit?: number;
  }): Promise<{
    repoPath: string;
    path: string;
    startLine: number;
    endLine: number;
    entries: Array<{
      sha: string;
      shortSha: string;
      authorName: string;
      authorTimestamp: number;
      subject: string;
      patch: string;
    }>;
    truncated: boolean;
  }> {
    return this.requestJson(`/api/history/line${buildQuery(params)}`);
  }

  // Refs & conflict prediction
  getRefs(repoPath: string): Promise<{
    repoPath: string;
    branches: BranchEntry[];
    tags: TagEntry[];
    remotes: RemoteEntry[];
    stashes: StashEntry[];
    worktrees: WorktreeEntry[];
  }> {
    return this.requestJson(`/api/refs${buildQuery({ repoPath })}`);
  }

  predictConflicts(
    repoPath: string,
    sourceRef: string,
    targetRef: string,
  ): Promise<{
    hasConflicts: boolean;
    treeSha: string | null;
    conflicts: string[];
  }> {
    return this.requestJson(
      `/api/predict-conflicts${buildQuery({ repoPath, sourceRef, targetRef })}`,
    );
  }

  // Mutations
  stageAction(payload: {
    repoPath: string;
    action: "stage" | "unstage" | "stage_all" | "unstage_all" | "discard";
    paths?: string[];
  }): Promise<RepoStatusSummary> {
    return this.postJson("/api/staging", payload);
  }

  createCommit(payload: {
    repoPath: string;
    message: string;
    amend?: boolean;
    coAuthors?: string[];
  }): Promise<{ ok: true; sha: string; status: RepoStatusSummary }> {
    return this.postJson("/api/commit", payload);
  }

  manageBranch(payload: {
    repoPath: string;
    action: "create" | "switch" | "rename" | "delete";
    name: string;
    newName?: string;
    baseRef?: string;
    force?: boolean;
  }): Promise<{
    ok: true;
    branches: BranchEntry[];
    status: RepoStatusSummary;
  }> {
    return this.postJson("/api/branches", payload);
  }

  manageStash(payload: {
    repoPath: string;
    action: "push" | "apply" | "pop" | "drop" | "rename";
    ref?: string;
    message?: string;
    includeUntracked?: boolean;
  }): Promise<{ ok: true; stashes: StashEntry[]; status: RepoStatusSummary }> {
    return this.postJson("/api/stashes", payload);
  }

  manageTag(payload: {
    repoPath: string;
    action: "create" | "delete" | "push";
    name: string;
    targetRef?: string;
    message?: string;
    remote?: string;
  }): Promise<{ ok: true; tags: TagEntry[] }> {
    return this.postJson("/api/tags", payload);
  }

  syncRemote(payload: {
    repoPath: string;
    action: "fetch" | "pull" | "push";
    remote?: string;
    branch?: string;
    forceWithLease?: boolean;
    prune?: boolean;
  }): Promise<{ ok: true; output: string; status: RepoStatusSummary }> {
    return this.postJson("/api/sync", payload);
  }

  historyOp(payload: {
    repoPath: string;
    action:
      | "merge"
      | "cherry_pick"
      | "revert"
      | "reset_soft"
      | "reset_mixed"
      | "reset_hard"
      | "continue"
      | "skip"
      | "abort";
    ref?: string;
  }): Promise<{ ok: true; output: string; status: RepoStatusSummary }> {
    return this.postJson("/api/ops", payload);
  }

  // Pure-Git History Editing
  getCheckpoints(
    repoPath: string,
  ): Promise<{ checkpoints: HistoryRewriteCheckpoint[] }> {
    return this.requestJson(
      `/api/history/checkpoints${buildQuery({ repoPath })}`,
    );
  }

  editCommitMessage(payload: {
    repoPath: string;
    sha: string;
    message: string;
  }): Promise<HistoryRewriteResult> {
    return this.postJson("/api/history/edit-message", payload);
  }

  editCommitIdentity(payload: {
    repoPath: string;
    shas: string[];
    authorName?: string;
    authorEmail?: string;
    authorDate?: string;
    committerName?: string;
    committerEmail?: string;
    committerDate?: string;
    syncCommitterToAuthor?: boolean;
  }): Promise<HistoryRewriteResult> {
    return this.postJson("/api/history/edit-identity", payload);
  }

  squashCommits(payload: {
    repoPath: string;
    shas: string[];
    message: string;
    authorName?: string;
    authorEmail?: string;
    authorDate?: string;
    committerName?: string;
    committerEmail?: string;
    committerDate?: string;
  }): Promise<HistoryRewriteResult> {
    return this.postJson("/api/history/squash", payload);
  }

  undoRewrite(payload: {
    repoPath: string;
    restoreSha: string;
    expectedHeadSha?: string;
  }): Promise<{ ok: true; restoredHeadSha: string }> {
    return this.postJson("/api/history/undo", payload);
  }

  // Merge conflicts
  getConflictFile(
    repoPath: string,
    path: string,
  ): Promise<{
    repoPath: string;
    path: string;
    base: string | null;
    ours: string | null;
    theirs: string | null;
    working: string;
  }> {
    return this.requestJson(
      `/api/conflicts/file${buildQuery({ repoPath, path })}`,
    );
  }

  resolveConflictFile(payload: {
    repoPath: string;
    path: string;
    strategy: "ours" | "theirs" | "manual";
    content?: string;
    stage?: boolean;
  }): Promise<{ ok: true; status: RepoStatusSummary }> {
    return this.postJson("/api/conflicts/resolve", payload);
  }

  // AI Helpers
  generateCommitMessage(
    repoPath: string,
    modelOverride?: {
      providerId: string;
      model: string;
      tier?: number | null;
    } | null,
  ): Promise<{ message: string }> {
    return this.postJson("/api/ai/commit-message", {
      repoPath,
      ...(modelOverride
        ? {
            providerId: modelOverride.providerId,
            model: modelOverride.model,
            ...(modelOverride.tier !== undefined
              ? { tier: modelOverride.tier }
              : {}),
          }
        : {}),
    });
  }

  explainCommit(
    repoPath: string,
    sha: string,
    modelOverride?: {
      providerId: string;
      model: string;
      tier?: number | null;
    } | null,
  ): Promise<{ explanation: string }> {
    return this.postJson("/api/ai/explain-commit", {
      repoPath,
      sha,
      ...(modelOverride
        ? {
            providerId: modelOverride.providerId,
            model: modelOverride.model,
            ...(modelOverride.tier !== undefined
              ? { tier: modelOverride.tier }
              : {}),
          }
        : {}),
    });
  }
}

export function formatRelativeTime(unixSeconds: number): string {
  if (!unixSeconds || unixSeconds <= 0) return "—";
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds);
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(months / 12);
  return `${years}y ago`;
}

export function formatIsoWithTimezone(
  unixSeconds: number,
  tz = "+0000",
): string {
  if (!unixSeconds) return "";
  const m = /^([+-])(\d{2})(\d{2})$/.exec(tz);
  const sign = m?.[1] === "-" ? -1 : 1;
  const offsetMin = m ? sign * (Number(m[2]) * 60 + Number(m[3])) : 0;
  const localMs = unixSeconds * 1000 + offsetMin * 60 * 1000;
  const d = new Date(localMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const tzStr = m ? `${m[1]}${m[2]}:${m[3]}` : "Z";
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${tzStr}`;
}

export function computeHeatmapColor(
  timestamp: number,
  minTs: number,
  maxTs: number,
): string {
  if (!timestamp || timestamp <= 0) return "transparent";
  const span = Math.max(1, maxTs - minTs);
  const ratio = Math.min(1, Math.max(0, (timestamp - minTs) / span));
  // Cold (slate-blue) for oldest -> Warm (amber/coral) for most recent
  if (ratio > 0.85) return "#f97316";
  if (ratio > 0.65) return "#f59e0b";
  if (ratio > 0.4) return "#10b981";
  if (ratio > 0.2) return "#3b82f6";
  return "#64748b";
}
