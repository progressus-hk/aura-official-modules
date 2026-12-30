import {
  asRecord,
  classifyError,
  GitRunner,
  type HttpHandler,
  type ModuleHostContext,
  normalizeRepoPath,
  resolveAi,
  resolveExecFn,
  resolveFs,
  resolveState,
  SourceTraceError,
} from "./git-runner";
import { SourceTraceGitService } from "./git-service";
import { HistoryRewriter } from "./history-rewriter";
import {
  discoverWorkspaceRepos,
  initGitRepository,
  listWorkspaceDirectories,
  resolveGitRootForDirectory,
} from "./workspace-repos";

export {
  GitRunner,
  normalizeRelativeSubpath,
  normalizeRepoPath,
  SourceTraceError,
} from "./git-runner";
export { SourceTraceGitService } from "./git-service";
export { HistoryRewriter } from "./history-rewriter";
export {
  computeGraphLanes,
  formatGitIdentityLine,
  parseBlamePorcelain,
  parseBranchesOutput,
  parseDateInputToGitTimestamp,
  parseGitIdentityLine,
  parseLogRecords,
  parseRawCommitObject,
  parseRemotesOutput,
  parseStashesOutput,
  parseStatusPorcelainV2,
  parseTagsOutput,
  parseUnifiedDiff,
  parseWorktreesPorcelain,
  resolveRemoteWebInfo,
  serializeRawCommitObject,
} from "./parsers";
export {
  discoverWorkspaceRepos,
  initGitRepository,
  listWorkspaceDirectories,
  resolveGitRootForDirectory,
} from "./workspace-repos";

function normalizeRoutePath(pathname: string): string {
  if (pathname === "/api") return "/";
  if (pathname.startsWith("/api/")) return pathname.slice(4);
  return pathname;
}

async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown>> {
  const text = await request.text().catch(() => "");
  if (!text.trim()) return {};
  try {
    return asRecord(JSON.parse(text));
  } catch {
    throw new SourceTraceError(
      400,
      "invalid_json",
      "Request body must be valid JSON.",
    );
  }
}

function queryBool(url: URL, key: string): boolean | undefined {
  const val = url.searchParams.get(key);
  if (val === null) return undefined;
  return val === "true" || val === "1";
}

function queryInt(url: URL, key: string): number | undefined {
  const val = url.searchParams.get(key);
  if (val === null || val === "") return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? Math.floor(num) : undefined;
}

export function activate(ctx: ModuleHostContext) {
  const exec = resolveExecFn(ctx);
  const fs = resolveFs(ctx);
  const state = resolveState(ctx);
  const ai = resolveAi(ctx);

  const git = new GitRunner(exec);
  const service = new SourceTraceGitService(git, fs, ai);
  const rewriter = new HistoryRewriter(git, fs, state);

  // --- Contributed Agent Tool Handlers ---

  const tools: Record<string, (input: unknown) => Promise<unknown>> = {
    git_discover_repos: async (raw) => {
      const input = asRecord(raw);
      if (typeof input.path === "string" && input.path.trim()) {
        return resolveGitRootForDirectory(fs, git, input.path);
      }
      const maxDepth =
        typeof input.maxDepth === "number" ? input.maxDepth : undefined;
      const repos = await discoverWorkspaceRepos(fs, git, { maxDepth });
      return { repos };
    },

    git_repo_status: async (raw) => {
      const input = asRecord(raw);
      return service.getStatus(
        typeof input.repoPath === "string" ? input.repoPath : undefined,
      );
    },

    git_log: async (raw) => {
      const input = asRecord(raw);
      return service.getGraph({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        ref: typeof input.ref === "string" ? input.ref : undefined,
        path: typeof input.path === "string" ? input.path : undefined,
        author: typeof input.author === "string" ? input.author : undefined,
        limit: typeof input.limit === "number" ? input.limit : 50,
        skip: typeof input.skip === "number" ? input.skip : 0,
      });
    },

    git_search_commits: async (raw) => {
      const input = asRecord(raw);
      return service.searchCommits({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        message: typeof input.message === "string" ? input.message : undefined,
        author: typeof input.author === "string" ? input.author : undefined,
        sha: typeof input.sha === "string" ? input.sha : undefined,
        file: typeof input.file === "string" ? input.file : undefined,
        change: typeof input.change === "string" ? input.change : undefined,
        useRegex: input.useRegex === true,
        matchCase: input.matchCase === true,
        limit: typeof input.limit === "number" ? input.limit : undefined,
      });
    },

    git_commit_details: async (raw) => {
      const input = asRecord(raw);
      return service.getCommitDetails(
        typeof input.repoPath === "string" ? input.repoPath : undefined,
        String(input.sha ?? ""),
      );
    },

    git_diff: async (raw) => {
      const input = asRecord(raw);
      return service.getDiff({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        sha: typeof input.sha === "string" ? input.sha : undefined,
        baseRef: typeof input.baseRef === "string" ? input.baseRef : undefined,
        targetRef:
          typeof input.targetRef === "string" ? input.targetRef : undefined,
        staged: input.staged === true,
        path: typeof input.path === "string" ? input.path : undefined,
        threeDot: input.threeDot === true,
      });
    },

    git_blame: async (raw) => {
      const input = asRecord(raw);
      return service.getBlame({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        path: String(input.path ?? ""),
        ref: typeof input.ref === "string" ? input.ref : undefined,
        startLine:
          typeof input.startLine === "number" ? input.startLine : undefined,
        endLine: typeof input.endLine === "number" ? input.endLine : undefined,
        ignoreWhitespace: input.ignoreWhitespace === true,
      });
    },

    git_file_history: async (raw) => {
      const input = asRecord(raw);
      return service.getFileHistory({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        path: String(input.path ?? ""),
        ref: typeof input.ref === "string" ? input.ref : undefined,
        followRenames: input.followRenames !== false,
        noMerges: input.noMerges === true,
        limit: typeof input.limit === "number" ? input.limit : undefined,
      });
    },

    git_line_history: async (raw) => {
      const input = asRecord(raw);
      return service.getLineHistory({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        path: String(input.path ?? ""),
        startLine: Number(input.startLine ?? 1),
        endLine: Number(input.endLine ?? 1),
        limit: typeof input.limit === "number" ? input.limit : undefined,
      });
    },

    git_show_file_at_ref: async (raw) => {
      const input = asRecord(raw);
      return service.showFileAtRef({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        ref: String(input.ref ?? "HEAD"),
        path: typeof input.path === "string" ? input.path : undefined,
      });
    },

    git_list_refs: async (raw) => {
      const input = asRecord(raw);
      const repoPath =
        typeof input.repoPath === "string" ? input.repoPath : undefined;
      const kind = typeof input.kind === "string" ? input.kind : "all";
      if (kind === "branches") {
        return { branches: await service.listBranches(repoPath) };
      }
      if (kind === "tags") return { tags: await service.listTags(repoPath) };
      if (kind === "remotes") {
        return { remotes: await service.listRemotes(repoPath) };
      }
      if (kind === "stashes") {
        return { stashes: await service.listStashes(repoPath) };
      }
      if (kind === "worktrees") {
        return { worktrees: await service.listWorktrees(repoPath) };
      }
      const [branches, tags, remotes, stashes, worktrees] = await Promise.all([
        service.listBranches(repoPath),
        service.listTags(repoPath),
        service.listRemotes(repoPath),
        service.listStashes(repoPath),
        service.listWorktrees(repoPath),
      ]);
      return { branches, tags, remotes, stashes, worktrees };
    },

    git_predict_conflicts: async (raw) => {
      const input = asRecord(raw);
      return service.predictConflicts({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        sourceRef: String(input.sourceRef ?? ""),
        targetRef: String(input.targetRef ?? ""),
      });
    },

    git_contributors: async (raw) => {
      const input = asRecord(raw);
      const contributors = await service.listContributors(
        typeof input.repoPath === "string" ? input.repoPath : undefined,
        input.allBranches === true,
      );
      return { contributors };
    },

    git_stage_unstage: async (raw) => {
      const input = asRecord(raw);
      return service.stageAction({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        action: String(input.action ?? "stage") as
          | "stage"
          | "unstage"
          | "stage_all"
          | "unstage_all"
          | "discard",
        paths: Array.isArray(input.paths) ? input.paths.map(String) : undefined,
      });
    },

    git_commit: async (raw) => {
      const input = asRecord(raw);
      return service.createCommit({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        message: String(input.message ?? ""),
        amend: input.amend === true,
        coAuthors: Array.isArray(input.coAuthors)
          ? input.coAuthors.map(String)
          : undefined,
      });
    },

    git_edit_commit_message: async (raw) => {
      const input = asRecord(raw);
      return rewriter.editCommitMessage({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        sha: String(input.sha ?? ""),
        message: String(input.message ?? ""),
      });
    },

    git_edit_commit_identity: async (raw) => {
      const input = asRecord(raw);
      return rewriter.editCommitIdentity({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        shas: Array.isArray(input.shas) ? input.shas.map(String) : [],
        authorName:
          typeof input.authorName === "string" ? input.authorName : undefined,
        authorEmail:
          typeof input.authorEmail === "string" ? input.authorEmail : undefined,
        authorDate:
          typeof input.authorDate === "string" ? input.authorDate : undefined,
        committerName:
          typeof input.committerName === "string"
            ? input.committerName
            : undefined,
        committerEmail:
          typeof input.committerEmail === "string"
            ? input.committerEmail
            : undefined,
        committerDate:
          typeof input.committerDate === "string"
            ? input.committerDate
            : undefined,
        syncCommitterToAuthor: input.syncCommitterToAuthor === true,
      });
    },

    git_squash_commits: async (raw) => {
      const input = asRecord(raw);
      return rewriter.squashCommits({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        shas: Array.isArray(input.shas) ? input.shas.map(String) : [],
        message: String(input.message ?? ""),
        authorName:
          typeof input.authorName === "string" ? input.authorName : undefined,
        authorEmail:
          typeof input.authorEmail === "string" ? input.authorEmail : undefined,
        authorDate:
          typeof input.authorDate === "string" ? input.authorDate : undefined,
        committerName:
          typeof input.committerName === "string"
            ? input.committerName
            : undefined,
        committerEmail:
          typeof input.committerEmail === "string"
            ? input.committerEmail
            : undefined,
        committerDate:
          typeof input.committerDate === "string"
            ? input.committerDate
            : undefined,
      });
    },

    git_undo_rewrite: async (raw) => {
      const input = asRecord(raw);
      return rewriter.undoRewrite({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        restoreSha: String(input.restoreSha ?? ""),
        expectedHeadSha:
          typeof input.expectedHeadSha === "string"
            ? input.expectedHeadSha
            : undefined,
      });
    },

    git_branch_manage: async (raw) => {
      const input = asRecord(raw);
      return service.manageBranch({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        action: String(input.action ?? "switch") as
          | "create"
          | "switch"
          | "rename"
          | "delete",
        name: String(input.name ?? ""),
        newName: typeof input.newName === "string" ? input.newName : undefined,
        baseRef: typeof input.baseRef === "string" ? input.baseRef : undefined,
        force: input.force === true,
      });
    },

    git_stash_manage: async (raw) => {
      const input = asRecord(raw);
      return service.manageStash({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        action: String(input.action ?? "push") as
          | "push"
          | "apply"
          | "pop"
          | "drop"
          | "rename",
        ref: typeof input.ref === "string" ? input.ref : undefined,
        message: typeof input.message === "string" ? input.message : undefined,
        includeUntracked: input.includeUntracked === true,
      });
    },

    git_tag_manage: async (raw) => {
      const input = asRecord(raw);
      return service.manageTag({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        action: String(input.action ?? "create") as
          | "create"
          | "delete"
          | "push",
        name: String(input.name ?? ""),
        targetRef:
          typeof input.targetRef === "string" ? input.targetRef : undefined,
        message: typeof input.message === "string" ? input.message : undefined,
        remote: typeof input.remote === "string" ? input.remote : undefined,
      });
    },

    git_sync: async (raw) => {
      const input = asRecord(raw);
      return service.syncRemote({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        action: String(input.action ?? "fetch") as "fetch" | "pull" | "push",
        remote: typeof input.remote === "string" ? input.remote : undefined,
        branch: typeof input.branch === "string" ? input.branch : undefined,
        forceWithLease: input.forceWithLease === true,
        prune: input.prune === true,
      });
    },

    git_history_op: async (raw) => {
      const input = asRecord(raw);
      return service.historyOperation({
        repoPath:
          typeof input.repoPath === "string" ? input.repoPath : undefined,
        action: String(input.action ?? "merge") as
          | "merge"
          | "cherry_pick"
          | "revert"
          | "reset_soft"
          | "reset_mixed"
          | "reset_hard"
          | "continue"
          | "skip"
          | "abort",
        ref: typeof input.ref === "string" ? input.ref : undefined,
      });
    },
  };

  for (const [name, handler] of Object.entries(tools)) {
    ctx.registerTool?.(name, handler);
  }

  // --- HTTP /api/* Router ---

  const handleHttp: HttpHandler = async (request) => {
    const url = new URL(request.url, "http://localhost");
    const route = normalizeRoutePath(url.pathname);
    const method = request.method.toUpperCase();
    const repoPathParam = url.searchParams.get("repoPath") ?? undefined;

    try {
      // Workspace multi-repo discovery & directory browser
      if (route === "/workspace/repos" && method === "GET") {
        const repos = await discoverWorkspaceRepos(fs, git, {
          maxDepth: queryInt(url, "maxDepth"),
        });
        return Response.json({ repos });
      }
      if (route === "/workspace/dirs" && method === "GET") {
        const result = await listWorkspaceDirectories(
          fs,
          url.searchParams.get("dir") ?? ".",
        );
        return Response.json(result);
      }
      if (route === "/workspace/resolve-root" && method === "GET") {
        const info = await resolveGitRootForDirectory(
          fs,
          git,
          url.searchParams.get("dir") ?? ".",
        );
        return Response.json(info);
      }
      if (route === "/workspace/init" && method === "POST") {
        const body = await readJsonBody(request);
        const info = await initGitRepository(git, body.dir ?? body.repoPath);
        return Response.json(info, { status: 201 });
      }

      // Repo status & files
      if (route === "/repo/status" && method === "GET") {
        return Response.json(await service.getStatus(repoPathParam));
      }
      if (route === "/repo/files" && method === "GET") {
        const files = await service.listTrackedFiles(
          repoPathParam,
          url.searchParams.get("ref") ?? "HEAD",
        );
        return Response.json({
          repoPath: normalizeRepoPath(repoPathParam),
          files,
        });
      }
      if (route === "/repo/contributors" && method === "GET") {
        const contributors = await service.listContributors(
          repoPathParam,
          queryBool(url, "allBranches") === true,
        );
        return Response.json({ contributors });
      }

      // Graph, commits & search
      if (route === "/graph" && method === "GET") {
        return Response.json(
          await service.getGraph({
            repoPath: repoPathParam,
            ref: url.searchParams.get("ref") ?? undefined,
            path: url.searchParams.get("path") ?? undefined,
            author: url.searchParams.get("author") ?? undefined,
            search: url.searchParams.get("search") ?? undefined,
            limit: queryInt(url, "limit"),
            skip: queryInt(url, "skip"),
            allRefs: queryBool(url, "allRefs"),
          }),
        );
      }
      if (route === "/commits/search" && method === "GET") {
        return Response.json(
          await service.searchCommits({
            repoPath: repoPathParam,
            message: url.searchParams.get("message") ?? undefined,
            author: url.searchParams.get("author") ?? undefined,
            sha: url.searchParams.get("sha") ?? undefined,
            file: url.searchParams.get("file") ?? undefined,
            change: url.searchParams.get("change") ?? undefined,
            useRegex: queryBool(url, "useRegex"),
            matchCase: queryBool(url, "matchCase"),
            limit: queryInt(url, "limit"),
          }),
        );
      }
      if (route === "/commits/details" && method === "GET") {
        const sha = url.searchParams.get("sha") ?? "";
        return Response.json(
          await service.getCommitDetails(repoPathParam, sha),
        );
      }

      // Diff, compare, revision & blame/history
      if (route === "/diff" && method === "GET") {
        return Response.json(
          await service.getDiff({
            repoPath: repoPathParam,
            sha: url.searchParams.get("sha") ?? undefined,
            baseRef: url.searchParams.get("baseRef") ?? undefined,
            targetRef: url.searchParams.get("targetRef") ?? undefined,
            staged: queryBool(url, "staged"),
            path: url.searchParams.get("path") ?? undefined,
            threeDot: queryBool(url, "threeDot"),
            ignoreWhitespace: queryBool(url, "ignoreWhitespace"),
          }),
        );
      }
      if (route === "/compare" && method === "GET") {
        return Response.json(
          await service.compareRefs({
            repoPath: repoPathParam,
            baseRef: url.searchParams.get("baseRef") ?? "",
            targetRef: url.searchParams.get("targetRef") ?? "",
            threeDot: queryBool(url, "threeDot") ?? true,
          }),
        );
      }
      if (route === "/blame" && method === "GET") {
        return Response.json(
          await service.getBlame({
            repoPath: repoPathParam,
            path: url.searchParams.get("path") ?? "",
            ref: url.searchParams.get("ref") ?? undefined,
            startLine: queryInt(url, "startLine"),
            endLine: queryInt(url, "endLine"),
            ignoreWhitespace: queryBool(url, "ignoreWhitespace"),
          }),
        );
      }
      if (route === "/history/file" && method === "GET") {
        return Response.json(
          await service.getFileHistory({
            repoPath: repoPathParam,
            path: url.searchParams.get("path") ?? "",
            ref: url.searchParams.get("ref") ?? undefined,
            followRenames: queryBool(url, "followRenames") !== false,
            noMerges: queryBool(url, "noMerges") === true,
            limit: queryInt(url, "limit"),
          }),
        );
      }
      if (route === "/history/line" && method === "GET") {
        return Response.json(
          await service.getLineHistory({
            repoPath: repoPathParam,
            path: url.searchParams.get("path") ?? "",
            startLine: queryInt(url, "startLine") ?? 1,
            endLine: queryInt(url, "endLine") ?? 1,
            limit: queryInt(url, "limit"),
          }),
        );
      }
      if (route === "/revision/file" && method === "GET") {
        return Response.json(
          await service.showFileAtRef({
            repoPath: repoPathParam,
            ref: url.searchParams.get("ref") ?? "HEAD",
            path: url.searchParams.get("path") ?? undefined,
          }),
        );
      }

      // Refs (branches, tags, remotes, stashes, worktrees, conflict prediction)
      if (route === "/refs" && method === "GET") {
        const [branches, tags, remotes, stashes, worktrees] = await Promise.all(
          [
            service.listBranches(repoPathParam),
            service.listTags(repoPathParam),
            service.listRemotes(repoPathParam),
            service.listStashes(repoPathParam),
            service.listWorktrees(repoPathParam),
          ],
        );
        return Response.json({
          repoPath: normalizeRepoPath(repoPathParam),
          branches,
          tags,
          remotes,
          stashes,
          worktrees,
        });
      }
      if (route === "/predict-conflicts" && method === "GET") {
        return Response.json(
          await service.predictConflicts({
            repoPath: repoPathParam,
            sourceRef: url.searchParams.get("sourceRef") ?? "",
            targetRef: url.searchParams.get("targetRef") ?? "",
          }),
        );
      }

      // Staging, commit, branches, stashes, tags, sync, history ops
      if (route === "/staging" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_stage_unstage(body));
      }
      if (route === "/commit" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_commit(body), { status: 201 });
      }
      if (route === "/branches" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_branch_manage(body));
      }
      if (route === "/stashes" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_stash_manage(body));
      }
      if (route === "/tags" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_tag_manage(body));
      }
      if (route === "/sync" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_sync(body));
      }
      if (route === "/ops" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_history_op(body));
      }

      // Pure-Git History Rewriting (Edit Message, Edit Author/Committer, Squash, Undo)
      if (route === "/history/checkpoints" && method === "GET") {
        const checkpoints = await rewriter.listCheckpoints(repoPathParam);
        return Response.json({ checkpoints });
      }
      if (route === "/history/edit-message" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_edit_commit_message(body));
      }
      if (route === "/history/edit-identity" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_edit_commit_identity(body));
      }
      if (route === "/history/squash" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_squash_commits(body));
      }
      if (route === "/history/undo" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(await tools.git_undo_rewrite(body));
      }

      // Merge Conflict Inspection & Resolution
      if (route === "/conflicts/file" && method === "GET") {
        return Response.json(
          await service.getConflictFile({
            repoPath: repoPathParam,
            path: url.searchParams.get("path") ?? "",
          }),
        );
      }
      if (route === "/conflicts/resolve" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(
          await service.resolveConflictFile({
            repoPath:
              typeof body.repoPath === "string" ? body.repoPath : repoPathParam,
            path: String(body.path ?? ""),
            strategy: String(body.strategy ?? "manual") as
              | "ours"
              | "theirs"
              | "manual",
            content:
              typeof body.content === "string" ? body.content : undefined,
            stage: body.stage !== false,
          }),
        );
      }

      // AI Helpers
      if (route === "/ai/commit-message" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(
          await service.generateAiCommitMessage(
            typeof body.repoPath === "string" ? body.repoPath : repoPathParam,
            {
              providerId:
                typeof body.providerId === "string"
                  ? body.providerId
                  : undefined,
              model: typeof body.model === "string" ? body.model : undefined,
              tier:
                typeof body.tier === "number" || body.tier === null
                  ? body.tier
                  : undefined,
            },
          ),
        );
      }
      if (route === "/ai/explain-commit" && method === "POST") {
        const body = await readJsonBody(request);
        return Response.json(
          await service.explainCommitWithAi(
            typeof body.repoPath === "string" ? body.repoPath : repoPathParam,
            String(body.sha ?? ""),
            {
              providerId:
                typeof body.providerId === "string"
                  ? body.providerId
                  : undefined,
              model: typeof body.model === "string" ? body.model : undefined,
              tier:
                typeof body.tier === "number" || body.tier === null
                  ? body.tier
                  : undefined,
            },
          ),
        );
      }

      return Response.json(
        { error: "not_found", message: `Unknown route: ${method} ${route}` },
        { status: 404 },
      );
    } catch (error) {
      const classified = classifyError(error);
      return Response.json(
        {
          error: classified.code,
          message: classified.message,
          ...(classified.details !== undefined
            ? { details: classified.details }
            : {}),
        },
        { status: classified.status },
      );
    }
  };

  if (typeof ctx.registerHttpHandler === "function") {
    ctx.registerHttpHandler(handleHttp);
  } else {
    ctx.onFetch?.(handleHttp);
  }

  return {
    fetch: handleHttp,
    tools,
  };
}
