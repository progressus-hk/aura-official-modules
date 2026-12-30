export type WorkspaceRepoDiscoveryItem = {
  repoPath: string;
  name: string;
  isWorktreeOrSubmodule: boolean;
  branch: string | null;
  head: string | null;
  dirtyCount: number;
};

export type WorkspaceDirEntry = {
  name: string;
  path: string;
  kind: "directory" | "file" | string;
  hasGitMarker?: boolean;
};

export type ResolvedGitRootInfo = {
  requestedPath: string;
  isGitRepo: boolean;
  repoPath: string | null;
  scopeSubpath: string | null;
  gitDir: string | null;
  branch: string | null;
  head: string | null;
};

export type WorkingFileStatus = {
  path: string;
  origPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
};

export type PausedOperationKind =
  | "rebase"
  | "merge"
  | "cherry-pick"
  | "revert"
  | "bisect"
  | null;

export type RepoStatusSummary = {
  repoPath: string;
  branch: string | null;
  head: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  pausedOperation: PausedOperationKind;
  files: WorkingFileStatus[];
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  currentUser: {
    name: string | null;
    email: string | null;
  };
};

export type GitRefBadge = {
  name: string;
  fullName: string;
  kind: "head" | "local" | "remote" | "tag" | "stash";
  isHead?: boolean;
};

export type GraphLaneSegment = {
  fromLane: number;
  toLane: number;
  colorIndex: number;
};

export type GraphCommitRow = {
  sha: string;
  shortSha: string;
  parents: string[];
  subject: string;
  authorName: string;
  authorEmail: string;
  authorTimestamp: number;
  committerName: string;
  committerEmail: string;
  committerTimestamp: number;
  refs: GitRefBadge[];
  lane: number;
  colorIndex: number;
  activeLanes: Array<{ lane: number; colorIndex: number }>;
  incomingSegments: GraphLaneSegment[];
  outgoingSegments: GraphLaneSegment[];
  isHead: boolean;
  isPushed: boolean | null;
};

export type GraphResponse = {
  repoPath: string;
  rows: GraphCommitRow[];
  totalLanes: number;
  hasMore: boolean;
  skip: number;
  limit: number;
  truncated: boolean;
  wip: {
    headSha: string | null;
    stagedCount: number;
    unstagedCount: number;
    untrackedCount: number;
    conflictedCount: number;
  };
};

export type CommitChangedFile = {
  path: string;
  origPath?: string;
  status: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
};

export type CommitDetails = {
  sha: string;
  shortSha: string;
  treeSha: string;
  parents: string[];
  subject: string;
  body: string;
  fullMessage: string;
  authorName: string;
  authorEmail: string;
  authorTimestamp: number;
  authorTimezone: string;
  committerName: string;
  committerEmail: string;
  committerTimestamp: number;
  committerTimezone: string;
  signatureStatus: string;
  signatureSigner: string | null;
  refs: GitRefBadge[];
  containingBranches: string[];
  containingTags: string[];
  isPushed: boolean | null;
  files: CommitChangedFile[];
  remoteUrl: string | null;
};

export type DiffLine = {
  kind: "context" | "add" | "del" | "meta";
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
};

export type DiffHunk = {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
};

export type ParsedDiffFile = {
  oldPath: string;
  newPath: string;
  status: string;
  binary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
};

export type BlameLineEntry = {
  lineNumber: number;
  origLineNumber: number;
  sha: string;
  shortSha: string;
  authorName: string;
  authorEmail: string;
  authorTimestamp: number;
  summary: string;
  filename: string;
  previousSha: string | null;
  previousFilename: string | null;
  uncommitted: boolean;
  content: string;
};

export type BlameResponse = {
  repoPath: string;
  path: string;
  ref: string | null;
  lines: BlameLineEntry[];
  minTimestamp: number;
  maxTimestamp: number;
  authors: Array<{
    name: string;
    email: string;
    lineCount: number;
    lastTimestamp: number;
  }>;
  latestCommit: {
    sha: string;
    shortSha: string;
    authorName: string;
    authorTimestamp: number;
    summary: string;
  } | null;
  truncated: boolean;
};

export type BranchEntry = {
  name: string;
  fullName: string;
  isRemote: boolean;
  isCurrent: boolean;
  sha: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  lastCommitTimestamp: number;
  lastCommitSubject: string;
  authorName: string;
};

export type TagEntry = {
  name: string;
  sha: string;
  targetSha: string;
  annotated: boolean;
  message: string;
  taggerName: string | null;
  timestamp: number;
};

export type RemoteEntry = {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  provider: "github" | "gitlab" | "bitbucket" | "azure-devops" | "generic";
  webUrl: string | null;
};

export type StashEntry = {
  ref: string;
  index: number;
  sha: string;
  message: string;
  branch: string | null;
  timestamp: number;
};

export type WorktreeEntry = {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
};

export type ContributorEntry = {
  name: string;
  email: string;
  commits: number;
};

export type HistoryRewriteCheckpoint = {
  id: string;
  repoPath: string;
  branch: string | null;
  operation: "reword" | "edit_identity" | "squash";
  previousHeadSha: string;
  newHeadSha: string;
  timestamp: number;
  description: string;
  affectedShas: string[];
};

export type HistoryRewriteResult = {
  ok: true;
  repoPath: string;
  branch: string | null;
  previousHeadSha: string;
  newHeadSha: string;
  rewrittenCount: number;
  strippedSignatures: number;
  wasPushedWarning: boolean;
  checkpoint: HistoryRewriteCheckpoint;
};

export type SourceTracePanel =
  | "graph"
  | "changes"
  | "blame"
  | "refs"
  | "compare";

export type RepoTabState = {
  tabId: string;
  repoPath: string;
  scopeSubpath: string | null;
  label: string;
  pinned?: boolean;
  activePanel: SourceTracePanel;
  selectedCommitSha: string | null;
  selectedFilePath: string | null;
  undoStack: HistoryRewriteCheckpoint[];
};
