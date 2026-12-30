import type {
  BlameLineEntry,
  BlameResponse,
  BranchEntry,
  ContributorEntry,
  DiffHunk,
  DiffLine,
  GitRefBadge,
  GraphCommitRow,
  GraphLaneSegment,
  ParsedDiffFile,
  RemoteEntry,
  StashEntry,
  TagEntry,
  WorkingFileStatus,
  WorktreeEntry,
} from "../shared/types";

export const RECORD_SEP = "\x1e";
export const FIELD_SEP = "\x1f";

export type ParsedStatusV2 = {
  branch: string | null;
  head: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: WorkingFileStatus[];
};

export function parseStatusPorcelainV2(stdout: string): ParsedStatusV2 {
  let branch: string | null = null;
  let head: string | null = null;
  let detached = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: WorkingFileStatus[] = [];

  const tokens = stdout.split("\0");
  let idx = 0;

  while (idx < tokens.length) {
    const line = tokens[idx] ?? "";
    idx += 1;
    if (!line) continue;

    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length).trim();
      head = oid === "(initial)" ? null : oid;
      continue;
    }
    if (line.startsWith("# branch.head ")) {
      const name = line.slice("# branch.head ".length).trim();
      if (name === "(detached)") {
        detached = true;
        branch = null;
      } else {
        detached = false;
        branch = name;
      }
      continue;
    }
    if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim() || null;
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match) {
        ahead = Number(match[1] ?? 0);
        behind = Number(match[2] ?? 0);
      }
      continue;
    }

    if (line.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI path
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      const filePath = parts.slice(8).join(" ");
      const indexStatus = xy[0] ?? ".";
      const worktreeStatus = xy[1] ?? ".";
      files.push({
        path: filePath,
        indexStatus,
        worktreeStatus,
        staged: indexStatus !== ".",
        unstaged: worktreeStatus !== ".",
        untracked: false,
        conflicted: false,
      });
      continue;
    }

    if (line.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore path\0origPath
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      const filePath = parts.slice(9).join(" ");
      const origPath = tokens[idx] ?? undefined;
      idx += 1;
      const indexStatus = xy[0] ?? ".";
      const worktreeStatus = xy[1] ?? ".";
      files.push({
        path: filePath,
        origPath,
        indexStatus,
        worktreeStatus,
        staged: indexStatus !== ".",
        unstaged: worktreeStatus !== ".",
        untracked: false,
        conflicted: false,
      });
      continue;
    }

    if (line.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const parts = line.split(" ");
      const xy = parts[1] ?? "UU";
      const filePath = parts.slice(10).join(" ");
      files.push({
        path: filePath,
        indexStatus: xy[0] ?? "U",
        worktreeStatus: xy[1] ?? "U",
        staged: false,
        unstaged: true,
        untracked: false,
        conflicted: true,
      });
      continue;
    }

    if (line.startsWith("? ")) {
      const filePath = line.slice(2);
      files.push({
        path: filePath,
        indexStatus: "?",
        worktreeStatus: "?",
        staged: false,
        unstaged: true,
        untracked: true,
        conflicted: false,
      });
    }
  }

  return { branch, head, detached, upstream, ahead, behind, files };
}

export type RawLogCommit = {
  sha: string;
  parents: string[];
  subject: string;
  authorName: string;
  authorEmail: string;
  authorTimestamp: number;
  committerName: string;
  committerEmail: string;
  committerTimestamp: number;
  decorations: string;
};

export function parseDecorations(raw: string): GitRefBadge[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const badges: GitRefBadge[] = [];

  for (const part of trimmed.split(",")) {
    const token = part.trim();
    if (!token) continue;

    if (token.startsWith("HEAD -> ")) {
      const target = token.slice("HEAD -> ".length).trim();
      const shortName = target.replace(/^refs\/heads\//, "");
      badges.push({
        name: shortName,
        fullName: target,
        kind: "head",
        isHead: true,
      });
      continue;
    }
    if (token === "HEAD") {
      badges.push({
        name: "HEAD",
        fullName: "HEAD",
        kind: "head",
        isHead: true,
      });
      continue;
    }
    if (token.startsWith("tag: ")) {
      const tagFull = token.slice("tag: ".length).trim();
      const shortName = tagFull.replace(/^refs\/tags\//, "");
      badges.push({
        name: shortName,
        fullName: tagFull,
        kind: "tag",
      });
      continue;
    }
    if (token.startsWith("refs/remotes/")) {
      const shortName = token.slice("refs/remotes/".length);
      if (shortName.endsWith("/HEAD")) continue;
      badges.push({
        name: shortName,
        fullName: token,
        kind: "remote",
      });
      continue;
    }
    if (token.startsWith("refs/heads/")) {
      badges.push({
        name: token.slice("refs/heads/".length),
        fullName: token,
        kind: "local",
      });
      continue;
    }
    if (token === "refs/stash" || token.startsWith("refs/stash")) {
      badges.push({
        name: "stash",
        fullName: token,
        kind: "stash",
      });
      continue;
    }
    badges.push({
      name: token,
      fullName: token,
      kind: token.includes("/") ? "remote" : "local",
    });
  }

  return badges;
}

export function parseLogRecords(stdout: string): RawLogCommit[] {
  const commits: RawLogCommit[] = [];
  for (const chunk of stdout.split(RECORD_SEP)) {
    const cleaned = chunk.replace(/^\r?\n/, "");
    if (!cleaned.trim()) continue;
    const parts = cleaned.split(FIELD_SEP);
    if (parts.length < 9) continue;
    const sha = (parts[0] ?? "").trim();
    if (!sha) continue;
    const parentStr = (parts[1] ?? "").trim();
    const parents = parentStr ? parentStr.split(/\s+/).filter(Boolean) : [];
    commits.push({
      sha,
      parents,
      authorName: parts[2] ?? "",
      authorEmail: parts[3] ?? "",
      authorTimestamp: Number(parts[4] ?? 0) || 0,
      committerName: parts[5] ?? "",
      committerEmail: parts[6] ?? "",
      committerTimestamp: Number(parts[7] ?? 0) || 0,
      decorations: parts[8] ?? "",
      subject: (parts[9] ?? "").trim(),
    });
  }
  return commits;
}

/**
 * Deterministic topological swimlane layout for SVG Commit Graph rendering.
 * Tracks expected parent SHA slots per lane and records incoming/outgoing lane transitions.
 */
export function computeGraphLanes(
  commits: RawLogCommit[],
  options: {
    headSha?: string | null;
    unpublishedShas?: Set<string> | null;
  } = {},
): { rows: GraphCommitRow[]; totalLanes: number } {
  type LaneSlot = { sha: string; colorIndex: number } | null;
  const lanes: LaneSlot[] = [];
  let nextColor = 0;
  let maxLanes = 1;

  const allocColor = () => {
    const c = nextColor % 6;
    nextColor += 1;
    return c;
  };

  const findEmptyLane = () => {
    const idx = lanes.findIndex((s) => s === null);
    return idx === -1 ? lanes.length : idx;
  };

  const rows: GraphCommitRow[] = [];

  for (const commit of commits) {
    const incomingSegments: GraphLaneSegment[] = [];
    const outgoingSegments: GraphLaneSegment[] = [];

    // Find all existing lanes expecting this commit SHA.
    const matchingIndices: number[] = [];
    for (let i = 0; i < lanes.length; i += 1) {
      if (lanes[i]?.sha === commit.sha) {
        matchingIndices.push(i);
      }
    }

    let commitLane: number;
    let commitColor: number;

    if (matchingIndices.length > 0) {
      commitLane = matchingIndices[0] ?? 0;
      commitColor = lanes[commitLane]?.colorIndex ?? allocColor();
      for (const idx of matchingIndices) {
        incomingSegments.push({
          fromLane: idx,
          toLane: commitLane,
          colorIndex: lanes[idx]?.colorIndex ?? commitColor,
        });
        if (idx !== commitLane) {
          lanes[idx] = null;
        }
      }
    } else {
      commitLane = findEmptyLane();
      commitColor = allocColor();
      lanes[commitLane] = { sha: commit.sha, colorIndex: commitColor };
    }

    // Active pass-through lanes before advancing this commit to its parents.
    const activeLanes: Array<{ lane: number; colorIndex: number }> = [];
    for (let i = 0; i < lanes.length; i += 1) {
      const slot = lanes[i];
      if (slot && i !== commitLane) {
        activeLanes.push({ lane: i, colorIndex: slot.colorIndex });
      }
    }

    // Advance commitLane to its parent(s).
    if (commit.parents.length === 0) {
      lanes[commitLane] = null;
    } else {
      const firstParent = commit.parents[0] ?? "";
      const existingFirstIdx = lanes.findIndex(
        (s, i) => i !== commitLane && s?.sha === firstParent,
      );
      if (existingFirstIdx !== -1) {
        outgoingSegments.push({
          fromLane: commitLane,
          toLane: existingFirstIdx,
          colorIndex: commitColor,
        });
        lanes[commitLane] = null;
      } else {
        lanes[commitLane] = { sha: firstParent, colorIndex: commitColor };
        outgoingSegments.push({
          fromLane: commitLane,
          toLane: commitLane,
          colorIndex: commitColor,
        });
      }

      // Secondary parents (merge commits) branch out to their own or existing lane.
      for (let pIdx = 1; pIdx < commit.parents.length; pIdx += 1) {
        const parentSha = commit.parents[pIdx] ?? "";
        const existingParentLane = lanes.findIndex((s) => s?.sha === parentSha);
        if (existingParentLane !== -1) {
          outgoingSegments.push({
            fromLane: commitLane,
            toLane: existingParentLane,
            colorIndex: lanes[existingParentLane]?.colorIndex ?? allocColor(),
          });
        } else {
          const newLane = findEmptyLane();
          const branchColor = allocColor();
          lanes[newLane] = { sha: parentSha, colorIndex: branchColor };
          outgoingSegments.push({
            fromLane: commitLane,
            toLane: newLane,
            colorIndex: branchColor,
          });
        }
      }
    }

    // Trim trailing null slots to keep lane count compact.
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }

    const rowLaneSpan = Math.max(
      commitLane + 1,
      lanes.length,
      ...activeLanes.map((l) => l.lane + 1),
      ...incomingSegments.map((s) => Math.max(s.fromLane, s.toLane) + 1),
      ...outgoingSegments.map((s) => Math.max(s.fromLane, s.toLane) + 1),
    );
    if (rowLaneSpan > maxLanes) maxLanes = rowLaneSpan;

    const refs = parseDecorations(commit.decorations);
    const isHead =
      (options.headSha != null && commit.sha === options.headSha) ||
      refs.some((r) => r.isHead);

    rows.push({
      sha: commit.sha,
      shortSha: commit.sha.slice(0, 7),
      parents: commit.parents,
      subject: commit.subject,
      authorName: commit.authorName,
      authorEmail: commit.authorEmail,
      authorTimestamp: commit.authorTimestamp,
      committerName: commit.committerName,
      committerEmail: commit.committerEmail,
      committerTimestamp: commit.committerTimestamp,
      refs,
      lane: commitLane,
      colorIndex: commitColor,
      activeLanes,
      incomingSegments,
      outgoingSegments,
      isHead,
      isPushed: options.unpublishedShas
        ? !options.unpublishedShas.has(commit.sha)
        : null,
    });
  }

  return { rows, totalLanes: maxLanes };
}

export function parseUnifiedDiff(diffText: string): ParsedDiffFile[] {
  const files: ParsedDiffFile[] = [];
  let currentFile: ParsedDiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const lines = diffText.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentFile = {
        oldPath: m?.[1] ?? "",
        newPath: m?.[2] ?? "",
        status: "M",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      currentHunk = null;
      files.push(currentFile);
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith("new file mode")) {
      currentFile.status = "A";
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      currentFile.status = "D";
      continue;
    }
    if (line.startsWith("rename from ")) {
      currentFile.status = "R";
      currentFile.oldPath = line.slice("rename from ".length);
      continue;
    }
    if (line.startsWith("rename to ")) {
      currentFile.status = "R";
      currentFile.newPath = line.slice("rename to ".length);
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      currentFile.binary = true;
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(
      line,
    );
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1] ?? 0);
      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3] ?? 0);
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      oldLine = oldStart;
      newLine = newStart;
      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;

    if (line.startsWith("+")) {
      const entry: DiffLine = {
        kind: "add",
        oldLineNumber: null,
        newLineNumber: newLine,
        content: line.slice(1),
      };
      newLine += 1;
      currentFile.additions += 1;
      currentHunk.lines.push(entry);
    } else if (line.startsWith("-")) {
      const entry: DiffLine = {
        kind: "del",
        oldLineNumber: oldLine,
        newLineNumber: null,
        content: line.slice(1),
      };
      oldLine += 1;
      currentFile.deletions += 1;
      currentHunk.lines.push(entry);
    } else if (line.startsWith(" ")) {
      const entry: DiffLine = {
        kind: "context",
        oldLineNumber: oldLine,
        newLineNumber: newLine,
        content: line.slice(1),
      };
      oldLine += 1;
      newLine += 1;
      currentHunk.lines.push(entry);
    } else if (line.startsWith("\\ No newline")) {
      currentHunk.lines.push({
        kind: "meta",
        oldLineNumber: null,
        newLineNumber: null,
        content: line,
      });
    }
  }

  return files;
}

export function parseBlamePorcelain(
  stdout: string,
  repoPath: string,
  filePath: string,
  ref: string | null,
  truncated: boolean,
): BlameResponse {
  type CommitMeta = {
    sha: string;
    authorName: string;
    authorEmail: string;
    authorTimestamp: number;
    summary: string;
    filename: string;
    previousSha: string | null;
    previousFilename: string | null;
  };

  const commitCache = new Map<string, CommitMeta>();
  const lines: BlameLineEntry[] = [];
  const rawLines = stdout.split(/\r?\n/);

  let activeSha = "";
  let activeOrigLine = 0;
  let activeFinalLine = 0;
  let activeMeta: CommitMeta | null = null;

  for (const raw of rawLines) {
    if (!activeSha) {
      const header = /^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/.exec(raw);
      if (header) {
        activeSha = header[1] ?? "";
        activeOrigLine = Number(header[2] ?? 0);
        activeFinalLine = Number(header[3] ?? 0);
        activeMeta = commitCache.get(activeSha) ?? {
          sha: activeSha,
          authorName: "",
          authorEmail: "",
          authorTimestamp: 0,
          summary: "",
          filename: filePath,
          previousSha: null,
          previousFilename: null,
        };
        commitCache.set(activeSha, activeMeta);
      }
      continue;
    }

    if (raw.startsWith("\t")) {
      const meta = activeMeta!;
      const uncommitted = /^0+$/.test(meta.sha);
      lines.push({
        lineNumber: activeFinalLine,
        origLineNumber: activeOrigLine,
        sha: meta.sha,
        shortSha: uncommitted ? "0000000" : meta.sha.slice(0, 7),
        authorName: uncommitted ? "Not Committed Yet" : meta.authorName,
        authorEmail: meta.authorEmail,
        authorTimestamp: meta.authorTimestamp,
        summary: uncommitted ? "Uncommitted changes" : meta.summary,
        filename: meta.filename || filePath,
        previousSha: meta.previousSha,
        previousFilename: meta.previousFilename,
        uncommitted,
        content: raw.slice(1),
      });
      activeSha = "";
      activeMeta = null;
      continue;
    }

    if (!activeMeta) continue;
    if (raw.startsWith("author ")) {
      activeMeta.authorName = raw.slice("author ".length);
    } else if (raw.startsWith("author-mail ")) {
      activeMeta.authorEmail = raw
        .slice("author-mail ".length)
        .replace(/^<|>$/g, "");
    } else if (raw.startsWith("author-time ")) {
      activeMeta.authorTimestamp =
        Number(raw.slice("author-time ".length)) || 0;
    } else if (raw.startsWith("summary ")) {
      activeMeta.summary = raw.slice("summary ".length);
    } else if (raw.startsWith("filename ")) {
      activeMeta.filename = raw.slice("filename ".length);
    } else if (raw.startsWith("previous ")) {
      const rest = raw.slice("previous ".length);
      const sp = rest.indexOf(" ");
      if (sp > 0) {
        activeMeta.previousSha = rest.slice(0, sp);
        activeMeta.previousFilename = rest.slice(sp + 1);
      }
    }
  }

  let minTimestamp = Number.POSITIVE_INFINITY;
  let maxTimestamp = 0;
  const authorMap = new Map<
    string,
    { name: string; email: string; lineCount: number; lastTimestamp: number }
  >();
  let latestCommit: BlameResponse["latestCommit"] = null;

  for (const entry of lines) {
    if (!entry.uncommitted && entry.authorTimestamp > 0) {
      if (entry.authorTimestamp < minTimestamp) {
        minTimestamp = entry.authorTimestamp;
      }
      if (entry.authorTimestamp > maxTimestamp) {
        maxTimestamp = entry.authorTimestamp;
        latestCommit = {
          sha: entry.sha,
          shortSha: entry.shortSha,
          authorName: entry.authorName,
          authorTimestamp: entry.authorTimestamp,
          summary: entry.summary,
        };
      }
    }
    const key = `${entry.authorName}<${entry.authorEmail}>`;
    const existing = authorMap.get(key);
    if (existing) {
      existing.lineCount += 1;
      if (entry.authorTimestamp > existing.lastTimestamp) {
        existing.lastTimestamp = entry.authorTimestamp;
      }
    } else {
      authorMap.set(key, {
        name: entry.authorName,
        email: entry.authorEmail,
        lineCount: 1,
        lastTimestamp: entry.authorTimestamp,
      });
    }
  }

  if (!Number.isFinite(minTimestamp)) {
    minTimestamp = maxTimestamp;
  }

  const authors = [...authorMap.values()].sort(
    (a, b) => b.lineCount - a.lineCount || b.lastTimestamp - a.lastTimestamp,
  );

  return {
    repoPath,
    path: filePath,
    ref,
    lines,
    minTimestamp,
    maxTimestamp,
    authors,
    latestCommit,
    truncated,
  };
}

export function resolveRemoteWebInfo(url: string): {
  provider: RemoteEntry["provider"];
  webUrl: string | null;
} {
  const trimmed = url.trim();
  if (!trimmed) return { provider: "generic", webUrl: null };

  let host = "";
  let repoPath = "";

  // ssh: git@github.com:org/repo.git
  const scpMatch = /^(?:[^@]+@)?([^:/]+):(.+?)(?:\.git)?\/?$/.exec(trimmed);
  if (scpMatch && !trimmed.includes("://")) {
    host = scpMatch[1] ?? "";
    repoPath = scpMatch[2] ?? "";
  } else {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      repoPath = parsed.pathname.replace(/^\/+/, "").replace(/\.git$/, "");
    } catch {
      return { provider: "generic", webUrl: null };
    }
  }

  if (!host || !repoPath) return { provider: "generic", webUrl: null };

  const lowerHost = host.toLowerCase();
  let provider: RemoteEntry["provider"] = "generic";
  if (lowerHost.includes("github")) provider = "github";
  else if (lowerHost.includes("gitlab")) provider = "gitlab";
  else if (lowerHost.includes("bitbucket")) provider = "bitbucket";
  else if (
    lowerHost.includes("dev.azure.com") ||
    lowerHost.includes("visualstudio.com")
  ) {
    provider = "azure-devops";
  }

  return {
    provider,
    webUrl: `https://${host}/${repoPath}`,
  };
}

export function buildRemoteCommitUrl(
  remote: RemoteEntry | undefined,
  sha: string,
): string | null {
  if (!remote?.webUrl) return null;
  if (remote.provider === "gitlab") return `${remote.webUrl}/-/commit/${sha}`;
  if (remote.provider === "bitbucket") return `${remote.webUrl}/commits/${sha}`;
  return `${remote.webUrl}/commit/${sha}`;
}

export function parseRemotesOutput(stdout: string): RemoteEntry[] {
  const map = new Map<string, { fetchUrl: string; pushUrl: string }>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!m) continue;
    const name = m[1] ?? "";
    const url = m[2] ?? "";
    const kind = m[3];
    const current = map.get(name) ?? { fetchUrl: "", pushUrl: "" };
    if (kind === "fetch") current.fetchUrl = url;
    else current.pushUrl = url;
    map.set(name, current);
  }
  const result: RemoteEntry[] = [];
  for (const [name, urls] of map.entries()) {
    const primary = urls.fetchUrl || urls.pushUrl;
    const info = resolveRemoteWebInfo(primary);
    result.push({
      name,
      fetchUrl: urls.fetchUrl || primary,
      pushUrl: urls.pushUrl || primary,
      provider: info.provider,
      webUrl: info.webUrl,
    });
  }
  return result.sort((a, b) =>
    a.name === "origin"
      ? -1
      : b.name === "origin"
        ? 1
        : a.name.localeCompare(b.name),
  );
}

export function parseBranchesOutput(stdout: string): BranchEntry[] {
  const branches: BranchEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(FIELD_SEP);
    if (parts.length < 8) continue;
    const headMarker = (parts[0] ?? "").trim();
    const fullName = (parts[1] ?? "").trim();
    const name = (parts[2] ?? "").trim();
    const sha = (parts[3] ?? "").trim();
    const upstream = (parts[4] ?? "").trim() || null;
    const track = (parts[5] ?? "").trim();
    const timestamp = Number(parts[6] ?? 0) || 0;
    const authorName = (parts[7] ?? "").trim();
    const subject = (parts[8] ?? "").trim();

    if (fullName.endsWith("/HEAD")) continue;

    let ahead = 0;
    let behind = 0;
    const aheadMatch = /ahead (\d+)/.exec(track);
    const behindMatch = /behind (\d+)/.exec(track);
    if (aheadMatch) ahead = Number(aheadMatch[1] ?? 0);
    if (behindMatch) behind = Number(behindMatch[1] ?? 0);

    branches.push({
      name,
      fullName,
      isRemote: fullName.startsWith("refs/remotes/"),
      isCurrent: headMarker === "*",
      sha,
      upstream,
      ahead,
      behind,
      lastCommitTimestamp: timestamp,
      lastCommitSubject: subject,
      authorName,
    });
  }
  return branches;
}

export function parseTagsOutput(stdout: string): TagEntry[] {
  const tags: TagEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(FIELD_SEP);
    if (parts.length < 6) continue;
    const name = (parts[0] ?? "").trim();
    const objectType = (parts[1] ?? "").trim();
    const sha = (parts[2] ?? "").trim();
    const derefSha = (parts[3] ?? "").trim();
    const timestamp = Number(parts[4] ?? 0) || 0;
    const taggerName = (parts[5] ?? "").trim() || null;
    const message = (parts[6] ?? "").trim();
    tags.push({
      name,
      sha,
      targetSha: derefSha || sha,
      annotated: objectType === "tag",
      message,
      taggerName,
      timestamp,
    });
  }
  return tags;
}

export function parseStashesOutput(stdout: string): StashEntry[] {
  const stashes: StashEntry[] = [];
  let idx = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(FIELD_SEP);
    if (parts.length < 4) continue;
    const ref = (parts[0] ?? `stash@{${idx}}`).trim();
    const sha = (parts[1] ?? "").trim();
    const timestamp = Number(parts[2] ?? 0) || 0;
    const subject = (parts[3] ?? "").trim();
    const branchMatch = /^(?:WIP on|On)\s+([^:]+):\s*(.*)$/.exec(subject);
    const idxMatch = /stash@\{(\d+)\}/.exec(ref);
    stashes.push({
      ref,
      index: idxMatch ? Number(idxMatch[1]) : idx,
      sha,
      branch: branchMatch?.[1] ?? null,
      message: branchMatch?.[2] || subject,
      timestamp,
    });
    idx += 1;
  }
  return stashes;
}

export function parseWorktreesPorcelain(stdout: string): WorktreeEntry[] {
  const worktrees: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  const flush = () => {
    if (current) {
      worktrees.push(current);
      current = null;
    }
  };
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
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
        locked: false,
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
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    }
  }
  flush();
  return worktrees;
}

export function parseContributorsOutput(stdout: string): ContributorEntry[] {
  const list: ContributorEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s+<([^>]+)>\s*$/.exec(line);
    if (!m) continue;
    list.push({
      commits: Number(m[1] ?? 0),
      name: (m[2] ?? "").trim(),
      email: (m[3] ?? "").trim(),
    });
  }
  return list;
}

export type ParsedGitIdentity = {
  name: string;
  email: string;
  timestamp: number;
  timezone: string;
};

export type ParsedRawCommitObject = {
  tree: string;
  parents: string[];
  author: ParsedGitIdentity;
  committer: ParsedGitIdentity;
  encoding?: string;
  hadSignature: boolean;
  extraHeaders: string[];
  message: string;
};

export function parseGitIdentityLine(value: string): ParsedGitIdentity {
  const m = /^(.*?)\s*<([^>]*)>\s+(\d+)\s+([+-]\d{4})$/.exec(value.trim());
  if (!m) {
    return {
      name: value.trim() || "Unknown",
      email: "",
      timestamp: Math.floor(Date.now() / 1000),
      timezone: "+0000",
    };
  }
  return {
    name: (m[1] ?? "").trim(),
    email: (m[2] ?? "").trim(),
    timestamp: Number(m[3] ?? 0) || 0,
    timezone: m[4] ?? "+0000",
  };
}

export function formatGitIdentityLine(id: ParsedGitIdentity): string {
  const safeName = id.name.replace(/[\r\n<>]/g, "").trim() || "Unknown";
  const safeEmail = id.email.replace(/[\r\n<>]/g, "").trim();
  const safeTs = Math.max(0, Math.floor(id.timestamp));
  const safeTz = /^[+-]\d{4}$/.test(id.timezone) ? id.timezone : "+0000";
  return `${safeName} <${safeEmail}> ${safeTs} ${safeTz}`;
}

/**
 * Parse raw `git cat-file -p <sha>` commit object text into structured headers + message.
 */
export function parseRawCommitObject(raw: string): ParsedRawCommitObject {
  const normalized = raw.replace(/\r\n/g, "\n");
  const sepIdx = normalized.indexOf("\n\n");
  const headerBlock = sepIdx === -1 ? normalized : normalized.slice(0, sepIdx);
  const message = sepIdx === -1 ? "" : normalized.slice(sepIdx + 2);

  let tree = "";
  const parents: string[] = [];
  let author: ParsedGitIdentity = {
    name: "Unknown",
    email: "",
    timestamp: Math.floor(Date.now() / 1000),
    timezone: "+0000",
  };
  let committer: ParsedGitIdentity = { ...author };
  let encoding: string | undefined;
  let hadSignature = false;
  const extraHeaders: string[] = [];

  const headerLines = headerBlock.split("\n");
  let skippingMultilineSig = false;

  for (const line of headerLines) {
    if (skippingMultilineSig) {
      if (line.startsWith(" ")) {
        continue;
      }
      skippingMultilineSig = false;
    }

    if (line.startsWith("gpgsig ") || line.startsWith("gpgsig-sha256 ")) {
      hadSignature = true;
      skippingMultilineSig = true;
      continue;
    }
    if (line.startsWith("tree ")) {
      tree = line.slice("tree ".length).trim();
    } else if (line.startsWith("parent ")) {
      parents.push(line.slice("parent ".length).trim());
    } else if (line.startsWith("author ")) {
      author = parseGitIdentityLine(line.slice("author ".length));
    } else if (line.startsWith("committer ")) {
      committer = parseGitIdentityLine(line.slice("committer ".length));
    } else if (line.startsWith("encoding ")) {
      encoding = line.slice("encoding ".length).trim();
    } else if (line.trim().length > 0) {
      extraHeaders.push(line);
    }
  }

  return {
    tree,
    parents,
    author,
    committer,
    encoding,
    hadSignature,
    extraHeaders,
    message,
  };
}

/**
 * Serialize a commit object ready for `git hash-object -t commit -w <file>`.
 * Always omits stale `gpgsig` headers because rewritten commit bytes invalidate signatures.
 */
export function serializeRawCommitObject(commit: {
  tree: string;
  parents: string[];
  author: ParsedGitIdentity;
  committer: ParsedGitIdentity;
  encoding?: string;
  extraHeaders?: string[];
  message: string;
}): string {
  const lines: string[] = [`tree ${commit.tree}`];
  for (const parent of commit.parents) {
    lines.push(`parent ${parent}`);
  }
  lines.push(`author ${formatGitIdentityLine(commit.author)}`);
  lines.push(`committer ${formatGitIdentityLine(commit.committer)}`);
  if (commit.encoding) {
    lines.push(`encoding ${commit.encoding}`);
  }
  if (commit.extraHeaders) {
    for (const h of commit.extraHeaders) {
      lines.push(h);
    }
  }
  const msg = commit.message.endsWith("\n")
    ? commit.message
    : `${commit.message}\n`;
  return `${lines.join("\n")}\n\n${msg}`;
}

export function parseDateInputToGitTimestamp(
  raw: string,
  fallbackTimezone = "+0000",
): { timestamp: number; timezone: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Unix seconds (with optional timezone)
  const unixMatch = /^(\d{9,12})(?:\s+([+-]\d{4}))?$/.exec(trimmed);
  if (unixMatch) {
    return {
      timestamp: Number(unixMatch[1]),
      timezone: unixMatch[2] ?? fallbackTimezone,
    };
  }

  // Extract explicit timezone offset if present in ISO string (e.g. +08:00 or +0800 or Z)
  let timezone = fallbackTimezone;
  const tzColon = /([+-])(\d{2}):(\d{2})$/.exec(trimmed);
  const tzCompact = /([+-]\d{4})$/.exec(trimmed);
  if (tzColon) {
    timezone = `${tzColon[1]}${tzColon[2]}${tzColon[3]}`;
  } else if (tzCompact) {
    timezone = tzCompact[1] ?? fallbackTimezone;
  } else if (trimmed.endsWith("Z") || trimmed.endsWith("z")) {
    timezone = "+0000";
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) return null;
  return {
    timestamp: Math.floor(parsedMs / 1000),
    timezone,
  };
}
