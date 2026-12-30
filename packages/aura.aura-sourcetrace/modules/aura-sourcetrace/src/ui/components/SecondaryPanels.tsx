import {
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  Check,
  ExternalLink,
  FileClock,
  Flame,
  FolderGit2,
  GitBranch,
  History,
  Minus,
  PanelRightOpen,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Undo2,
} from "lucide-react";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import type {
  BlameResponse,
  BranchEntry,
  GraphResponse,
  ParsedDiffFile,
  RemoteEntry,
  RepoStatusSummary,
  StashEntry,
  TagEntry,
  WorktreeEntry,
} from "../../shared/types";
import {
  computeHeatmapColor,
  formatRelativeTime,
  type SourceTraceApi,
} from "../api";
import { DiffViewer } from "./CommitInspector";

const BTN_STD: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "5px",
  padding: "5px 9px",
  borderRadius: "6px",
  border: "1px solid var(--aura-border-control)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-strong)",
  fontSize: "11.5px",
  fontWeight: 500,
  cursor: "pointer",
};

const BTN_PRIMARY: React.CSSProperties = {
  ...BTN_STD,
  border: "1px solid var(--aura-control-dark)",
  background: "var(--aura-control-dark)",
  color: "var(--aura-text-on-dark)",
};

const INPUT_STD: React.CSSProperties = {
  width: "100%",
  padding: "6px 9px",
  borderRadius: "7px",
  border: "1px solid var(--aura-border-control)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-primary)",
  fontSize: "12px",
  boxSizing: "border-box",
};

// ============================================================================
// 1. Working Tree & Commit Composer Panel
// ============================================================================

export function WorkingTreePanel({
  api,
  repoPath,
  status,
  selectedAiModel,
  onStatusUpdated,
  onCommitCreated,
  onOpenDiffInPanel,
  onOpenConflictInPanel,
  onConfirmDiscard,
  onToast,
}: {
  api: SourceTraceApi;
  repoPath: string;
  status: RepoStatusSummary | null;
  selectedAiModel?: {
    providerId: string;
    model: string;
    tier?: number | null;
  } | null;
  onStatusUpdated: (s: RepoStatusSummary) => void;
  onCommitCreated: () => void;
  onOpenDiffInPanel?: (filePath: string, staged: boolean) => void;
  onOpenConflictInPanel?: (filePath: string) => void;
  onConfirmDiscard?: (filePath: string) => Promise<boolean>;
  onToast: (title: string, variant?: "default" | "success" | "error") => void;
}) {
  const [message, setMessage] = useState("");
  const [amend, setAmend] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{
    path: string;
    staged: boolean;
  } | null>(null);
  const [diffFiles, setDiffFiles] = useState<ParsedDiffFile[]>([]);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const loadFileDiff = useCallback(
    async (filePath: string, staged: boolean) => {
      setSelectedFile({ path: filePath, staged });
      try {
        const res = await api.getDiff({ repoPath, path: filePath, staged });
        setDiffFiles(res.files);
      } catch {
        setDiffFiles([]);
      }
    },
    [api, repoPath],
  );

  const runStage = async (
    action: "stage" | "unstage" | "stage_all" | "unstage_all" | "discard",
    paths?: string[],
  ) => {
    setErrMsg(null);
    try {
      const next = await api.stageAction({ repoPath, action, paths });
      onStatusUpdated(next);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCommit = async (e: FormEvent) => {
    e.preventDefault();
    if (!message.trim()) return;
    setCommitting(true);
    setErrMsg(null);
    try {
      const res = await api.createCommit({ repoPath, message, amend });
      onStatusUpdated(res.status);
      setMessage("");
      setAmend(false);
      onCommitCreated();
      onToast(`Committed ${res.sha.slice(0, 7)}`, "success");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCommitting(false);
    }
  };

  const handleAiMessage = async () => {
    setGeneratingAi(true);
    setErrMsg(null);
    try {
      const res = await api.generateCommitMessage(repoPath, selectedAiModel);
      setMessage(res.message);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setGeneratingAi(false);
    }
  };

  const handlePausedOp = async (action: "continue" | "skip" | "abort") => {
    setErrMsg(null);
    try {
      const res = await api.historyOp({ repoPath, action });
      onStatusUpdated(res.status);
      onCommitCreated();
      onToast(`Operation ${action} completed`, "success");
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const staged = status?.files.filter((f) => f.staged) ?? [];
  const unstaged =
    status?.files.filter((f) => f.unstaged && !f.untracked && !f.conflicted) ??
    [];
  const untracked = status?.files.filter((f) => f.untracked) ?? [];
  const conflicted = status?.files.filter((f) => f.conflicted) ?? [];

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "340px 1fr",
        height: "100%",
        minHeight: 0,
      }}
    >
      {/* Left: Staging & Commit Composer */}
      <div
        style={{
          borderRight: "1px solid var(--aura-border-default)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {status?.pausedOperation ? (
          <div
            style={{
              padding: "10px 12px",
              background: "var(--aura-warn-surface)",
              borderBottom: "1px solid var(--aura-warn-border)",
              color: "var(--aura-warn-text)",
              fontSize: "12px",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                fontWeight: 600,
              }}
            >
              <AlertTriangle size={14} />
              Paused {status.pausedOperation} in progress
            </div>
            <div style={{ display: "flex", gap: "6px" }}>
              <button
                type="button"
                onClick={() => void handlePausedOp("continue")}
                style={BTN_PRIMARY}
              >
                Continue
              </button>
              <button
                type="button"
                onClick={() => void handlePausedOp("skip")}
                style={BTN_STD}
              >
                Skip
              </button>
              <button
                type="button"
                onClick={() => void handlePausedOp("abort")}
                style={BTN_STD}
              >
                Abort
              </button>
            </div>
          </div>
        ) : null}

        {/* Commit Composer */}
        <form
          onSubmit={(e) => void handleCommit(e)}
          style={{
            padding: "10px 12px",
            borderBottom: "1px solid var(--aura-border-default)",
            background: "var(--aura-surface-sunken)",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          <textarea
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Commit message (subject + optional body)..."
            style={{
              ...INPUT_STD,
              fontFamily: "var(--aura-font-mono)",
              resize: "vertical",
            }}
          />
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "6px",
              flexWrap: "wrap",
            }}
          >
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                fontSize: "11.5px",
                color: "var(--aura-text-secondary)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={amend}
                onChange={(e) => setAmend(e.target.checked)}
              />
              Amend HEAD
            </label>
            <div style={{ display: "flex", gap: "6px" }}>
              <button
                type="button"
                disabled={generatingAi}
                onClick={() => void handleAiMessage()}
                style={BTN_STD}
                title="Generate commit message via Aura AI Model Role"
              >
                <Sparkles size={12} />
                {generatingAi ? "..." : "AI Draft"}
              </button>
              <button
                type="submit"
                disabled={committing || !message.trim()}
                style={BTN_PRIMARY}
              >
                <Check size={12} />
                {committing ? "Committing..." : amend ? "Amend" : "Commit"}
              </button>
            </div>
          </div>
          {errMsg ? (
            <div
              style={{
                fontSize: "11.5px",
                color: "var(--aura-warn-text)",
                background: "var(--aura-warn-surface)",
                padding: "6px 8px",
                borderRadius: "6px",
              }}
            >
              {errMsg}
            </div>
          ) : null}
        </form>

        {/* File Lists */}
        <div
          style={{
            flex: 1,
            overflowY: "auto",
            padding: "8px 10px 96px 10px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginBottom: "8px",
            }}
          >
            <button
              type="button"
              onClick={() => void runStage("stage_all")}
              style={BTN_STD}
            >
              <Plus size={11} /> Stage All
            </button>
            <button
              type="button"
              onClick={() => void runStage("unstage_all")}
              style={BTN_STD}
            >
              <Minus size={11} /> Unstage All
            </button>
          </div>

          {conflicted.length > 0 ? (
            <FileBucket
              title={`Conflicted (${conflicted.length})`}
              files={conflicted}
              onSelect={(p) =>
                onOpenConflictInPanel
                  ? onOpenConflictInPanel(p)
                  : void loadFileDiff(p, false)
              }
              actionLabel={
                onOpenConflictInPanel ? "Resolve in Panel" : "Mark Resolved"
              }
              onAction={(p) =>
                onOpenConflictInPanel
                  ? onOpenConflictInPanel(p)
                  : void runStage("stage", [p])
              }
            />
          ) : null}

          <FileBucket
            title={`Staged Changes (${staged.length})`}
            files={staged}
            onSelect={(p) => void loadFileDiff(p, true)}
            onOpenPanel={
              onOpenDiffInPanel ? (p) => onOpenDiffInPanel(p, true) : undefined
            }
            actionLabel="Unstage"
            onAction={(p) => void runStage("unstage", [p])}
          />

          <FileBucket
            title={`Modified (${unstaged.length})`}
            files={unstaged}
            onSelect={(p) => void loadFileDiff(p, false)}
            onOpenPanel={
              onOpenDiffInPanel ? (p) => onOpenDiffInPanel(p, false) : undefined
            }
            actionLabel="Stage"
            onAction={(p) => void runStage("stage", [p])}
            onDiscard={(p) => {
              void (async () => {
                if (onConfirmDiscard) {
                  const ok = await onConfirmDiscard(p);
                  if (!ok) return;
                }
                await runStage("discard", [p]);
              })();
            }}
          />

          <FileBucket
            title={`Untracked (${untracked.length})`}
            files={untracked}
            onSelect={(p) => void loadFileDiff(p, false)}
            onOpenPanel={
              onOpenDiffInPanel ? (p) => onOpenDiffInPanel(p, false) : undefined
            }
            actionLabel="Stage"
            onAction={(p) => void runStage("stage", [p])}
          />
        </div>
      </div>

      {/* Right: Diff preview */}
      <div style={{ padding: "12px 14px 96px 14px", overflowY: "auto" }}>
        {selectedFile ? (
          <>
            <div
              style={{
                fontSize: "12px",
                fontWeight: 600,
                marginBottom: "8px",
                fontFamily: "var(--aura-font-mono)",
              }}
            >
              {selectedFile.path}{" "}
              <span
                style={{ fontWeight: 400, color: "var(--aura-text-muted)" }}
              >
                ({selectedFile.staged ? "staged" : "working tree"})
              </span>
            </div>
            <DiffViewer
              files={diffFiles}
              selectedFilePath={selectedFile.path}
              onOpenInArtifactPanel={
                onOpenDiffInPanel
                  ? (filePath) =>
                      onOpenDiffInPanel(filePath, selectedFile.staged)
                  : undefined
              }
            />
          </>
        ) : (
          <div
            style={{
              padding: "32px",
              textAlign: "center",
              fontSize: "12px",
              color: "var(--aura-text-muted)",
            }}
          >
            Select any changed file on the left to inspect its diff.
          </div>
        )}
      </div>
    </div>
  );
}

function FileBucket({
  title,
  files,
  onSelect,
  onOpenPanel,
  actionLabel,
  onAction,
  onDiscard,
}: {
  title: string;
  files: RepoStatusSummary["files"];
  onSelect: (path: string) => void;
  onOpenPanel?: (path: string) => void;
  actionLabel: string;
  onAction: (path: string) => void;
  onDiscard?: (path: string) => void;
}) {
  return (
    <div style={{ marginBottom: "12px" }}>
      <div
        style={{
          fontSize: "10.5px",
          fontWeight: 600,
          textTransform: "uppercase",
          letterSpacing: "0.04em",
          color: "var(--aura-text-muted)",
          marginBottom: "4px",
        }}
      >
        {title}
      </div>
      {files.length === 0 ? (
        <div
          style={{
            fontSize: "11.5px",
            color: "var(--aura-text-tertiary)",
            padding: "2px 4px",
          }}
        >
          None
        </div>
      ) : (
        files.map((f) => (
          <div
            key={`${title}-${f.path}`}
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "6px",
              padding: "4px 6px",
              borderRadius: "5px",
              fontSize: "11.5px",
              fontFamily: "var(--aura-font-mono)",
            }}
          >
            <button
              type="button"
              onClick={() => onSelect(f.path)}
              style={{
                border: "none",
                background: "transparent",
                color: "inherit",
                padding: 0,
                cursor: "pointer",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                flex: 1,
                textAlign: "left",
                font: "inherit",
              }}
              title={f.path}
            >
              {f.path}
            </button>
            <div style={{ display: "inline-flex", gap: "4px", flexShrink: 0 }}>
              {onOpenPanel ? (
                <button
                  type="button"
                  title="Open diff in Aura Artifact Panel"
                  aria-label={`Open ${f.path} diff in Artifact Panel`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenPanel(f.path);
                  }}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    border: "none",
                    background: "transparent",
                    color: "var(--aura-text-secondary)",
                    cursor: "pointer",
                    padding: "2px 4px",
                    borderRadius: "4px",
                  }}
                >
                  <PanelRightOpen size={12} />
                </button>
              ) : null}
              {onDiscard ? (
                <button
                  type="button"
                  title="Discard working tree changes"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDiscard(f.path);
                  }}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--aura-text-tertiary)",
                    cursor: "pointer",
                    padding: "2px",
                  }}
                >
                  <Undo2 size={11} />
                </button>
              ) : null}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onAction(f.path);
                }}
                style={{
                  border: "1px solid var(--aura-border-control)",
                  background: "var(--aura-surface-base)",
                  color: "var(--aura-text-secondary)",
                  fontSize: "10.5px",
                  borderRadius: "4px",
                  padding: "1px 6px",
                  cursor: "pointer",
                }}
              >
                {actionLabel}
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

// ============================================================================
// 2. Blame, Heatmap, File History & Line History Panel
// ============================================================================

export function BlameHistoryPanel({
  api,
  repoPath,
  initialFilePath,
  initialRef,
  onSelectCommitInGraph,
}: {
  api: SourceTraceApi;
  repoPath: string;
  initialFilePath: string | null;
  initialRef?: string | null;
  onSelectCommitInGraph: (sha: string) => void;
}) {
  const [files, setFiles] = useState<string[]>([]);
  const [fileFilter, setFileFilter] = useState("");
  const [selectedFile, setSelectedFile] = useState<string | null>(
    initialFilePath,
  );
  const [blameRef, setBlameRef] = useState<string | null>(initialRef ?? null);
  const [subMode, setSubMode] = useState<
    "blame" | "fileHistory" | "lineHistory"
  >("blame");
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [blame, setBlame] = useState<BlameResponse | null>(null);
  const [fileHistory, setFileHistory] = useState<GraphResponse | null>(null);
  const [lineRange, setLineRange] = useState({ start: 1, end: 20 });
  const [lineHistory, setLineHistory] = useState<
    Array<{
      sha: string;
      shortSha: string;
      authorName: string;
      authorTimestamp: number;
      subject: string;
      patch: string;
    }>
  >([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialFilePath) setSelectedFile(initialFilePath);
    if (initialRef !== undefined) setBlameRef(initialRef);
  }, [initialFilePath, initialRef]);

  useEffect(() => {
    void api
      .listFiles(repoPath)
      .then((res) => {
        setFiles(res.files);
        if (!selectedFile && res.files.length > 0) {
          setSelectedFile(res.files[0] ?? null);
        }
      })
      .catch(() => setFiles([]));
  }, [api, repoPath, selectedFile]);

  const loadBlame = useCallback(async () => {
    if (!selectedFile) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getBlame({
        repoPath,
        path: selectedFile,
        ref: blameRef ?? undefined,
        ignoreWhitespace: ignoreWs,
      });
      setBlame(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, repoPath, selectedFile, blameRef, ignoreWs]);

  const loadFileHistory = useCallback(async () => {
    if (!selectedFile) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getFileHistory({
        repoPath,
        path: selectedFile,
        followRenames: true,
      });
      setFileHistory(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, repoPath, selectedFile]);

  const loadLineHistory = useCallback(async () => {
    if (!selectedFile) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getLineHistory({
        repoPath,
        path: selectedFile,
        startLine: lineRange.start,
        endLine: lineRange.end,
      });
      setLineHistory(res.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, repoPath, selectedFile, lineRange]);

  useEffect(() => {
    if (!selectedFile) return;
    if (subMode === "blame") void loadBlame();
    else if (subMode === "fileHistory") void loadFileHistory();
    else void loadLineHistory();
  }, [subMode, selectedFile, loadBlame, loadFileHistory, loadLineHistory]);

  const filteredFiles = fileFilter.trim()
    ? files.filter((f) =>
        f.toLowerCase().includes(fileFilter.trim().toLowerCase()),
      )
    : files;

  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "240px 1fr",
        height: "100%",
        minHeight: 0,
      }}
    >
      {/* Left: Tracked File Picker */}
      <div
        style={{
          borderRight: "1px solid var(--aura-border-default)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          background: "var(--aura-surface-sunken)",
        }}
      >
        <div style={{ padding: "8px" }}>
          <input
            type="text"
            value={fileFilter}
            onChange={(e) => setFileFilter(e.target.value)}
            placeholder="Filter tracked files..."
            style={INPUT_STD}
          />
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: "0 6px 8px" }}>
          {filteredFiles.slice(0, 300).map((f) => {
            const active = f === selectedFile;
            return (
              <button
                key={f}
                type="button"
                onClick={() => {
                  setSelectedFile(f);
                  setBlameRef(null);
                }}
                style={{
                  width: "100%",
                  textAlign: "left",
                  padding: "4px 7px",
                  border: "none",
                  borderRadius: "5px",
                  background: active
                    ? "var(--aura-accent-select-bg)"
                    : "transparent",
                  color: active
                    ? "var(--aura-accent-select-fg)"
                    : "var(--aura-text-secondary)",
                  fontSize: "11.5px",
                  fontFamily: "var(--aura-font-mono)",
                  cursor: "pointer",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  display: "block",
                }}
                title={f}
              >
                {f}
              </button>
            );
          })}
        </div>
      </div>

      {/* Right: Blame / File History / Line History */}
      <div
        style={{ display: "flex", flexDirection: "column", overflow: "hidden" }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            padding: "8px 12px",
            borderBottom: "1px solid var(--aura-border-default)",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "inline-flex", gap: "4px" }}>
            <button
              type="button"
              onClick={() => setSubMode("blame")}
              style={subMode === "blame" ? BTN_PRIMARY : BTN_STD}
            >
              <Flame size={12} /> Blame &amp; Heatmap
            </button>
            <button
              type="button"
              onClick={() => setSubMode("fileHistory")}
              style={subMode === "fileHistory" ? BTN_PRIMARY : BTN_STD}
            >
              <FileClock size={12} /> File History
            </button>
            <button
              type="button"
              onClick={() => setSubMode("lineHistory")}
              style={subMode === "lineHistory" ? BTN_PRIMARY : BTN_STD}
            >
              <History size={12} /> Line History
            </button>
          </div>

          <div
            style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}
          >
            {blameRef ? (
              <button
                type="button"
                onClick={() => setBlameRef(null)}
                style={BTN_STD}
                title="Return to latest revision"
              >
                <RotateCcw size={11} /> Ref: {blameRef.slice(0, 7)} (Reset)
              </button>
            ) : null}
            {subMode === "blame" ? (
              <>
                <label
                  style={{
                    fontSize: "11.5px",
                    display: "inline-flex",
                    gap: "4px",
                    alignItems: "center",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={showHeatmap}
                    onChange={(e) => setShowHeatmap(e.target.checked)}
                  />
                  Heatmap
                </label>
                <label
                  style={{
                    fontSize: "11.5px",
                    display: "inline-flex",
                    gap: "4px",
                    alignItems: "center",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={ignoreWs}
                    onChange={(e) => setIgnoreWs(e.target.checked)}
                  />
                  Ignore -w
                </label>
              </>
            ) : null}
          </div>
        </div>

        {/* Authorship CodeLens Header Bar */}
        {subMode === "blame" && blame?.latestCommit ? (
          <div
            style={{
              padding: "6px 12px",
              background: "var(--aura-surface-sunken)",
              borderBottom: "1px solid var(--aura-border-hairline)",
              fontSize: "11.5px",
              color: "var(--aura-text-secondary)",
              display: "flex",
              justifyContent: "space-between",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <span>
              Latest: <strong>{blame.latestCommit.authorName}</strong> (
              {formatRelativeTime(blame.latestCommit.authorTimestamp)}) —{" "}
              {blame.latestCommit.summary}
            </span>
            <span>
              {blame.authors.length} author
              {blame.authors.length === 1 ? "" : "s"} (top:{" "}
              {blame.authors[0]?.name})
            </span>
          </div>
        ) : null}

        {error ? (
          <div
            style={{
              margin: "10px 12px",
              padding: "8px 10px",
              borderRadius: "7px",
              background: "var(--aura-warn-surface)",
              color: "var(--aura-warn-text)",
              fontSize: "12px",
            }}
          >
            {error}
          </div>
        ) : null}

        <div style={{ flex: 1, overflow: "auto" }}>
          {loading ? (
            <div
              style={{
                padding: "20px",
                fontSize: "12px",
                color: "var(--aura-text-muted)",
              }}
            >
              Loading...
            </div>
          ) : subMode === "blame" && blame ? (
            <div
              style={{
                fontFamily: "var(--aura-font-mono)",
                fontSize: "11.5px",
              }}
            >
              {blame.lines.map((line, idx) => {
                const prev = blame.lines[idx - 1];
                const sameAsPrev = prev && prev.sha === line.sha;
                const heat = showHeatmap
                  ? computeHeatmapColor(
                      line.authorTimestamp,
                      blame.minTimestamp,
                      blame.maxTimestamp,
                    )
                  : "transparent";

                return (
                  <div
                    key={line.lineNumber}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "230px 4px 40px 1fr",
                      borderBottom: sameAsPrev
                        ? "none"
                        : "1px solid var(--aura-border-hairline)",
                      lineHeight: 1.5,
                    }}
                  >
                    <div
                      style={{
                        padding: "0 8px",
                        background: "var(--aura-surface-sunken)",
                        color: "var(--aura-text-secondary)",
                        fontSize: "10.5px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "6px",
                        overflow: "hidden",
                      }}
                    >
                      {!sameAsPrev ? (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              !line.uncommitted &&
                              onSelectCommitInGraph(line.sha)
                            }
                            style={{
                              border: "none",
                              background: "transparent",
                              color: "var(--aura-text-strong)",
                              fontSize: "10.5px",
                              cursor: line.uncommitted ? "default" : "pointer",
                              padding: 0,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                              textAlign: "left",
                            }}
                            title={`${line.shortSha} · ${line.authorName}: ${line.summary}`}
                          >
                            {line.shortSha} {line.authorName}
                          </button>
                          <div
                            style={{
                              display: "inline-flex",
                              gap: "4px",
                              flexShrink: 0,
                            }}
                          >
                            <span
                              style={{ color: "var(--aura-text-tertiary)" }}
                            >
                              {formatRelativeTime(line.authorTimestamp)}
                            </span>
                            {line.previousSha ? (
                              <button
                                type="button"
                                title="Blame prior to this change"
                                onClick={() => setBlameRef(line.previousSha)}
                                style={{
                                  border: "none",
                                  background: "transparent",
                                  color: "var(--aura-accent-select-fg)",
                                  cursor: "pointer",
                                  padding: 0,
                                  fontSize: "10px",
                                }}
                              >
                                prior
                              </button>
                            ) : null}
                          </div>
                        </>
                      ) : null}
                    </div>
                    <div style={{ background: heat }} />
                    <div
                      style={{
                        padding: "0 6px",
                        textAlign: "right",
                        color: "var(--aura-text-tertiary)",
                        userSelect: "none",
                      }}
                    >
                      {line.lineNumber}
                    </div>
                    <div style={{ padding: "0 8px", whiteSpace: "pre" }}>
                      {line.content}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : subMode === "fileHistory" && fileHistory ? (
            <div style={{ padding: "8px 12px" }}>
              {fileHistory.rows.map((row) => (
                <button
                  key={row.sha}
                  type="button"
                  onClick={() => onSelectCommitInGraph(row.sha)}
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    padding: "7px 8px",
                    borderBottom: "1px solid var(--aura-border-hairline)",
                    cursor: "pointer",
                    fontSize: "12px",
                    textAlign: "left",
                  }}
                >
                  <div style={{ display: "flex", gap: "8px", minWidth: 0 }}>
                    <code
                      style={{
                        fontFamily: "var(--aura-font-mono)",
                        color: "var(--aura-text-muted)",
                      }}
                    >
                      {row.shortSha}
                    </code>
                    <span
                      style={{
                        fontWeight: 500,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {row.subject}
                    </span>
                  </div>
                  <span
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted)",
                      flexShrink: 0,
                    }}
                  >
                    {row.authorName} · {formatRelativeTime(row.authorTimestamp)}
                  </span>
                </button>
              ))}
            </div>
          ) : subMode === "lineHistory" ? (
            <div
              style={{
                padding: "10px 12px",
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              }}
            >
              <div
                style={{ display: "flex", gap: "8px", alignItems: "center" }}
              >
                <span style={{ fontSize: "12px" }}>Lines:</span>
                <input
                  type="number"
                  min={1}
                  value={lineRange.start}
                  onChange={(e) =>
                    setLineRange((r) => ({
                      ...r,
                      start: Math.max(1, Number(e.target.value)),
                    }))
                  }
                  style={{ ...INPUT_STD, width: "76px" }}
                />
                <span>to</span>
                <input
                  type="number"
                  min={1}
                  value={lineRange.end}
                  onChange={(e) =>
                    setLineRange((r) => ({
                      ...r,
                      end: Math.max(1, Number(e.target.value)),
                    }))
                  }
                  style={{ ...INPUT_STD, width: "76px" }}
                />
                <button
                  type="button"
                  onClick={() => void loadLineHistory()}
                  style={BTN_PRIMARY}
                >
                  Trace Lines
                </button>
              </div>
              {lineHistory.map((item) => (
                <div
                  key={item.sha}
                  style={{
                    border: "1px solid var(--aura-border-default)",
                    borderRadius: "8px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      padding: "6px 10px",
                      background: "var(--aura-surface-sunken)",
                      fontSize: "12px",
                      display: "flex",
                      justifyContent: "space-between",
                    }}
                  >
                    <span>
                      <code
                        style={{
                          fontFamily: "var(--aura-font-mono)",
                          marginRight: "6px",
                        }}
                      >
                        {item.shortSha}
                      </code>
                      <strong>{item.subject}</strong>
                    </span>
                    <span
                      style={{
                        color: "var(--aura-text-muted)",
                        fontSize: "11px",
                      }}
                    >
                      {item.authorName} ·{" "}
                      {formatRelativeTime(item.authorTimestamp)}
                    </span>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: "8px 10px",
                      fontFamily: "var(--aura-font-mono)",
                      fontSize: "11px",
                      overflowX: "auto",
                    }}
                  >
                    {item.patch}
                  </pre>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// 3. Branches, Tags, Remotes, Stashes & Worktrees Panel
// ============================================================================

export function RefsManagementPanel({
  api,
  repoPath,
  onMutated,
  onToast,
}: {
  api: SourceTraceApi;
  repoPath: string;
  onMutated: () => void;
  onToast: (title: string, variant?: "default" | "success" | "error") => void;
}) {
  const [section, setSection] = useState<
    "branches" | "stashes" | "tags" | "remotes" | "worktrees"
  >("branches");
  const [branches, setBranches] = useState<BranchEntry[]>([]);
  const [tags, setTags] = useState<TagEntry[]>([]);
  const [remotes, setRemotes] = useState<RemoteEntry[]>([]);
  const [stashes, setStashes] = useState<StashEntry[]>([]);
  const [worktrees, setWorktrees] = useState<WorktreeEntry[]>([]);
  const [newName, setNewName] = useState("");
  const [conflictPreview, setConflictPreview] = useState<{
    branch: string;
    hasConflicts: boolean;
    conflicts: string[];
  } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const loadRefs = useCallback(async () => {
    setErr(null);
    try {
      const res = await api.getRefs(repoPath);
      setBranches(res.branches);
      setTags(res.tags);
      setRemotes(res.remotes);
      setStashes(res.stashes);
      setWorktrees(res.worktrees);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [api, repoPath]);

  useEffect(() => {
    void loadRefs();
  }, [loadRefs]);

  const checkConflicts = async (branchName: string) => {
    setErr(null);
    try {
      const res = await api.predictConflicts(repoPath, branchName, "HEAD");
      setConflictPreview({
        branch: branchName,
        hasConflicts: res.hasConflicts,
        conflicts: res.conflicts,
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "8px 12px",
          borderBottom: "1px solid var(--aura-border-default)",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", gap: "4px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={() => setSection("branches")}
            style={section === "branches" ? BTN_PRIMARY : BTN_STD}
          >
            <GitBranch size={12} /> Branches (
            {branches.filter((b) => !b.isRemote).length})
          </button>
          <button
            type="button"
            onClick={() => setSection("stashes")}
            style={section === "stashes" ? BTN_PRIMARY : BTN_STD}
          >
            <Archive size={12} /> Stashes ({stashes.length})
          </button>
          <button
            type="button"
            onClick={() => setSection("tags")}
            style={section === "tags" ? BTN_PRIMARY : BTN_STD}
          >
            <Tag size={12} /> Tags ({tags.length})
          </button>
          <button
            type="button"
            onClick={() => setSection("remotes")}
            style={section === "remotes" ? BTN_PRIMARY : BTN_STD}
          >
            Remotes ({remotes.length})
          </button>
          <button
            type="button"
            onClick={() => setSection("worktrees")}
            style={section === "worktrees" ? BTN_PRIMARY : BTN_STD}
          >
            <FolderGit2 size={12} /> Worktrees ({worktrees.length})
          </button>
        </div>
        <button type="button" onClick={() => void loadRefs()} style={BTN_STD}>
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {err ? (
        <div
          style={{
            margin: "8px 12px 0",
            padding: "8px 10px",
            borderRadius: "7px",
            background: "var(--aura-warn-surface)",
            color: "var(--aura-warn-text)",
            fontSize: "12px",
          }}
        >
          {err}
        </div>
      ) : null}

      {conflictPreview ? (
        <div
          style={{
            margin: "8px 12px 0",
            padding: "8px 10px",
            borderRadius: "7px",
            background: conflictPreview.hasConflicts
              ? "var(--aura-warn-surface)"
              : "var(--aura-accent-positive-bg)",
            color: conflictPreview.hasConflicts
              ? "var(--aura-warn-text)"
              : "var(--aura-accent-positive-fg)",
            fontSize: "12px",
          }}
        >
          <strong>Dry-run merge-tree ({conflictPreview.branch} → HEAD):</strong>{" "}
          {conflictPreview.hasConflicts
            ? `${conflictPreview.conflicts.length} conflict(s): ${conflictPreview.conflicts.slice(0, 3).join("; ")}`
            : "Clean merge — zero conflicts predicted."}
        </div>
      ) : null}

      <div style={{ flex: 1, overflowY: "auto", padding: "12px" }}>
        {section === "branches" ? (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "10px" }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newName.trim()) return;
                void api
                  .manageBranch({
                    repoPath,
                    action: "create",
                    name: newName.trim(),
                  })
                  .then((res) => {
                    setBranches(res.branches);
                    setNewName("");
                    onMutated();
                    onToast(
                      `Created & switched to ${newName.trim()}`,
                      "success",
                    );
                  })
                  .catch((e2) =>
                    setErr(e2 instanceof Error ? e2.message : String(e2)),
                  );
              }}
              style={{ display: "flex", gap: "8px" }}
            >
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="New branch name (e.g. feat/my-change)..."
                style={{ ...INPUT_STD, maxWidth: "320px" }}
              />
              <button type="submit" style={BTN_PRIMARY}>
                <Plus size={12} /> Create Branch
              </button>
            </form>

            {branches.map((b) => (
              <div
                key={b.fullName}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  padding: "7px 10px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-default)",
                  background: b.isCurrent
                    ? "var(--aura-accent-select-bg)"
                    : "var(--aura-surface-base)",
                  fontSize: "12px",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontWeight: 600,
                      fontFamily: "var(--aura-font-mono)",
                    }}
                  >
                    {b.name}{" "}
                    {b.isCurrent ? (
                      <span style={{ fontSize: "10px", opacity: 0.8 }}>
                        (HEAD)
                      </span>
                    ) : null}
                    {b.ahead || b.behind ? (
                      <span
                        style={{
                          marginLeft: "6px",
                          fontSize: "10.5px",
                          fontWeight: 400,
                        }}
                      >
                        ↑{b.ahead} ↓{b.behind}
                      </span>
                    ) : null}
                  </div>
                  <div
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted)",
                    }}
                  >
                    {b.lastCommitSubject} ·{" "}
                    {formatRelativeTime(b.lastCommitTimestamp)}
                  </div>
                </div>
                {!b.isCurrent ? (
                  <div
                    style={{
                      display: "inline-flex",
                      gap: "4px",
                      flexShrink: 0,
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => void checkConflicts(b.name)}
                      style={BTN_STD}
                      title="Dry-run git merge-tree against HEAD"
                    >
                      Check Merge
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void api
                          .manageBranch({
                            repoPath,
                            action: "switch",
                            name: b.name,
                          })
                          .then(() => {
                            void loadRefs();
                            onMutated();
                            onToast(`Switched to ${b.name}`, "success");
                          })
                          .catch((e2) =>
                            setErr(
                              e2 instanceof Error ? e2.message : String(e2),
                            ),
                          )
                      }
                      style={BTN_STD}
                    >
                      Switch
                    </button>
                    {!b.isRemote ? (
                      <button
                        type="button"
                        onClick={() =>
                          void api
                            .manageBranch({
                              repoPath,
                              action: "delete",
                              name: b.name,
                            })
                            .then(() => {
                              void loadRefs();
                              onMutated();
                            })
                            .catch((e2) =>
                              setErr(
                                e2 instanceof Error ? e2.message : String(e2),
                              ),
                            )
                        }
                        style={BTN_STD}
                        title="Delete branch"
                      >
                        <Trash2 size={11} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : section === "stashes" ? (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "10px" }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void api
                  .manageStash({
                    repoPath,
                    action: "push",
                    message: newName.trim() || undefined,
                    includeUntracked: true,
                  })
                  .then((res) => {
                    setStashes(res.stashes);
                    setNewName("");
                    onMutated();
                    onToast("Saved stash", "success");
                  })
                  .catch((e2) =>
                    setErr(e2 instanceof Error ? e2.message : String(e2)),
                  );
              }}
              style={{ display: "flex", gap: "8px" }}
            >
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Optional stash message..."
                style={{ ...INPUT_STD, maxWidth: "320px" }}
              />
              <button type="submit" style={BTN_PRIMARY}>
                Stash All Changes
              </button>
            </form>
            {stashes.length === 0 ? (
              <div
                style={{ fontSize: "12px", color: "var(--aura-text-muted)" }}
              >
                No stashes in this repository.
              </div>
            ) : (
              stashes.map((s) => (
                <div
                  key={s.ref}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: "8px 10px",
                    borderRadius: "8px",
                    border: "1px solid var(--aura-border-default)",
                    fontSize: "12px",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600 }}>
                      <code
                        style={{
                          fontFamily: "var(--aura-font-mono)",
                          marginRight: "6px",
                        }}
                      >
                        {s.ref}
                      </code>
                      {s.message}
                    </div>
                    <div
                      style={{
                        fontSize: "11px",
                        color: "var(--aura-text-muted)",
                      }}
                    >
                      {s.branch ? `on ${s.branch} · ` : ""}
                      {formatRelativeTime(s.timestamp)}
                    </div>
                  </div>
                  <div style={{ display: "inline-flex", gap: "4px" }}>
                    <button
                      type="button"
                      onClick={() =>
                        void api
                          .manageStash({
                            repoPath,
                            action: "apply",
                            ref: s.ref,
                          })
                          .then(() => {
                            onMutated();
                            onToast(`Applied ${s.ref}`, "success");
                          })
                          .catch((e2) =>
                            setErr(
                              e2 instanceof Error ? e2.message : String(e2),
                            ),
                          )
                      }
                      style={BTN_STD}
                    >
                      Apply
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void api
                          .manageStash({ repoPath, action: "pop", ref: s.ref })
                          .then((r) => {
                            setStashes(r.stashes);
                            onMutated();
                          })
                          .catch((e2) =>
                            setErr(
                              e2 instanceof Error ? e2.message : String(e2),
                            ),
                          )
                      }
                      style={BTN_STD}
                    >
                      Pop
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void api
                          .manageStash({ repoPath, action: "drop", ref: s.ref })
                          .then((r) => setStashes(r.stashes))
                          .catch((e2) =>
                            setErr(
                              e2 instanceof Error ? e2.message : String(e2),
                            ),
                          )
                      }
                      style={BTN_STD}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        ) : section === "tags" ? (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "10px" }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newName.trim()) return;
                void api
                  .manageTag({
                    repoPath,
                    action: "create",
                    name: newName.trim(),
                  })
                  .then((r) => {
                    setTags(r.tags);
                    setNewName("");
                    onMutated();
                    onToast(`Created tag ${newName.trim()}`, "success");
                  })
                  .catch((e2) =>
                    setErr(e2 instanceof Error ? e2.message : String(e2)),
                  );
              }}
              style={{ display: "flex", gap: "8px" }}
            >
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="New tag name (e.g. v1.2.0)..."
                style={{ ...INPUT_STD, maxWidth: "280px" }}
              />
              <button type="submit" style={BTN_PRIMARY}>
                Create Tag at HEAD
              </button>
            </form>
            {tags.map((t) => (
              <div
                key={t.name}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "7px 10px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-default)",
                  fontSize: "12px",
                }}
              >
                <div>
                  <strong style={{ fontFamily: "var(--aura-font-mono)" }}>
                    {t.name}
                  </strong>{" "}
                  <code
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted)",
                    }}
                  >
                    {t.targetSha.slice(0, 7)}
                  </code>
                  {t.message ? (
                    <div
                      style={{
                        fontSize: "11px",
                        color: "var(--aura-text-muted)",
                      }}
                    >
                      {t.message}
                    </div>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void api
                      .manageTag({ repoPath, action: "delete", name: t.name })
                      .then((r) => {
                        setTags(r.tags);
                        onMutated();
                      })
                      .catch((e2) =>
                        setErr(e2 instanceof Error ? e2.message : String(e2)),
                      )
                  }
                  style={BTN_STD}
                >
                  <Trash2 size={11} />
                </button>
              </div>
            ))}
          </div>
        ) : section === "remotes" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {remotes.map((r) => (
              <div
                key={r.name}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "8px 10px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-default)",
                  fontSize: "12px",
                }}
              >
                <div>
                  <strong>{r.name}</strong> ({r.provider})
                  <div
                    style={{
                      fontSize: "11px",
                      fontFamily: "var(--aura-font-mono)",
                      color: "var(--aura-text-muted)",
                    }}
                  >
                    {r.fetchUrl}
                  </div>
                </div>
                {r.webUrl ? (
                  <a
                    href={r.webUrl}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      fontSize: "11.5px",
                      color: "var(--aura-accent-select-fg)",
                    }}
                  >
                    Open <ExternalLink size={11} />
                  </a>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {worktrees.map((wt) => (
              <div
                key={wt.path}
                style={{
                  padding: "8px 10px",
                  borderRadius: "8px",
                  border: "1px solid var(--aura-border-default)",
                  fontSize: "12px",
                }}
              >
                <div style={{ fontWeight: 600 }}>
                  {wt.branch ?? (wt.detached ? "detached" : "bare")}{" "}
                  <code
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted)",
                    }}
                  >
                    {wt.head.slice(0, 7)}
                  </code>
                </div>
                <div
                  style={{
                    fontSize: "11px",
                    fontFamily: "var(--aura-font-mono)",
                    color: "var(--aura-text-muted)",
                  }}
                >
                  {wt.path}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 4. Search & Compare Panel
// ============================================================================

export function SearchComparePanel({
  api,
  repoPath,
  initialCompare,
  onSelectCommit,
}: {
  api: SourceTraceApi;
  repoPath: string;
  initialCompare?: { baseRef: string; targetRef: string } | null;
  onSelectCommit: (sha: string) => void;
}) {
  const [mode, setMode] = useState<"compare" | "search">(
    initialCompare ? "compare" : "search",
  );
  const [baseRef, setBaseRef] = useState(initialCompare?.baseRef ?? "HEAD~5");
  const [targetRef, setTargetRef] = useState(
    initialCompare?.targetRef ?? "HEAD",
  );
  const [compareResult, setCompareResult] = useState<{
    mergeBase: string | null;
    commits: GraphResponse["rows"];
    files: ParsedDiffFile[];
  } | null>(null);

  const [msgQ, setMsgQ] = useState("");
  const [authorQ, setAuthorQ] = useState("");
  const [fileQ, setFileQ] = useState("");
  const [changeQ, setChangeQ] = useState("");
  const [searchResults, setSearchResults] = useState<GraphResponse["rows"]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const runCompare = useCallback(
    async (a: string, b: string) => {
      if (!a.trim() || !b.trim()) return;
      setLoading(true);
      setErr(null);
      try {
        const res = await api.compareRefs({
          repoPath,
          baseRef: a.trim(),
          targetRef: b.trim(),
          threeDot: true,
        });
        setCompareResult(res);
      } catch (e) {
        setErr(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [api, repoPath],
  );

  useEffect(() => {
    if (initialCompare) {
      setMode("compare");
      setBaseRef(initialCompare.baseRef);
      setTargetRef(initialCompare.targetRef);
      void runCompare(initialCompare.baseRef, initialCompare.targetRef);
    }
  }, [initialCompare, runCompare]);

  const runSearch = async (e: FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErr(null);
    try {
      const res = await api.searchCommits({
        repoPath,
        message: msgQ || undefined,
        author: authorQ || undefined,
        file: fileQ || undefined,
        change: changeQ || undefined,
      });
      setSearchResults(res.rows);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          gap: "6px",
          padding: "8px 12px",
          borderBottom: "1px solid var(--aura-border-default)",
        }}
      >
        <button
          type="button"
          onClick={() => setMode("search")}
          style={mode === "search" ? BTN_PRIMARY : BTN_STD}
        >
          <Search size={12} /> Search Commits
        </button>
        <button
          type="button"
          onClick={() => setMode("compare")}
          style={mode === "compare" ? BTN_PRIMARY : BTN_STD}
        >
          <ArrowLeftRight size={12} /> Compare Refs
        </button>
      </div>

      {err ? (
        <div
          style={{
            margin: "8px 12px 0",
            padding: "8px 10px",
            borderRadius: "7px",
            background: "var(--aura-warn-surface)",
            color: "var(--aura-warn-text)",
            fontSize: "12px",
          }}
        >
          {err}
        </div>
      ) : null}

      <div style={{ flex: 1, overflowY: "auto", padding: "12px" }}>
        {mode === "search" ? (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            <form
              onSubmit={(e) => void runSearch(e)}
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr 1fr 1fr auto",
                gap: "8px",
                alignItems: "end",
              }}
            >
              <input
                type="text"
                value={msgQ}
                onChange={(e) => setMsgQ(e.target.value)}
                placeholder="Message contains..."
                style={INPUT_STD}
              />
              <input
                type="text"
                value={authorQ}
                onChange={(e) => setAuthorQ(e.target.value)}
                placeholder="Author name/email..."
                style={INPUT_STD}
              />
              <input
                type="text"
                value={fileQ}
                onChange={(e) => setFileQ(e.target.value)}
                placeholder="File path..."
                style={INPUT_STD}
              />
              <input
                type="text"
                value={changeQ}
                onChange={(e) => setChangeQ(e.target.value)}
                placeholder="Diff pickaxe (-S)..."
                style={INPUT_STD}
              />
              <button type="submit" disabled={loading} style={BTN_PRIMARY}>
                {loading ? "..." : "Search"}
              </button>
            </form>

            <div>
              {searchResults.map((row) => (
                <button
                  key={row.sha}
                  type="button"
                  onClick={() => onSelectCommit(row.sha)}
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "10px",
                    padding: "7px 8px",
                    borderBottom: "1px solid var(--aura-border-hairline)",
                    cursor: "pointer",
                    fontSize: "12px",
                    textAlign: "left",
                  }}
                >
                  <div style={{ display: "flex", gap: "8px", minWidth: 0 }}>
                    <code
                      style={{
                        fontFamily: "var(--aura-font-mono)",
                        color: "var(--aura-text-muted)",
                      }}
                    >
                      {row.shortSha}
                    </code>
                    <span
                      style={{
                        fontWeight: 500,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {row.subject}
                    </span>
                  </div>
                  <span
                    style={{
                      fontSize: "11px",
                      color: "var(--aura-text-muted)",
                      flexShrink: 0,
                    }}
                  >
                    {row.authorName} · {formatRelativeTime(row.authorTimestamp)}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runCompare(baseRef, targetRef);
              }}
              style={{
                display: "flex",
                gap: "8px",
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              <input
                type="text"
                value={baseRef}
                onChange={(e) => setBaseRef(e.target.value)}
                placeholder="Base ref (e.g. main)"
                style={{
                  ...INPUT_STD,
                  width: "180px",
                  fontFamily: "var(--aura-font-mono)",
                }}
              />
              <button
                type="button"
                title="Swap refs"
                onClick={() => {
                  const a = baseRef;
                  setBaseRef(targetRef);
                  setTargetRef(a);
                }}
                style={BTN_STD}
              >
                <ArrowLeftRight size={12} />
              </button>
              <input
                type="text"
                value={targetRef}
                onChange={(e) => setTargetRef(e.target.value)}
                placeholder="Target ref (e.g. HEAD)"
                style={{
                  ...INPUT_STD,
                  width: "180px",
                  fontFamily: "var(--aura-font-mono)",
                }}
              />
              <button type="submit" disabled={loading} style={BTN_PRIMARY}>
                {loading ? "Comparing..." : "Compare"}
              </button>
            </form>

            {compareResult ? (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "12px",
                }}
              >
                <div
                  style={{
                    fontSize: "11.5px",
                    color: "var(--aura-text-muted)",
                  }}
                >
                  {compareResult.commits.length} commit(s) ·{" "}
                  {compareResult.files.length} changed file(s)
                  {compareResult.mergeBase
                    ? ` · merge-base ${compareResult.mergeBase.slice(0, 7)}`
                    : ""}
                </div>
                <DiffViewer files={compareResult.files} />
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
