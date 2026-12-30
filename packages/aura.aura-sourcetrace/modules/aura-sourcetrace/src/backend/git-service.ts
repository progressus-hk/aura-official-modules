import type {
  BlameResponse,
  BranchEntry,
  CommitChangedFile,
  CommitDetails,
  ContributorEntry,
  GraphResponse,
  ParsedDiffFile,
  PausedOperationKind,
  RemoteEntry,
  RepoStatusSummary,
  StashEntry,
  TagEntry,
  WorktreeEntry,
} from "../shared/types";
import {
  type AiCapability,
  type GitRunner,
  joinSpaceRelativePath,
  normalizeRelativeSubpath,
  normalizeRepoPath,
  SourceTraceError,
  validateCommitMessage,
  validateCommitSha,
  validateGitRef,
  validateSingleLine,
  type WorkspaceFsCapability,
} from "./git-runner";
import {
  buildRemoteCommitUrl,
  computeGraphLanes,
  FIELD_SEP,
  parseBlamePorcelain,
  parseBranchesOutput,
  parseContributorsOutput,
  parseDecorations,
  parseLogRecords,
  parseRawCommitObject,
  parseRemotesOutput,
  parseStashesOutput,
  parseStatusPorcelainV2,
  parseTagsOutput,
  parseUnifiedDiff,
  parseWorktreesPorcelain,
  RECORD_SEP,
} from "./parsers";

const GRAPH_LOG_FORMAT = [
  "%H",
  "%P",
  "%an",
  "%ae",
  "%at",
  "%cn",
  "%ce",
  "%ct",
  "%D",
  "%s",
].join(FIELD_SEP);

export class SourceTraceGitService {
  constructor(
    private readonly git: GitRunner,
    private readonly fs: WorkspaceFsCapability,
    private readonly ai: AiCapability | null,
  ) {}

  private async detectPausedOperation(
    repoPath: string,
  ): Promise<PausedOperationKind> {
    const check = async (name: string) => {
      try {
        await this.fs.stat(joinSpaceRelativePath(repoPath, `.git/${name}`));
        return true;
      } catch {
        return false;
      }
    };

    if ((await check("rebase-merge")) || (await check("rebase-apply"))) {
      return "rebase";
    }
    if (await check("MERGE_HEAD")) return "merge";
    if (await check("CHERRY_PICK_HEAD")) return "cherry-pick";
    if (await check("REVERT_HEAD")) return "revert";
    if (await check("BISECT_LOG")) return "bisect";
    return null;
  }

  async getStatus(rawRepoPath?: string): Promise<RepoStatusSummary> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const res = await this.git.runOrThrow(
      repoPath,
      ["status", "--porcelain=v2", "--branch", "-z", "-uall"],
      "git_status_failed",
    );
    const parsed = parseStatusPorcelainV2(res.stdout);
    const pausedOperation = await this.detectPausedOperation(repoPath);

    const [nameRes, emailRes] = await Promise.all([
      this.git.run(repoPath, ["config", "user.name"]),
      this.git.run(repoPath, ["config", "user.email"]),
    ]);

    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;
    let conflictedCount = 0;
    for (const f of parsed.files) {
      if (f.conflicted) conflictedCount += 1;
      else if (f.untracked) untrackedCount += 1;
      else {
        if (f.staged) stagedCount += 1;
        if (f.unstaged) unstagedCount += 1;
      }
    }

    return {
      repoPath,
      branch: parsed.branch,
      head: parsed.head,
      detached: parsed.detached,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      pausedOperation,
      files: parsed.files,
      stagedCount,
      unstagedCount,
      untrackedCount,
      conflictedCount,
      currentUser: {
        name: nameRes.exitCode === 0 ? nameRes.stdout.trim() || null : null,
        email: emailRes.exitCode === 0 ? emailRes.stdout.trim() || null : null,
      },
    };
  }

  async getGraph(options: {
    repoPath?: string;
    ref?: string;
    path?: string;
    author?: string;
    search?: string;
    limit?: number;
    skip?: number;
    allRefs?: boolean;
  }): Promise<GraphResponse> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const limit = Math.min(Math.max(1, options.limit ?? 80), 250);
    const skip = Math.max(0, options.skip ?? 0);

    const args = [
      "log",
      "--topo-order",
      "--decorate=full",
      `--format=${RECORD_SEP}${GRAPH_LOG_FORMAT}`,
      `-n`,
      String(limit + 1),
      `--skip=${skip}`,
    ];

    if (options.ref && options.ref.trim()) {
      args.push(validateGitRef(options.ref, "ref"));
    } else if (options.allRefs !== false) {
      args.push("--all");
    }

    if (options.author && options.author.trim()) {
      args.push(`--author=${validateSingleLine(options.author, "author")}`);
    }
    if (options.search && options.search.trim()) {
      const q = validateSingleLine(options.search, "search");
      args.push("--regexp-ignore-case", `--grep=${q}`);
    }
    if (options.path && options.path.trim()) {
      args.push("--", normalizeRelativeSubpath(options.path, "path"));
    }

    const [logRes, statusRes, unpushedRes] = await Promise.all([
      this.git.run(repoPath, args),
      this.git.run(repoPath, ["status", "--porcelain=v2", "--branch", "-z"]),
      this.git.run(repoPath, ["rev-list", "HEAD", "--not", "--remotes"]),
    ]);

    const status =
      statusRes.exitCode === 0
        ? parseStatusPorcelainV2(statusRes.stdout)
        : null;

    if (logRes.exitCode !== 0) {
      const detail = logRes.stderr.trim() || logRes.stdout.trim();
      if (
        /does not have any commits yet|your current branch .* yet/i.test(detail)
      ) {
        return {
          repoPath,
          rows: [],
          totalLanes: 1,
          hasMore: false,
          skip,
          limit,
          truncated: false,
          wip: {
            headSha: null,
            stagedCount: 0,
            unstagedCount: 0,
            untrackedCount:
              status?.files.filter((f) => f.untracked).length ?? 0,
            conflictedCount: 0,
          },
        };
      }
      if (/not a git repository/i.test(detail)) {
        throw new SourceTraceError(409, "not_git_repository", detail);
      }
      throw new SourceTraceError(
        400,
        "git_log_failed",
        detail || "Failed to load commit graph.",
      );
    }

    const parsedAll = parseLogRecords(logRes.stdout);
    const hasMore = parsedAll.length > limit;
    const commits = hasMore ? parsedAll.slice(0, limit) : parsedAll;

    const unpublishedShas =
      unpushedRes.exitCode === 0
        ? new Set(
            unpushedRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
          )
        : null;

    const { rows, totalLanes } = computeGraphLanes(commits, {
      headSha: status?.head ?? null,
      unpublishedShas,
    });

    let stagedCount = 0;
    let unstagedCount = 0;
    let untrackedCount = 0;
    let conflictedCount = 0;
    for (const f of status?.files ?? []) {
      if (f.conflicted) conflictedCount += 1;
      else if (f.untracked) untrackedCount += 1;
      else {
        if (f.staged) stagedCount += 1;
        if (f.unstaged) unstagedCount += 1;
      }
    }

    return {
      repoPath,
      rows,
      totalLanes,
      hasMore,
      skip,
      limit,
      truncated: logRes.truncated,
      wip: {
        headSha: status?.head ?? null,
        stagedCount,
        unstagedCount,
        untrackedCount,
        conflictedCount,
      },
    };
  }

  async searchCommits(options: {
    repoPath?: string;
    message?: string;
    author?: string;
    sha?: string;
    file?: string;
    change?: string;
    useRegex?: boolean;
    matchCase?: boolean;
    limit?: number;
  }): Promise<GraphResponse> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const limit = Math.min(Math.max(1, options.limit ?? 80), 200);

    const args = [
      "log",
      "--all",
      "--use-mailmap",
      "--decorate=full",
      `--format=${RECORD_SEP}${GRAPH_LOG_FORMAT}`,
      "-n",
      String(limit),
    ];

    if (!options.matchCase) {
      args.push("--regexp-ignore-case");
    }
    if (!options.useRegex) {
      args.push("--fixed-strings");
    }

    if (options.sha && options.sha.trim()) {
      const shaRef = validateGitRef(options.sha, "sha");
      // Direct single commit lookup when SHA is provided
      const singleArgs = [
        "log",
        "-n",
        "1",
        "--decorate=full",
        `--format=${RECORD_SEP}${GRAPH_LOG_FORMAT}`,
        shaRef,
      ];
      const res = await this.git.run(repoPath, singleArgs);
      const commits = res.exitCode === 0 ? parseLogRecords(res.stdout) : [];
      const { rows, totalLanes } = computeGraphLanes(commits);
      return {
        repoPath,
        rows,
        totalLanes,
        hasMore: false,
        skip: 0,
        limit,
        truncated: res.truncated,
        wip: {
          headSha: null,
          stagedCount: 0,
          unstagedCount: 0,
          untrackedCount: 0,
          conflictedCount: 0,
        },
      };
    }

    if (options.message && options.message.trim()) {
      args.push(`--grep=${validateSingleLine(options.message, "message")}`);
    }
    if (options.author && options.author.trim()) {
      args.push(`--author=${validateSingleLine(options.author, "author")}`);
    }
    if (options.change && options.change.trim()) {
      const changeTerm = validateSingleLine(options.change, "change");
      args.push(options.useRegex ? `-G${changeTerm}` : `-S${changeTerm}`);
    }
    if (options.file && options.file.trim()) {
      args.push("--", normalizeRelativeSubpath(options.file, "file"));
    }

    const res = await this.git.runOrThrow(repoPath, args, "git_search_failed");
    const commits = parseLogRecords(res.stdout);
    const { rows, totalLanes } = computeGraphLanes(commits);

    return {
      repoPath,
      rows,
      totalLanes,
      hasMore: false,
      skip: 0,
      limit,
      truncated: res.truncated,
      wip: {
        headSha: null,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
      },
    };
  }

  async getCommitDetails(
    rawRepoPath: string | undefined,
    rawSha: string,
  ): Promise<CommitDetails> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const ref = validateGitRef(rawSha, "sha");

    const fullSha = (
      await this.git.runOrThrow(
        repoPath,
        ["rev-parse", "--verify", `${ref}^{commit}`],
        "commit_not_found",
      )
    ).stdout.trim();

    const [
      catRes,
      metaRes,
      numstatRes,
      nameStatusRes,
      branchesRes,
      tagsRes,
      remotesRes,
      unpushedRes,
    ] = await Promise.all([
      this.git.runOrThrow(repoPath, ["cat-file", "-p", fullSha]),
      this.git.runOrThrow(repoPath, [
        "show",
        "-s",
        "--decorate=full",
        `--format=%G?${FIELD_SEP}%GS${FIELD_SEP}%D`,
        fullSha,
      ]),
      this.git.runOrThrow(repoPath, [
        "diff-tree",
        "--no-commit-id",
        "--numstat",
        "-r",
        "--root",
        "-M",
        fullSha,
      ]),
      this.git.runOrThrow(repoPath, [
        "diff-tree",
        "--no-commit-id",
        "--name-status",
        "-r",
        "--root",
        "-M",
        fullSha,
      ]),
      this.git.run(repoPath, [
        "branch",
        "-a",
        "--contains",
        fullSha,
        "--format=%(refname:short)",
      ]),
      this.git.run(repoPath, ["tag", "--contains", fullSha]),
      this.git.run(repoPath, ["remote", "-v"]),
      this.git.run(repoPath, ["rev-list", "HEAD", "--not", "--remotes"]),
    ]);

    const rawObj = parseRawCommitObject(catRes.stdout);
    const metaParts = metaRes.stdout.trim().split(FIELD_SEP);
    const signatureStatus = metaParts[0] || "N";
    const signatureSigner = metaParts[1]?.trim() || null;
    const refs = parseDecorations(metaParts[2] ?? "");

    const statsByPath = new Map<
      string,
      { additions: number | null; deletions: number | null; binary: boolean }
    >();
    for (const line of numstatRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      const addStr = parts[0] ?? "-";
      const delStr = parts[1] ?? "-";
      const filePath = parts.slice(2).join("\t");
      const binary = addStr === "-" && delStr === "-";
      statsByPath.set(filePath, {
        additions: binary ? null : Number(addStr),
        deletions: binary ? null : Number(delStr),
        binary,
      });
    }

    const files: CommitChangedFile[] = [];
    for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const status = (parts[0] ?? "M").trim();
      if (status.startsWith("R") || status.startsWith("C")) {
        const origPath = parts[1] ?? "";
        const newPath = parts[2] ?? origPath;
        const stat = statsByPath.get(newPath);
        files.push({
          path: newPath,
          origPath,
          status: status[0] ?? "R",
          additions: stat?.additions ?? null,
          deletions: stat?.deletions ?? null,
          binary: stat?.binary ?? false,
        });
      } else {
        const filePath = parts[1] ?? "";
        const stat = statsByPath.get(filePath);
        files.push({
          path: filePath,
          status: status[0] ?? "M",
          additions: stat?.additions ?? null,
          deletions: stat?.deletions ?? null,
          binary: stat?.binary ?? false,
        });
      }
    }

    const msgLines = rawObj.message.replace(/\n$/, "").split("\n");
    const subject = msgLines[0] ?? "";
    const body = msgLines.slice(1).join("\n").replace(/^\n+/, "");

    const remotes =
      remotesRes.exitCode === 0 ? parseRemotesOutput(remotesRes.stdout) : [];
    const primaryRemote = remotes[0];

    const unpushedSet =
      unpushedRes.exitCode === 0
        ? new Set(
            unpushedRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean),
          )
        : null;

    return {
      sha: fullSha,
      shortSha: fullSha.slice(0, 7),
      treeSha: rawObj.tree,
      parents: rawObj.parents,
      subject,
      body,
      fullMessage: rawObj.message.replace(/\n$/, ""),
      authorName: rawObj.author.name,
      authorEmail: rawObj.author.email,
      authorTimestamp: rawObj.author.timestamp,
      authorTimezone: rawObj.author.timezone,
      committerName: rawObj.committer.name,
      committerEmail: rawObj.committer.email,
      committerTimestamp: rawObj.committer.timestamp,
      committerTimezone: rawObj.committer.timezone,
      signatureStatus,
      signatureSigner,
      refs,
      containingBranches:
        branchesRes.exitCode === 0
          ? branchesRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      containingTags:
        tagsRes.exitCode === 0
          ? tagsRes.stdout
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      isPushed: unpushedSet ? !unpushedSet.has(fullSha) : null,
      files,
      remoteUrl: buildRemoteCommitUrl(primaryRemote, fullSha),
    };
  }

  async getDiff(options: {
    repoPath?: string;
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
    const repoPath = normalizeRepoPath(options.repoPath);
    const args: string[] = [];

    if (options.sha && options.sha.trim()) {
      const sha = validateGitRef(options.sha, "sha");
      args.push("show", "--no-ext-diff", "--format=", "-U3", "-M");
      if (options.ignoreWhitespace) args.push("-w");
      args.push(sha);
    } else {
      args.push("diff", "--no-ext-diff", "-U3", "-M");
      if (options.ignoreWhitespace) args.push("-w");
      if (options.baseRef && options.targetRef) {
        const a = validateGitRef(options.baseRef, "baseRef");
        const b = validateGitRef(options.targetRef, "targetRef");
        args.push(options.threeDot ? `${a}...${b}` : `${a}..${b}`);
      } else if (options.baseRef) {
        args.push(validateGitRef(options.baseRef, "baseRef"));
      } else if (options.staged) {
        args.push("--cached");
      }
    }

    if (options.path && options.path.trim()) {
      args.push("--", normalizeRelativeSubpath(options.path, "path"));
    }

    const res = await this.git.runOrThrow(repoPath, args, "git_diff_failed");
    return {
      repoPath,
      files: parseUnifiedDiff(res.stdout),
      rawDiff: res.stdout,
      truncated: res.truncated,
    };
  }

  async compareRefs(options: {
    repoPath?: string;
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
    const repoPath = normalizeRepoPath(options.repoPath);
    const baseRef = validateGitRef(options.baseRef, "baseRef");
    const targetRef = validateGitRef(options.targetRef, "targetRef");

    const [mbRes, logRes, diffRes] = await Promise.all([
      this.git.run(repoPath, ["merge-base", baseRef, targetRef]),
      this.git.run(repoPath, [
        "log",
        "--decorate=full",
        `--format=${RECORD_SEP}${GRAPH_LOG_FORMAT}`,
        "-n",
        "100",
        `${baseRef}..${targetRef}`,
      ]),
      this.getDiff({
        repoPath,
        baseRef,
        targetRef,
        threeDot: options.threeDot ?? true,
      }),
    ]);

    const commits = logRes.exitCode === 0 ? parseLogRecords(logRes.stdout) : [];
    const { rows } = computeGraphLanes(commits);

    return {
      repoPath,
      baseRef,
      targetRef,
      mergeBase: mbRes.exitCode === 0 ? mbRes.stdout.trim() || null : null,
      commits: rows,
      files: diffRes.files,
      truncated: diffRes.truncated || logRes.truncated,
    };
  }

  async getBlame(options: {
    repoPath?: string;
    path: string;
    ref?: string;
    startLine?: number;
    endLine?: number;
    ignoreWhitespace?: boolean;
  }): Promise<BlameResponse> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const filePath = normalizeRelativeSubpath(options.path, "path");
    const args = ["blame", "--porcelain", "-M"];
    if (options.ignoreWhitespace) args.push("-w");
    if (
      typeof options.startLine === "number" &&
      typeof options.endLine === "number" &&
      options.startLine >= 1 &&
      options.endLine >= options.startLine
    ) {
      args.push(
        "-L",
        `${Math.floor(options.startLine)},${Math.floor(options.endLine)}`,
      );
    }
    const ref =
      options.ref && options.ref.trim()
        ? validateGitRef(options.ref, "ref")
        : null;
    if (ref) {
      args.push(ref);
    }
    args.push("--", filePath);

    const res = await this.git.runOrThrow(repoPath, args, "git_blame_failed");
    return parseBlamePorcelain(
      res.stdout,
      repoPath,
      filePath,
      ref,
      res.truncated,
    );
  }

  async getFileHistory(options: {
    repoPath?: string;
    path: string;
    ref?: string;
    followRenames?: boolean;
    noMerges?: boolean;
    limit?: number;
  }): Promise<GraphResponse> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const filePath = normalizeRelativeSubpath(options.path, "path");
    const limit = Math.min(Math.max(1, options.limit ?? 80), 200);

    const args = [
      "log",
      "--decorate=full",
      `--format=${RECORD_SEP}${GRAPH_LOG_FORMAT}`,
      "-n",
      String(limit),
    ];
    if (options.followRenames !== false) args.push("--follow");
    if (options.noMerges) args.push("--no-merges");
    if (options.ref && options.ref.trim()) {
      args.push(validateGitRef(options.ref, "ref"));
    }
    args.push("--", filePath);

    const res = await this.git.runOrThrow(
      repoPath,
      args,
      "git_file_history_failed",
    );
    const commits = parseLogRecords(res.stdout);
    const { rows, totalLanes } = computeGraphLanes(commits);

    return {
      repoPath,
      rows,
      totalLanes,
      hasMore: false,
      skip: 0,
      limit,
      truncated: res.truncated,
      wip: {
        headSha: null,
        stagedCount: 0,
        unstagedCount: 0,
        untrackedCount: 0,
        conflictedCount: 0,
      },
    };
  }

  async getLineHistory(options: {
    repoPath?: string;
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
    const repoPath = normalizeRepoPath(options.repoPath);
    const filePath = normalizeRelativeSubpath(options.path, "path");
    const startLine = Math.max(1, Math.floor(options.startLine));
    const endLine = Math.max(startLine, Math.floor(options.endLine));
    const limit = Math.min(Math.max(1, options.limit ?? 25), 80);

    const res = await this.git.runOrThrow(
      repoPath,
      [
        "log",
        `-n`,
        String(limit),
        `--format=${RECORD_SEP}%H${FIELD_SEP}%an${FIELD_SEP}%at${FIELD_SEP}%s${FIELD_SEP}`,
        `-L`,
        `${startLine},${endLine}:${filePath}`,
      ],
      "git_line_history_failed",
    );

    const entries: Array<{
      sha: string;
      shortSha: string;
      authorName: string;
      authorTimestamp: number;
      subject: string;
      patch: string;
    }> = [];

    for (const chunk of res.stdout.split(RECORD_SEP)) {
      const cleaned = chunk.replace(/^\r?\n/, "");
      if (!cleaned.trim()) continue;
      const parts = cleaned.split(FIELD_SEP);
      if (parts.length < 5) continue;
      const sha = (parts[0] ?? "").trim();
      if (!sha) continue;
      entries.push({
        sha,
        shortSha: sha.slice(0, 7),
        authorName: parts[1] ?? "",
        authorTimestamp: Number(parts[2] ?? 0) || 0,
        subject: (parts[3] ?? "").trim(),
        patch: parts.slice(4).join(FIELD_SEP).trim(),
      });
    }

    return {
      repoPath,
      path: filePath,
      startLine,
      endLine,
      entries,
      truncated: res.truncated,
    };
  }

  async listTrackedFiles(
    rawRepoPath?: string,
    ref = "HEAD",
  ): Promise<string[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const safeRef = validateGitRef(ref, "ref");
    const res = await this.git.run(repoPath, [
      "ls-tree",
      "-r",
      "--name-only",
      safeRef,
    ]);
    if (res.exitCode !== 0) {
      const fallback = await this.git.run(repoPath, ["ls-files"]);
      if (fallback.exitCode !== 0) return [];
      return fallback.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 2000);
    }
    return res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 2000);
  }

  async showFileAtRef(options: {
    repoPath?: string;
    ref: string;
    path?: string;
  }): Promise<{
    repoPath: string;
    ref: string;
    path: string | null;
    kind: "file" | "tree";
    content?: string;
    entries?: string[];
    truncated: boolean;
  }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const ref = validateGitRef(options.ref, "ref");
    if (!options.path || !options.path.trim()) {
      const entries = await this.listTrackedFiles(repoPath, ref);
      return {
        repoPath,
        ref,
        path: null,
        kind: "tree",
        entries,
        truncated: false,
      };
    }
    const filePath = normalizeRelativeSubpath(options.path, "path");
    const res = await this.git.runOrThrow(
      repoPath,
      ["show", `${ref}:${filePath}`],
      "git_show_file_failed",
    );
    return {
      repoPath,
      ref,
      path: filePath,
      kind: "file",
      content: res.stdout,
      truncated: res.truncated,
    };
  }

  async listBranches(rawRepoPath?: string): Promise<BranchEntry[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const fmt = [
      "%(HEAD)",
      "%(refname)",
      "%(refname:short)",
      "%(objectname)",
      "%(upstream:short)",
      "%(upstream:track)",
      "%(committerdate:unix)",
      "%(authorname)",
      "%(subject)",
    ].join(FIELD_SEP);
    const res = await this.git.runOrThrow(
      repoPath,
      [
        "for-each-ref",
        "--sort=-committerdate",
        `--format=${fmt}`,
        "refs/heads",
        "refs/remotes",
      ],
      "git_branches_failed",
    );
    return parseBranchesOutput(res.stdout);
  }

  async listTags(rawRepoPath?: string): Promise<TagEntry[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const fmt = [
      "%(refname:short)",
      "%(objecttype)",
      "%(objectname)",
      "%(*objectname)",
      "%(creatordate:unix)",
      "%(taggername)",
      "%(subject)",
    ].join(FIELD_SEP);
    const res = await this.git.runOrThrow(
      repoPath,
      ["for-each-ref", "--sort=-creatordate", `--format=${fmt}`, "refs/tags"],
      "git_tags_failed",
    );
    return parseTagsOutput(res.stdout);
  }

  async listRemotes(rawRepoPath?: string): Promise<RemoteEntry[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const res = await this.git.runOrThrow(
      repoPath,
      ["remote", "-v"],
      "git_remotes_failed",
    );
    return parseRemotesOutput(res.stdout);
  }

  async listStashes(rawRepoPath?: string): Promise<StashEntry[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const res = await this.git.run(repoPath, [
      "stash",
      "list",
      `--format=%gd${FIELD_SEP}%H${FIELD_SEP}%ct${FIELD_SEP}%gs`,
    ]);
    if (res.exitCode !== 0) return [];
    return parseStashesOutput(res.stdout);
  }

  async listWorktrees(rawRepoPath?: string): Promise<WorktreeEntry[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const res = await this.git.run(repoPath, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    if (res.exitCode !== 0) return [];
    return parseWorktreesPorcelain(res.stdout);
  }

  async listContributors(
    rawRepoPath?: string,
    allBranches = false,
  ): Promise<ContributorEntry[]> {
    const repoPath = normalizeRepoPath(rawRepoPath);
    const args = ["shortlog", "-sne", "--use-mailmap"];
    args.push(allBranches ? "--all" : "HEAD");
    const res = await this.git.run(repoPath, args);
    if (res.exitCode !== 0) return [];
    return parseContributorsOutput(res.stdout);
  }

  async predictConflicts(options: {
    repoPath?: string;
    sourceRef: string;
    targetRef: string;
  }): Promise<{
    repoPath: string;
    sourceRef: string;
    targetRef: string;
    hasConflicts: boolean;
    treeSha: string | null;
    conflicts: string[];
  }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const sourceRef = validateGitRef(options.sourceRef, "sourceRef");
    const targetRef = validateGitRef(options.targetRef, "targetRef");

    const res = await this.git.run(repoPath, [
      "merge-tree",
      "--write-tree",
      "--messages",
      targetRef,
      sourceRef,
    ]);
    const lines = res.stdout.split(/\r?\n/).filter(Boolean);
    if (res.exitCode === 0) {
      return {
        repoPath,
        sourceRef,
        targetRef,
        hasConflicts: false,
        treeSha: lines[0]?.trim() ?? null,
        conflicts: [],
      };
    }
    const conflicts = lines.filter(
      (l) => l.startsWith("CONFLICT") || l.includes("Merge conflict"),
    );
    return {
      repoPath,
      sourceRef,
      targetRef,
      hasConflicts: true,
      treeSha: lines[0]?.trim() ?? null,
      conflicts:
        conflicts.length > 0
          ? conflicts
          : [res.stderr.trim() || "Merge conflict detected"],
    };
  }

  // --- Mutating operations ---

  async stageAction(options: {
    repoPath?: string;
    action: "stage" | "unstage" | "stage_all" | "unstage_all" | "discard";
    paths?: string[];
  }): Promise<RepoStatusSummary> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const paths = (options.paths ?? []).map((p) =>
      normalizeRelativeSubpath(p, "path"),
    );

    switch (options.action) {
      case "stage":
        if (paths.length === 0) {
          throw new SourceTraceError(
            400,
            "validation_error",
            "paths required.",
          );
        }
        await this.git.runOrThrow(repoPath, ["add", "--", ...paths]);
        break;
      case "unstage":
        if (paths.length === 0) {
          throw new SourceTraceError(
            400,
            "validation_error",
            "paths required.",
          );
        }
        await this.git.runOrThrow(repoPath, ["reset", "HEAD", "--", ...paths]);
        break;
      case "stage_all":
        await this.git.runOrThrow(repoPath, ["add", "-A"]);
        break;
      case "unstage_all":
        await this.git.runOrThrow(repoPath, ["reset", "HEAD"]);
        break;
      case "discard":
        if (paths.length === 0) {
          throw new SourceTraceError(
            400,
            "validation_error",
            "paths required.",
          );
        }
        await this.git.runOrThrow(repoPath, [
          "restore",
          "--worktree",
          "--",
          ...paths,
        ]);
        break;
    }
    return this.getStatus(repoPath);
  }

  async createCommit(options: {
    repoPath?: string;
    message: string;
    amend?: boolean;
    coAuthors?: string[];
  }): Promise<{ ok: true; sha: string; status: RepoStatusSummary }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    let fullMessage = validateCommitMessage(options.message);
    if (Array.isArray(options.coAuthors) && options.coAuthors.length > 0) {
      const trailers = options.coAuthors
        .map((c) => validateSingleLine(c, "coAuthor"))
        .map((c) => (/^co-authored-by:/i.test(c) ? c : `Co-authored-by: ${c}`));
      fullMessage = `${fullMessage}\n\n${trailers.join("\n")}`;
    }

    const args = ["commit"];
    if (options.amend) args.push("--amend");
    args.push("-m", fullMessage);
    await this.git.runOrThrow(repoPath, args, "git_commit_failed");

    const sha = (
      await this.git.runOrThrow(repoPath, ["rev-parse", "HEAD"])
    ).stdout.trim();
    const status = await this.getStatus(repoPath);
    return { ok: true, sha, status };
  }

  async manageBranch(options: {
    repoPath?: string;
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
    const repoPath = normalizeRepoPath(options.repoPath);
    const name = validateGitRef(options.name, "name");

    switch (options.action) {
      case "create": {
        const args = ["checkout", "-b", name];
        if (options.baseRef && options.baseRef.trim()) {
          args.push(validateGitRef(options.baseRef, "baseRef"));
        }
        await this.git.runOrThrow(repoPath, args, "branch_create_failed");
        break;
      }
      case "switch":
        await this.git.runOrThrow(
          repoPath,
          ["checkout", name],
          "branch_switch_failed",
        );
        break;
      case "rename": {
        const newName = validateGitRef(options.newName, "newName");
        await this.git.runOrThrow(
          repoPath,
          ["branch", "-m", name, newName],
          "branch_rename_failed",
        );
        break;
      }
      case "delete":
        await this.git.runOrThrow(
          repoPath,
          ["branch", options.force ? "-D" : "-d", name],
          "branch_delete_failed",
        );
        break;
    }

    const [branches, status] = await Promise.all([
      this.listBranches(repoPath),
      this.getStatus(repoPath),
    ]);
    return { ok: true, branches, status };
  }

  async manageStash(options: {
    repoPath?: string;
    action: "push" | "apply" | "pop" | "drop" | "rename";
    ref?: string;
    message?: string;
    includeUntracked?: boolean;
  }): Promise<{ ok: true; stashes: StashEntry[]; status: RepoStatusSummary }> {
    const repoPath = normalizeRepoPath(options.repoPath);

    switch (options.action) {
      case "push": {
        const args = ["stash", "push"];
        if (options.includeUntracked) args.push("-u");
        if (options.message && options.message.trim()) {
          args.push("-m", validateSingleLine(options.message, "message"));
        }
        await this.git.runOrThrow(repoPath, args, "stash_push_failed");
        break;
      }
      case "apply": {
        const args = ["stash", "apply"];
        if (options.ref) args.push(validateGitRef(options.ref, "ref"));
        await this.git.runOrThrow(repoPath, args, "stash_apply_failed");
        break;
      }
      case "pop": {
        const args = ["stash", "pop"];
        if (options.ref) args.push(validateGitRef(options.ref, "ref"));
        await this.git.runOrThrow(repoPath, args, "stash_pop_failed");
        break;
      }
      case "drop": {
        const args = ["stash", "drop"];
        if (options.ref) args.push(validateGitRef(options.ref, "ref"));
        await this.git.runOrThrow(repoPath, args, "stash_drop_failed");
        break;
      }
      case "rename": {
        const ref = validateGitRef(options.ref ?? "stash@{0}", "ref");
        const msg = validateSingleLine(options.message, "message");
        const sha = (
          await this.git.runOrThrow(repoPath, ["rev-parse", ref])
        ).stdout.trim();
        await this.git.runOrThrow(repoPath, ["stash", "drop", ref]);
        await this.git.runOrThrow(repoPath, ["stash", "store", "-m", msg, sha]);
        break;
      }
    }

    const [stashes, status] = await Promise.all([
      this.listStashes(repoPath),
      this.getStatus(repoPath),
    ]);
    return { ok: true, stashes, status };
  }

  async manageTag(options: {
    repoPath?: string;
    action: "create" | "delete" | "push";
    name: string;
    targetRef?: string;
    message?: string;
    remote?: string;
  }): Promise<{ ok: true; tags: TagEntry[] }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const name = validateGitRef(options.name, "name");

    switch (options.action) {
      case "create": {
        const args = ["tag"];
        if (options.message && options.message.trim()) {
          args.push("-a", name, "-m", validateCommitMessage(options.message));
        } else {
          args.push(name);
        }
        if (options.targetRef && options.targetRef.trim()) {
          args.push(validateGitRef(options.targetRef, "targetRef"));
        }
        await this.git.runOrThrow(repoPath, args, "tag_create_failed");
        break;
      }
      case "delete":
        await this.git.runOrThrow(
          repoPath,
          ["tag", "-d", name],
          "tag_delete_failed",
        );
        break;
      case "push": {
        const remote = validateGitRef(options.remote ?? "origin", "remote");
        await this.git.runOrThrow(
          repoPath,
          ["push", remote, `refs/tags/${name}`],
          "tag_push_failed",
        );
        break;
      }
    }

    return { ok: true, tags: await this.listTags(repoPath) };
  }

  async syncRemote(options: {
    repoPath?: string;
    action: "fetch" | "pull" | "push";
    remote?: string;
    branch?: string;
    forceWithLease?: boolean;
    prune?: boolean;
  }): Promise<{ ok: true; output: string; status: RepoStatusSummary }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const args: string[] = [options.action];

    if (options.action === "fetch") {
      if (options.prune) args.push("--prune");
      if (options.remote) args.push(validateGitRef(options.remote, "remote"));
      else args.push("--all");
    } else if (options.action === "pull") {
      if (options.remote) args.push(validateGitRef(options.remote, "remote"));
      if (options.branch) args.push(validateGitRef(options.branch, "branch"));
    } else if (options.action === "push") {
      if (options.forceWithLease) args.push("--force-with-lease");
      if (options.remote) args.push(validateGitRef(options.remote, "remote"));
      if (options.branch) args.push(validateGitRef(options.branch, "branch"));
    }

    const res = await this.git.runOrThrow(repoPath, args, "git_sync_failed");
    const status = await this.getStatus(repoPath);
    return {
      ok: true,
      output: (res.stdout || res.stderr).trim(),
      status,
    };
  }

  async historyOperation(options: {
    repoPath?: string;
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
    const repoPath = normalizeRepoPath(options.repoPath);

    if (
      options.action === "continue" ||
      options.action === "skip" ||
      options.action === "abort"
    ) {
      const paused = await this.detectPausedOperation(repoPath);
      if (!paused) {
        throw new SourceTraceError(
          409,
          "no_paused_operation",
          "No paused merge, rebase, cherry-pick, or revert operation in progress.",
        );
      }
      const flag = `--${options.action}`;
      const res = await this.git.runOrThrow(
        repoPath,
        [paused, flag],
        "paused_op_failed",
      );
      return {
        ok: true,
        output: (res.stdout || res.stderr).trim(),
        status: await this.getStatus(repoPath),
      };
    }

    const ref = validateGitRef(options.ref, "ref");
    let args: string[];
    switch (options.action) {
      case "merge":
        args = ["merge", ref];
        break;
      case "cherry_pick":
        args = ["cherry-pick", ref];
        break;
      case "revert":
        args = ["revert", "--no-edit", ref];
        break;
      case "reset_soft":
        args = ["reset", "--soft", ref];
        break;
      case "reset_mixed":
        args = ["reset", "--mixed", ref];
        break;
      case "reset_hard":
        args = ["reset", "--hard", ref];
        break;
    }

    const res = await this.git.runOrThrow(
      repoPath,
      args,
      "git_history_op_failed",
    );
    return {
      ok: true,
      output: (res.stdout || res.stderr).trim(),
      status: await this.getStatus(repoPath),
    };
  }

  async generateAiCommitMessage(
    rawRepoPath?: string,
    modelOverride?: {
      providerId?: string;
      model?: string;
      tier?: number | null;
    },
  ): Promise<{ message: string }> {
    if (!this.ai) {
      throw new SourceTraceError(
        503,
        "ai_unavailable",
        "AI Model Role capability is unavailable.",
      );
    }
    const repoPath = normalizeRepoPath(rawRepoPath);
    let diff = await this.getDiff({ repoPath, staged: true });
    if (!diff.rawDiff.trim()) {
      diff = await this.getDiff({ repoPath, staged: false });
    }
    if (!diff.rawDiff.trim()) {
      throw new SourceTraceError(
        400,
        "no_changes",
        "No staged or unstaged changes to summarize.",
      );
    }

    const snippet = diff.rawDiff.slice(0, 16_000);
    const result = await this.ai.complete({
      role: "workspace_small",
      ...(modelOverride?.providerId && modelOverride?.model
        ? {
            providerId: modelOverride.providerId,
            model: modelOverride.model,
            ...(modelOverride.tier !== undefined
              ? { tier: modelOverride.tier }
              : {}),
          }
        : {}),
      system:
        "You write concise, accurate Conventional Commit messages from git diffs. Output only the commit message (subject line <= 72 chars, optional blank line and short bullet body). No markdown code fences.",
      prompt: `Generate a commit message for this diff:\n\n${snippet}`,
      maxTokens: 250,
    });
    return { message: result.text.trim() };
  }

  async explainCommitWithAi(
    rawRepoPath: string | undefined,
    rawSha: string,
    modelOverride?: {
      providerId?: string;
      model?: string;
      tier?: number | null;
    },
  ): Promise<{ explanation: string }> {
    if (!this.ai) {
      throw new SourceTraceError(
        503,
        "ai_unavailable",
        "AI Model Role capability is unavailable.",
      );
    }
    const repoPath = normalizeRepoPath(rawRepoPath);
    const sha = validateCommitSha(rawSha, "sha");
    const [details, diff] = await Promise.all([
      this.getCommitDetails(repoPath, sha),
      this.getDiff({ repoPath, sha }),
    ]);

    const prompt = [
      `Commit: ${details.shortSha} — ${details.subject}`,
      `Author: ${details.authorName}`,
      `Files (${details.files.length}): ${details.files.map((f) => `${f.status} ${f.path}`).join(", ")}`,
      "",
      "Diff:",
      diff.rawDiff.slice(0, 18_000),
    ].join("\n");

    const result = await this.ai.complete({
      role: "chat",
      ...(modelOverride?.providerId && modelOverride?.model
        ? {
            providerId: modelOverride.providerId,
            model: modelOverride.model,
            ...(modelOverride.tier !== undefined
              ? { tier: modelOverride.tier }
              : {}),
          }
        : {}),
      system:
        "Explain this Git commit clearly and concisely in 3 short sections: Summary, Key Changes, and Potential Risks/Impact.",
      prompt,
      maxTokens: 500,
    });
    return { explanation: result.text.trim() };
  }

  async getConflictFile(options: { repoPath?: string; path: string }): Promise<{
    repoPath: string;
    path: string;
    base: string | null;
    ours: string | null;
    theirs: string | null;
    working: string;
  }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const filePath = normalizeRelativeSubpath(options.path, "path");
    const spaceRelPath = joinSpaceRelativePath(repoPath, filePath);

    const [baseRes, oursRes, theirsRes, working] = await Promise.all([
      this.git.run(repoPath, ["show", `:1:${filePath}`]),
      this.git.run(repoPath, ["show", `:2:${filePath}`]),
      this.git.run(repoPath, ["show", `:3:${filePath}`]),
      this.fs.readFile(spaceRelPath).catch(() => ""),
    ]);

    return {
      repoPath,
      path: filePath,
      base: baseRes.exitCode === 0 ? baseRes.stdout : null,
      ours: oursRes.exitCode === 0 ? oursRes.stdout : null,
      theirs: theirsRes.exitCode === 0 ? theirsRes.stdout : null,
      working,
    };
  }

  async resolveConflictFile(options: {
    repoPath?: string;
    path: string;
    strategy: "ours" | "theirs" | "manual";
    content?: string;
    stage?: boolean;
  }): Promise<{ ok: true; status: RepoStatusSummary }> {
    const repoPath = normalizeRepoPath(options.repoPath);
    const filePath = normalizeRelativeSubpath(options.path, "path");
    const spaceRelPath = joinSpaceRelativePath(repoPath, filePath);

    if (options.strategy === "ours") {
      await this.git.runOrThrow(
        repoPath,
        ["checkout", "--ours", "--", filePath],
        "conflict_resolve_failed",
      );
    } else if (options.strategy === "theirs") {
      await this.git.runOrThrow(
        repoPath,
        ["checkout", "--theirs", "--", filePath],
        "conflict_resolve_failed",
      );
    } else if (options.strategy === "manual") {
      if (typeof options.content !== "string") {
        throw new SourceTraceError(
          400,
          "validation_error",
          "content must be provided for manual conflict resolution.",
        );
      }
      await this.fs.writeFile(spaceRelPath, options.content);
    } else {
      throw new SourceTraceError(
        400,
        "validation_error",
        `Unknown conflict resolution strategy "${String(options.strategy)}".`,
      );
    }

    if (options.stage !== false) {
      await this.git.runOrThrow(
        repoPath,
        ["add", "--", filePath],
        "conflict_stage_failed",
      );
    }

    return { ok: true, status: await this.getStatus(repoPath) };
  }
}
