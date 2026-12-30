import { randomUUID } from "node:crypto";
import type {
  HistoryRewriteCheckpoint,
  HistoryRewriteResult,
} from "../shared/types";
import {
  type GitRunner,
  joinSpaceRelativePath,
  normalizeRepoPath,
  SourceTraceError,
  type StateCapability,
  validateCommitMessage,
  validateCommitSha,
  validateSingleLine,
  type WorkspaceFsCapability,
} from "./git-runner";
import {
  type ParsedGitIdentity,
  type ParsedRawCommitObject,
  parseDateInputToGitTimestamp,
  parseRawCommitObject,
  serializeRawCommitObject,
} from "./parsers";

export type EditCommitMessageInput = {
  repoPath?: string;
  sha: string;
  message: string;
};

export type EditCommitIdentityInput = {
  repoPath?: string;
  shas: string[];
  authorName?: string;
  authorEmail?: string;
  authorDate?: string;
  committerName?: string;
  committerEmail?: string;
  committerDate?: string;
  syncCommitterToAuthor?: boolean;
};

export type SquashCommitsInput = {
  repoPath?: string;
  shas: string[];
  message: string;
  authorName?: string;
  authorEmail?: string;
  authorDate?: string;
  committerName?: string;
  committerEmail?: string;
  committerDate?: string;
};

export type UndoRewriteInput = {
  repoPath?: string;
  restoreSha: string;
  expectedHeadSha?: string;
};

export class HistoryRewriter {
  constructor(
    private readonly git: GitRunner,
    private readonly fs: WorkspaceFsCapability,
    private readonly state: StateCapability | null,
  ) {}

  private async resolveFullSha(repoPath: string, ref: string): Promise<string> {
    const res = await this.git.runOrThrow(
      repoPath,
      ["rev-parse", "--verify", `${ref}^{commit}`],
      "invalid_commit_ref",
    );
    return res.stdout.trim();
  }

  private async getCurrentHeadInfo(repoPath: string): Promise<{
    headSha: string;
    symbolicRef: string | null;
    branch: string | null;
  }> {
    const headSha = await this.resolveFullSha(repoPath, "HEAD");
    const symRes = await this.git.run(repoPath, ["symbolic-ref", "-q", "HEAD"]);
    const symbolicRef =
      symRes.exitCode === 0 ? symRes.stdout.trim() || null : null;
    const branch =
      symbolicRef && symbolicRef.startsWith("refs/heads/")
        ? symbolicRef.slice("refs/heads/".length)
        : null;
    return { headSha, symbolicRef, branch };
  }

  private async isAnyShaPushed(
    repoPath: string,
    shas: string[],
  ): Promise<boolean> {
    const unpushedRes = await this.git.run(repoPath, [
      "rev-list",
      "HEAD",
      "--not",
      "--remotes",
    ]);
    if (unpushedRes.exitCode !== 0) return false;
    const unpushedSet = new Set(
      unpushedRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    // If there are no remotes at all, every commit is in unpushedSet (none pushed).
    return shas.some((sha) => !unpushedSet.has(sha));
  }

  private async readCommitObject(
    repoPath: string,
    sha: string,
  ): Promise<ParsedRawCommitObject> {
    const res = await this.git.runOrThrow(
      repoPath,
      ["cat-file", "-p", sha],
      "read_commit_failed",
    );
    return parseRawCommitObject(res.stdout);
  }

  /**
   * Hash a commit object directly into Git's object database via `git hash-object -t commit -w`
   * using a temporary file inside `.git/` (or repo root for worktrees/submodules), requiring
   * ZERO environment variables and ZERO stdin pipes.
   */
  private async writeCommitObject(
    repoPath: string,
    commit: {
      tree: string;
      parents: string[];
      author: ParsedGitIdentity;
      committer: ParsedGitIdentity;
      encoding?: string;
      extraHeaders?: string[];
      message: string;
    },
  ): Promise<string> {
    const payload = serializeRawCommitObject(commit);
    const tmpName = `.sourcetrace-commit-${randomUUID()}.tmp`;
    let repoRelTmp = tmpName;

    try {
      const dotGitSpacePath = joinSpaceRelativePath(repoPath, ".git");
      const info = await this.fs.stat(dotGitSpacePath);
      if (info.kind === "directory") {
        repoRelTmp = `.git/${tmpName}`;
      }
    } catch {
      repoRelTmp = tmpName;
    }

    const spaceRelTmp = joinSpaceRelativePath(repoPath, repoRelTmp);
    await this.fs.writeFile(spaceRelTmp, payload);
    try {
      const res = await this.git.runOrThrow(
        repoPath,
        ["hash-object", "-t", "commit", "-w", "--", repoRelTmp],
        "hash_commit_failed",
      );
      const newSha = res.stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(newSha)) {
        throw new SourceTraceError(
          500,
          "hash_commit_failed",
          `Unexpected SHA from git hash-object: "${newSha}"`,
        );
      }
      return newSha;
    } finally {
      await this.fs.deleteFile(spaceRelTmp).catch(() => {});
    }
  }

  /**
   * Collect the topologically ordered chain of commits from the oldest target commit up to HEAD.
   * Ensures every target SHA is an ancestor of HEAD.
   */
  private async collectRewriteSlice(
    repoPath: string,
    targetShas: string[],
    headSha: string,
  ): Promise<{ orderedSlice: string[]; oldestTargets: string[] }> {
    // Verify each target is an ancestor of HEAD.
    for (const sha of targetShas) {
      const ancRes = await this.git.run(repoPath, [
        "merge-base",
        "--is-ancestor",
        sha,
        headSha,
      ]);
      if (ancRes.exitCode !== 0) {
        throw new SourceTraceError(
          400,
          "commit_not_on_current_branch",
          `Commit ${sha.slice(0, 7)} is not an ancestor of HEAD on the current branch.`,
        );
      }
    }

    // Gather commit ancestry up to HEAD in topological oldest-first order.
    const targetSet = new Set(targetShas);
    const revRes = await this.git.runOrThrow(
      repoPath,
      ["rev-list", "--topo-order", "--reverse", headSha],
      "rev_list_failed",
    );
    const fullChain = revRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    const firstIdx = fullChain.findIndex((sha) => targetSet.has(sha));
    if (firstIdx === -1) {
      throw new SourceTraceError(
        400,
        "commit_not_found_in_history",
        "None of the target commits were found in HEAD history.",
      );
    }

    const orderedSlice = fullChain.slice(firstIdx);
    const oldestTargets = orderedSlice.filter((sha) => targetSet.has(sha));
    return { orderedSlice, oldestTargets };
  }

  private async commitRefUpdate(
    repoPath: string,
    symbolicRef: string | null,
    oldHeadSha: string,
    newHeadSha: string,
    reflogMessage: string,
  ): Promise<void> {
    const targetRef = symbolicRef ?? "HEAD";
    await this.git.runOrThrow(
      repoPath,
      ["update-ref", "-m", reflogMessage, targetRef, newHeadSha, oldHeadSha],
      "update_ref_failed",
    );
  }

  private async saveCheckpoint(
    checkpoint: HistoryRewriteCheckpoint,
  ): Promise<void> {
    if (!this.state) return;
    const key = `sourcetrace:checkpoints:${checkpoint.repoPath}`;
    const existing =
      (await this.state
        .get<HistoryRewriteCheckpoint[]>(key)
        .catch(() => null)) ?? [];
    const next = [checkpoint, ...existing].slice(0, 20);
    await this.state.set(key, next).catch(() => {});
  }

  async listCheckpoints(
    rawRepoPath?: string,
  ): Promise<HistoryRewriteCheckpoint[]> {
    if (!this.state) return [];
    const repoPath = normalizeRepoPath(rawRepoPath);
    const key = `sourcetrace:checkpoints:${repoPath}`;
    return (
      (await this.state
        .get<HistoryRewriteCheckpoint[]>(key)
        .catch(() => null)) ?? []
    );
  }

  /**
   * Edit the commit message of HEAD or any historical ancestor commit on the current branch.
   * Zero checkout, zero env vars, preserves all descendant trees, authors, committers, and merge parents.
   */
  async editCommitMessage(
    input: EditCommitMessageInput,
  ): Promise<HistoryRewriteResult> {
    const repoPath = normalizeRepoPath(input.repoPath);
    const targetShaRaw = validateCommitSha(input.sha, "sha");
    const newMessage = validateCommitMessage(input.message);

    const { headSha, symbolicRef, branch } =
      await this.getCurrentHeadInfo(repoPath);
    const targetSha = await this.resolveFullSha(repoPath, targetShaRaw);
    const wasPushedWarning = await this.isAnyShaPushed(repoPath, [targetSha]);

    const { orderedSlice } = await this.collectRewriteSlice(
      repoPath,
      [targetSha],
      headSha,
    );

    const shaMap = new Map<string, string>();
    let strippedSignatures = 0;
    let rewrittenCount = 0;

    for (const origSha of orderedSlice) {
      const obj = await this.readCommitObject(repoPath, origSha);
      const isTarget = origSha === targetSha;
      const remappedParents = obj.parents.map((p) => shaMap.get(p) ?? p);
      const parentChanged = remappedParents.some(
        (p, i) => p !== obj.parents[i],
      );

      if (!isTarget && !parentChanged) {
        shaMap.set(origSha, origSha);
        continue;
      }

      if (obj.hadSignature) strippedSignatures += 1;
      const createdSha = await this.writeCommitObject(repoPath, {
        tree: obj.tree,
        parents: remappedParents,
        author: obj.author,
        committer: obj.committer,
        encoding: obj.encoding,
        extraHeaders: obj.extraHeaders,
        message: isTarget ? newMessage : obj.message,
      });
      shaMap.set(origSha, createdSha);
      rewrittenCount += 1;
    }

    const newHeadSha = shaMap.get(headSha) ?? headSha;
    await this.commitRefUpdate(
      repoPath,
      symbolicRef,
      headSha,
      newHeadSha,
      `sourcetrace: edit commit message of ${targetSha.slice(0, 7)}`,
    );

    const checkpoint: HistoryRewriteCheckpoint = {
      id: randomUUID(),
      repoPath,
      branch,
      operation: "reword",
      previousHeadSha: headSha,
      newHeadSha,
      timestamp: Date.now(),
      description: `Edited message of ${targetSha.slice(0, 7)}`,
      affectedShas: [targetSha],
    };
    await this.saveCheckpoint(checkpoint);

    return {
      ok: true,
      repoPath,
      branch,
      previousHeadSha: headSha,
      newHeadSha,
      rewrittenCount,
      strippedSignatures,
      wasPushedWarning,
      checkpoint,
    };
  }

  /**
   * Edit author and/or committer (name, email, date/timezone) on one or more commits.
   * Works under Aura's scrubbed environment via `hash-object -t commit -w`.
   */
  async editCommitIdentity(
    input: EditCommitIdentityInput,
  ): Promise<HistoryRewriteResult> {
    const repoPath = normalizeRepoPath(input.repoPath);
    if (!Array.isArray(input.shas) || input.shas.length === 0) {
      throw new SourceTraceError(
        400,
        "validation_error",
        "shas must be a non-empty array of commit SHAs.",
      );
    }

    const authorName =
      input.authorName !== undefined
        ? validateSingleLine(input.authorName, "authorName")
        : undefined;
    const authorEmail =
      input.authorEmail !== undefined
        ? validateSingleLine(input.authorEmail, "authorEmail", {
            allowEmpty: true,
          })
        : undefined;
    const committerName =
      input.committerName !== undefined
        ? validateSingleLine(input.committerName, "committerName")
        : undefined;
    const committerEmail =
      input.committerEmail !== undefined
        ? validateSingleLine(input.committerEmail, "committerEmail", {
            allowEmpty: true,
          })
        : undefined;

    if (
      authorName === undefined &&
      authorEmail === undefined &&
      input.authorDate === undefined &&
      committerName === undefined &&
      committerEmail === undefined &&
      input.committerDate === undefined &&
      !input.syncCommitterToAuthor
    ) {
      throw new SourceTraceError(
        400,
        "validation_error",
        "Specify at least one author or committer field to update.",
      );
    }

    const { headSha, symbolicRef, branch } =
      await this.getCurrentHeadInfo(repoPath);

    const resolvedTargets: string[] = [];
    for (const rawSha of input.shas) {
      const validated = validateCommitSha(rawSha, "sha");
      resolvedTargets.push(await this.resolveFullSha(repoPath, validated));
    }
    const targetSet = new Set(resolvedTargets);
    const wasPushedWarning = await this.isAnyShaPushed(
      repoPath,
      resolvedTargets,
    );

    const { orderedSlice } = await this.collectRewriteSlice(
      repoPath,
      resolvedTargets,
      headSha,
    );

    const shaMap = new Map<string, string>();
    let strippedSignatures = 0;
    let rewrittenCount = 0;

    for (const origSha of orderedSlice) {
      const obj = await this.readCommitObject(repoPath, origSha);
      const isTarget = targetSet.has(origSha);
      const remappedParents = obj.parents.map((p) => shaMap.get(p) ?? p);
      const parentChanged = remappedParents.some(
        (p, i) => p !== obj.parents[i],
      );

      if (!isTarget && !parentChanged) {
        shaMap.set(origSha, origSha);
        continue;
      }

      const nextAuthor: ParsedGitIdentity = { ...obj.author };
      let nextCommitter: ParsedGitIdentity = { ...obj.committer };

      if (isTarget) {
        if (authorName !== undefined) nextAuthor.name = authorName;
        if (authorEmail !== undefined) nextAuthor.email = authorEmail;
        if (input.authorDate !== undefined && input.authorDate.trim() !== "") {
          const parsedDate = parseDateInputToGitTimestamp(
            input.authorDate,
            obj.author.timezone,
          );
          if (!parsedDate) {
            throw new SourceTraceError(
              400,
              "validation_error",
              `Invalid authorDate "${input.authorDate}". Use ISO-8601 or Unix timestamp.`,
            );
          }
          nextAuthor.timestamp = parsedDate.timestamp;
          nextAuthor.timezone = parsedDate.timezone;
        }

        if (input.syncCommitterToAuthor) {
          nextCommitter = { ...nextAuthor };
        } else {
          if (committerName !== undefined) nextCommitter.name = committerName;
          if (committerEmail !== undefined) {
            nextCommitter.email = committerEmail;
          }
          if (
            input.committerDate !== undefined &&
            input.committerDate.trim() !== ""
          ) {
            const parsedDate = parseDateInputToGitTimestamp(
              input.committerDate,
              obj.committer.timezone,
            );
            if (!parsedDate) {
              throw new SourceTraceError(
                400,
                "validation_error",
                `Invalid committerDate "${input.committerDate}". Use ISO-8601 or Unix timestamp.`,
              );
            }
            nextCommitter.timestamp = parsedDate.timestamp;
            nextCommitter.timezone = parsedDate.timezone;
          }
        }
      }

      if (obj.hadSignature) strippedSignatures += 1;
      const createdSha = await this.writeCommitObject(repoPath, {
        tree: obj.tree,
        parents: remappedParents,
        author: nextAuthor,
        committer: nextCommitter,
        encoding: obj.encoding,
        extraHeaders: obj.extraHeaders,
        message: obj.message,
      });
      shaMap.set(origSha, createdSha);
      rewrittenCount += 1;
    }

    const newHeadSha = shaMap.get(headSha) ?? headSha;
    await this.commitRefUpdate(
      repoPath,
      symbolicRef,
      headSha,
      newHeadSha,
      `sourcetrace: edit identity on ${resolvedTargets.length} commit(s)`,
    );

    const checkpoint: HistoryRewriteCheckpoint = {
      id: randomUUID(),
      repoPath,
      branch,
      operation: "edit_identity",
      previousHeadSha: headSha,
      newHeadSha,
      timestamp: Date.now(),
      description: `Edited author/committer on ${resolvedTargets.length} commit${resolvedTargets.length === 1 ? "" : "s"}`,
      affectedShas: resolvedTargets,
    };
    await this.saveCheckpoint(checkpoint);

    return {
      ok: true,
      repoPath,
      branch,
      previousHeadSha: headSha,
      newHeadSha,
      rewrittenCount,
      strippedSignatures,
      wasPushedWarning,
      checkpoint,
    };
  }

  /**
   * Squash 2+ selected commits on the current branch into a single commit.
   * - Contiguous linear range: zero-conflict fast-path using `newest^{tree}` + `oldest^` parent.
   * - Non-contiguous selection: in-memory tree replay via `git merge-tree --write-tree`
   *   so conflicts abort cleanly without dirtying the working tree.
   */
  async squashCommits(
    input: SquashCommitsInput,
  ): Promise<HistoryRewriteResult> {
    const repoPath = normalizeRepoPath(input.repoPath);
    if (!Array.isArray(input.shas) || input.shas.length < 2) {
      throw new SourceTraceError(
        400,
        "validation_error",
        "Select at least 2 commits to squash.",
      );
    }
    const newMessage = validateCommitMessage(input.message);

    const { headSha, symbolicRef, branch } =
      await this.getCurrentHeadInfo(repoPath);

    const resolvedUnique: string[] = [];
    const seen = new Set<string>();
    for (const rawSha of input.shas) {
      const validated = validateCommitSha(rawSha, "sha");
      const full = await this.resolveFullSha(repoPath, validated);
      if (!seen.has(full)) {
        seen.add(full);
        resolvedUnique.push(full);
      }
    }
    if (resolvedUnique.length < 2) {
      throw new SourceTraceError(
        400,
        "validation_error",
        "Select at least 2 distinct commits to squash.",
      );
    }

    const wasPushedWarning = await this.isAnyShaPushed(
      repoPath,
      resolvedUnique,
    );

    const { orderedSlice, oldestTargets } = await this.collectRewriteSlice(
      repoPath,
      resolvedUnique,
      headSha,
    );

    // Ensure linear first-parent ancestry within the slice for predictable squashing.
    const commitObjs = new Map<string, ParsedRawCommitObject>();
    for (const sha of orderedSlice) {
      const obj = await this.readCommitObject(repoPath, sha);
      commitObjs.set(sha, obj);
    }

    const targetSet = new Set(oldestTargets);
    const targetIndices = orderedSlice
      .map((sha, i) => (targetSet.has(sha) ? i : -1))
      .filter((i) => i !== -1);

    const isContiguous = targetIndices.every(
      (idx, pos) => pos === 0 || idx === (targetIndices[pos - 1] ?? 0) + 1,
    );

    // Verify no merge commits inside the squashed targets (merging multiple parents into a squash is ambiguous).
    for (const sha of oldestTargets) {
      const obj = commitObjs.get(sha);
      if (obj && obj.parents.length > 1) {
        throw new SourceTraceError(
          400,
          "squash_merge_commit_unsupported",
          `Cannot squash merge commit ${sha.slice(0, 7)}. Select linear commits only.`,
        );
      }
    }

    const oldestSha = oldestTargets[0]!;
    const newestTargetSha = oldestTargets[oldestTargets.length - 1]!;
    const oldestObj = commitObjs.get(oldestSha)!;
    const newestTargetObj = commitObjs.get(newestTargetSha)!;

    // Resolve resulting author & committer (defaulting to oldest commit's author and newest committer).
    const squashedAuthor: ParsedGitIdentity = {
      name:
        input.authorName !== undefined && input.authorName.trim()
          ? validateSingleLine(input.authorName, "authorName")
          : oldestObj.author.name,
      email:
        input.authorEmail !== undefined
          ? validateSingleLine(input.authorEmail, "authorEmail", {
              allowEmpty: true,
            })
          : oldestObj.author.email,
      timestamp: oldestObj.author.timestamp,
      timezone: oldestObj.author.timezone,
    };
    if (input.authorDate && input.authorDate.trim()) {
      const d = parseDateInputToGitTimestamp(
        input.authorDate,
        squashedAuthor.timezone,
      );
      if (d) {
        squashedAuthor.timestamp = d.timestamp;
        squashedAuthor.timezone = d.timezone;
      }
    }

    const squashedCommitter: ParsedGitIdentity = {
      name:
        input.committerName !== undefined && input.committerName.trim()
          ? validateSingleLine(input.committerName, "committerName")
          : newestTargetObj.committer.name,
      email:
        input.committerEmail !== undefined
          ? validateSingleLine(input.committerEmail, "committerEmail", {
              allowEmpty: true,
            })
          : newestTargetObj.committer.email,
      timestamp: newestTargetObj.committer.timestamp,
      timezone: newestTargetObj.committer.timezone,
    };
    if (input.committerDate && input.committerDate.trim()) {
      const d = parseDateInputToGitTimestamp(
        input.committerDate,
        squashedCommitter.timezone,
      );
      if (d) {
        squashedCommitter.timestamp = d.timestamp;
        squashedCommitter.timezone = d.timezone;
      }
    }

    let strippedSignatures = 0;
    let rewrittenCount = 0;
    let newHeadSha: string;

    if (isContiguous) {
      // Fast-path: combined tree is strictly newestTargetObj.tree, parent is oldestObj.parents!
      for (const sha of oldestTargets) {
        if (commitObjs.get(sha)?.hadSignature) strippedSignatures += 1;
      }

      const squashedSha = await this.writeCommitObject(repoPath, {
        tree: newestTargetObj.tree,
        parents: oldestObj.parents,
        author: squashedAuthor,
        committer: squashedCommitter,
        encoding: oldestObj.encoding,
        message: newMessage,
      });
      rewrittenCount += 1;

      const shaMap = new Map<string, string>();
      shaMap.set(newestTargetSha, squashedSha);

      const afterStart = (targetIndices[targetIndices.length - 1] ?? 0) + 1;
      for (let i = afterStart; i < orderedSlice.length; i += 1) {
        const origSha = orderedSlice[i]!;
        const obj = commitObjs.get(origSha)!;
        const remappedParents = obj.parents.map((p) => shaMap.get(p) ?? p);
        if (obj.hadSignature) strippedSignatures += 1;
        const created = await this.writeCommitObject(repoPath, {
          tree: obj.tree,
          parents: remappedParents,
          author: obj.author,
          committer: obj.committer,
          encoding: obj.encoding,
          extraHeaders: obj.extraHeaders,
          message: obj.message,
        });
        shaMap.set(origSha, created);
        rewrittenCount += 1;
      }

      newHeadSha = shaMap.get(headSha) ?? squashedSha;
    } else {
      // Non-contiguous squash: apply all target commits onto oldestObj.parents[0] using `git merge-tree --write-tree`,
      // then replay remaining non-target commits on top via `merge-tree --write-tree`.
      const applyCommitOnto = async (
        baseCommitSha: string,
        commitToApplySha: string,
      ): Promise<string> => {
        const obj = commitObjs.get(commitToApplySha)!;
        const parentSha = obj.parents[0];
        if (!parentSha) {
          throw new SourceTraceError(
            400,
            "squash_root_noncontiguous",
            "Cannot non-contiguously squash a root commit.",
          );
        }
        const res = await this.git.run(repoPath, [
          "merge-tree",
          "--write-tree",
          `--merge-base=${parentSha}`,
          baseCommitSha,
          commitToApplySha,
        ]);
        if (res.exitCode !== 0) {
          const lines = res.stdout.split(/\r?\n/);
          const conflicts = lines.filter((l) => l.startsWith("CONFLICT"));
          throw new SourceTraceError(
            409,
            "squash_conflict",
            `Non-contiguous squash conflicted while applying ${commitToApplySha.slice(0, 7)}. Your working tree was not modified.`,
            { commit: commitToApplySha, conflicts },
          );
        }
        const treeSha = res.stdout.split(/\r?\n/)[0]?.trim() ?? "";
        if (!/^[0-9a-f]{40}$/.test(treeSha)) {
          throw new SourceTraceError(
            500,
            "merge_tree_failed",
            `Unexpected git merge-tree output while squashing ${commitToApplySha.slice(0, 7)}.`,
          );
        }
        return treeSha;
      };

      // Step 1: Start from oldestSha itself, then fold every subsequent selected commit into its tree.
      let squashedTipCommitSha = oldestSha;
      let combinedTree = oldestObj.tree;
      if (oldestObj.hadSignature) strippedSignatures += 1;

      for (let t = 1; t < oldestTargets.length; t += 1) {
        const targetSha = oldestTargets[t]!;
        if (commitObjs.get(targetSha)?.hadSignature) strippedSignatures += 1;
        combinedTree = await applyCommitOnto(squashedTipCommitSha, targetSha);
        squashedTipCommitSha = await this.writeCommitObject(repoPath, {
          tree: combinedTree,
          parents: oldestObj.parents,
          author: squashedAuthor,
          committer: squashedCommitter,
          encoding: oldestObj.encoding,
          message: newMessage,
        });
      }

      // Write final squashed commit (with combinedTree + final metadata/message).
      let currentTip = await this.writeCommitObject(repoPath, {
        tree: combinedTree,
        parents: oldestObj.parents,
        author: squashedAuthor,
        committer: squashedCommitter,
        encoding: oldestObj.encoding,
        message: newMessage,
      });
      rewrittenCount += 1;

      // Step 2: Replay every non-selected commit in orderedSlice on top of currentTip.
      for (const origSha of orderedSlice) {
        if (targetSet.has(origSha)) continue;
        const obj = commitObjs.get(origSha)!;
        if (obj.parents.length > 1) {
          throw new SourceTraceError(
            400,
            "squash_merge_descendant_unsupported",
            `Cannot replay merge commit ${origSha.slice(0, 7)} during non-contiguous squash.`,
          );
        }
        const replayedTree = await applyCommitOnto(currentTip, origSha);
        if (obj.hadSignature) strippedSignatures += 1;
        currentTip = await this.writeCommitObject(repoPath, {
          tree: replayedTree,
          parents: [currentTip],
          author: obj.author,
          committer: obj.committer,
          encoding: obj.encoding,
          extraHeaders: obj.extraHeaders,
          message: obj.message,
        });
        rewrittenCount += 1;
      }

      newHeadSha = currentTip;
    }

    await this.commitRefUpdate(
      repoPath,
      symbolicRef,
      headSha,
      newHeadSha,
      `sourcetrace: squash ${oldestTargets.length} commits`,
    );

    const checkpoint: HistoryRewriteCheckpoint = {
      id: randomUUID(),
      repoPath,
      branch,
      operation: "squash",
      previousHeadSha: headSha,
      newHeadSha,
      timestamp: Date.now(),
      description: `Squashed ${oldestTargets.length} commits`,
      affectedShas: oldestTargets,
    };
    await this.saveCheckpoint(checkpoint);

    return {
      ok: true,
      repoPath,
      branch,
      previousHeadSha: headSha,
      newHeadSha,
      rewrittenCount,
      strippedSignatures,
      wasPushedWarning,
      checkpoint,
    };
  }

  /**
   * Undo a prior SourceTrace history rewrite by atomically restoring the saved pre-rewrite HEAD SHA.
   */
  async undoRewrite(input: UndoRewriteInput): Promise<{
    ok: true;
    repoPath: string;
    previousHeadSha: string;
    restoredHeadSha: string;
  }> {
    const repoPath = normalizeRepoPath(input.repoPath);
    const restoreShaRaw = validateCommitSha(input.restoreSha, "restoreSha");
    const restoreSha = await this.resolveFullSha(repoPath, restoreShaRaw);

    const { headSha, symbolicRef } = await this.getCurrentHeadInfo(repoPath);
    if (input.expectedHeadSha) {
      const expected = await this.resolveFullSha(
        repoPath,
        validateCommitSha(input.expectedHeadSha, "expectedHeadSha"),
      );
      if (headSha !== expected) {
        throw new SourceTraceError(
          409,
          "head_moved",
          `Cannot undo: HEAD has moved since rewrite (expected ${expected.slice(0, 7)}, found ${headSha.slice(0, 7)}).`,
        );
      }
    }

    await this.commitRefUpdate(
      repoPath,
      symbolicRef,
      headSha,
      restoreSha,
      `sourcetrace: undo history rewrite -> ${restoreSha.slice(0, 7)}`,
    );

    return {
      ok: true,
      repoPath,
      previousHeadSha: headSha,
      restoredHeadSha: restoreSha,
    };
  }
}
