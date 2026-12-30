import {
  Check,
  Columns2,
  Copy,
  ExternalLink,
  FileCode2,
  GitCommitHorizontal,
  PanelRightOpen,
  Pencil,
  RotateCcw,
  Rows3,
  ShieldCheck,
  Sparkles,
  UserCog,
} from "lucide-react";
import { useState } from "react";
import type { CommitDetails, ParsedDiffFile } from "../../shared/types";
import { formatIsoWithTimezone, formatRelativeTime } from "../api";

export function DiffViewer({
  files,
  selectedFilePath,
  onSelectFile,
  onOpenBlame,
  onOpenInArtifactPanel,
}: {
  files: ParsedDiffFile[];
  selectedFilePath?: string | null;
  onSelectFile?: (path: string) => void;
  onOpenBlame?: (path: string) => void;
  onOpenInArtifactPanel?: (path: string) => void;
}) {
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const activeFile =
    files.find((f) => f.newPath === selectedFilePath) ?? files[0] ?? null;

  if (files.length === 0) {
    return (
      <div
        style={{
          padding: "16px",
          fontSize: "12px",
          color: "var(--aura-text-muted)",
        }}
      >
        No diff hunks available.
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
      {/* Action toolbar always pinned above the file list */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "6px",
          flexWrap: "wrap",
        }}
      >
        <span
          style={{
            fontSize: "11px",
            fontFamily: "var(--aura-font-mono)",
            color: "var(--aura-text-secondary)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            minWidth: 0,
            flex: 1,
          }}
          title={activeFile?.newPath}
        >
          {activeFile?.newPath ?? ""}
        </span>

        <div style={{ display: "inline-flex", gap: "4px", flexShrink: 0 }}>
          {activeFile && onOpenInArtifactPanel ? (
            <button
              type="button"
              onClick={() => onOpenInArtifactPanel(activeFile.newPath)}
              style={{
                ...MINI_BTN,
                background: "var(--aura-accent-select-bg)",
                color: "var(--aura-accent-select-fg)",
                borderColor: "var(--aura-border-control)",
                fontWeight: 600,
              }}
              title="Open file diff in Aura Artifact Panel"
            >
              <PanelRightOpen size={11} />
              Open in Panel
            </button>
          ) : null}
          {activeFile && onOpenBlame ? (
            <button
              type="button"
              onClick={() => onOpenBlame(activeFile.newPath)}
              style={MINI_BTN}
              title="Open file in Blame & History"
            >
              <FileCode2 size={11} />
              Blame
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setMode(mode === "unified" ? "split" : "unified")}
            style={MINI_BTN}
            title="Toggle unified / side-by-side diff"
          >
            {mode === "unified" ? <Columns2 size={11} /> : <Rows3 size={11} />}
            {mode === "unified" ? "Split" : "Unified"}
          </button>
        </div>
      </div>

      {/* Compact scrollable file list with per-file Open in Panel button */}
      {files.length > 1 ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "2px",
            maxHeight: "196px",
            overflowY: "auto",
            border: "1px solid var(--aura-border-default)",
            borderRadius: "8px",
            padding: "4px",
            background: "var(--aura-surface-sunken)",
          }}
        >
          {files.map((f) => {
            const isSel = activeFile?.newPath === f.newPath;
            return (
              <div
                key={`${f.oldPath}->${f.newPath}`}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "3px 6px",
                  borderRadius: "5px",
                  background: isSel
                    ? "var(--aura-accent-select-bg)"
                    : "transparent",
                  color: isSel
                    ? "var(--aura-accent-select-fg)"
                    : "var(--aura-text-secondary)",
                }}
              >
                <button
                  type="button"
                  onClick={() => onSelectFile?.(f.newPath)}
                  onDoubleClick={() => onOpenInArtifactPanel?.(f.newPath)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    display: "flex",
                    alignItems: "center",
                    gap: "5px",
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    padding: 0,
                    fontSize: "11px",
                    fontFamily: "var(--aura-font-mono)",
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                  title={`${f.newPath} (double-click to open in Artifact Panel)`}
                >
                  <span style={{ fontWeight: 700, flexShrink: 0 }}>
                    {f.status}
                  </span>
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      flex: 1,
                    }}
                  >
                    {f.newPath}
                  </span>
                  <span
                    style={{
                      fontSize: "10.5px",
                      opacity: 0.8,
                      flexShrink: 0,
                    }}
                  >
                    +{f.additions}/-{f.deletions}
                  </span>
                </button>
                {onOpenInArtifactPanel ? (
                  <button
                    type="button"
                    onClick={() => onOpenInArtifactPanel(f.newPath)}
                    title={`Open ${f.newPath} diff in Aura Artifact Panel`}
                    aria-label={`Open ${f.newPath} diff in Artifact Panel`}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      border: "none",
                      background: "transparent",
                      color: "inherit",
                      cursor: "pointer",
                      padding: "2px 4px",
                      borderRadius: "4px",
                      flexShrink: 0,
                      opacity: 0.85,
                    }}
                  >
                    <PanelRightOpen size={12} />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {activeFile ? (
        <div
          style={{
            border: "1px solid var(--aura-border-default)",
            borderRadius: "8px",
            overflow: "auto",
            background: "var(--aura-surface-sunken)",
            fontFamily: "var(--aura-font-mono)",
            fontSize: "11px",
            lineHeight: 1.5,
          }}
        >
          {activeFile.binary ? (
            <div style={{ padding: "12px", color: "var(--aura-text-muted)" }}>
              Binary file changed ({activeFile.newPath}).
            </div>
          ) : (
            activeFile.hunks.map((hunk) => (
              <div key={`${hunk.oldStart}-${hunk.newStart}-${hunk.header}`}>
                <div
                  style={{
                    padding: "3px 10px",
                    background: "var(--aura-surface-chip)",
                    color: "var(--aura-text-muted)",
                    borderBottom: "1px solid var(--aura-border-hairline)",
                    fontSize: "10.5px",
                  }}
                >
                  {hunk.header}
                </div>
                {mode === "unified" ? (
                  hunk.lines.map((line) => (
                    <div
                      key={`${line.kind}-${line.oldLineNumber ?? "n"}-${line.newLineNumber ?? "n"}-${line.content.slice(0, 16)}`}
                      style={{
                        display: "grid",
                        gridTemplateColumns: "38px 38px 14px 1fr",
                        padding: "0 8px",
                        whiteSpace: "pre",
                        background:
                          line.kind === "add"
                            ? "rgba(16, 185, 129, 0.14)"
                            : line.kind === "del"
                              ? "rgba(239, 68, 68, 0.14)"
                              : "transparent",
                      }}
                    >
                      <span
                        style={{
                          color: "var(--aura-text-tertiary)",
                          userSelect: "none",
                        }}
                      >
                        {line.oldLineNumber ?? ""}
                      </span>
                      <span
                        style={{
                          color: "var(--aura-text-tertiary)",
                          userSelect: "none",
                        }}
                      >
                        {line.newLineNumber ?? ""}
                      </span>
                      <span
                        style={{
                          userSelect: "none",
                          color:
                            line.kind === "add"
                              ? "#10b981"
                              : line.kind === "del"
                                ? "#ef4444"
                                : "var(--aura-text-tertiary)",
                        }}
                      >
                        {line.kind === "add"
                          ? "+"
                          : line.kind === "del"
                            ? "-"
                            : " "}
                      </span>
                      <span>{line.content}</span>
                    </div>
                  ))
                ) : (
                  <SplitHunkView lines={hunk.lines} />
                )}
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function SplitHunkView({
  lines,
}: {
  lines: ParsedDiffFile["hunks"][number]["lines"];
}) {
  const rows: Array<{
    left: (typeof lines)[number] | null;
    right: (typeof lines)[number] | null;
  }> = [];

  let i = 0;
  while (i < lines.length) {
    const cur = lines[i]!;
    if (cur.kind === "context" || cur.kind === "meta") {
      rows.push({ left: cur, right: cur });
      i += 1;
      continue;
    }
    const dels: typeof lines = [];
    const adds: typeof lines = [];
    while (i < lines.length && lines[i]?.kind === "del") {
      dels.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]?.kind === "add") {
      adds.push(lines[i]!);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }

  return (
    <div>
      {rows.map((pair) => (
        <div
          key={`sp-${pair.left?.oldLineNumber ?? "n"}-${pair.right?.newLineNumber ?? "n"}-${pair.left?.kind ?? "e"}-${pair.right?.kind ?? "e"}`}
          style={{
            display: "grid",
            gridTemplateColumns: "34px 1fr 34px 1fr",
            borderBottom: "1px solid rgba(128,128,128,0.06)",
            whiteSpace: "pre",
          }}
        >
          <span
            style={{
              padding: "0 4px",
              color: "var(--aura-text-tertiary)",
              background:
                pair.left?.kind === "del"
                  ? "rgba(239, 68, 68, 0.14)"
                  : "transparent",
            }}
          >
            {pair.left?.oldLineNumber ?? ""}
          </span>
          <span
            style={{
              padding: "0 6px",
              overflow: "hidden",
              borderRight: "1px solid var(--aura-border-hairline)",
              background:
                pair.left?.kind === "del"
                  ? "rgba(239, 68, 68, 0.14)"
                  : "transparent",
            }}
          >
            {pair.left?.content ?? ""}
          </span>
          <span
            style={{
              padding: "0 4px",
              color: "var(--aura-text-tertiary)",
              background:
                pair.right?.kind === "add"
                  ? "rgba(16, 185, 129, 0.14)"
                  : "transparent",
            }}
          >
            {pair.right?.newLineNumber ?? ""}
          </span>
          <span
            style={{
              padding: "0 6px",
              overflow: "hidden",
              background:
                pair.right?.kind === "add"
                  ? "rgba(16, 185, 129, 0.14)"
                  : "transparent",
            }}
          >
            {pair.right?.content ?? ""}
          </span>
        </div>
      ))}
    </div>
  );
}

export function CommitInspector({
  details,
  diffFiles,
  loading,
  aiExplanation,
  aiLoading,
  onEditMessage,
  onEditIdentity,
  onExplainAi,
  onHistoryOp,
  onOpenBlame,
  onOpenDiffInPanel,
}: {
  details: CommitDetails | null;
  diffFiles: ParsedDiffFile[];
  loading: boolean;
  aiExplanation: string | null;
  aiLoading: boolean;
  onEditMessage: (details: CommitDetails) => void;
  onEditIdentity: (details: CommitDetails) => void;
  onExplainAi: (sha: string) => void;
  onHistoryOp: (
    action: "cherry_pick" | "revert" | "reset_soft",
    sha: string,
  ) => void;
  onOpenBlame: (path: string, ref?: string) => void;
  onOpenDiffInPanel?: (path: string, sha: string) => void;
}) {
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [copiedSha, setCopiedSha] = useState(false);

  if (loading && !details) {
    return (
      <div
        style={{
          padding: "20px",
          fontSize: "12px",
          color: "var(--aura-text-muted)",
        }}
      >
        Loading commit details...
      </div>
    );
  }

  if (!details) {
    return (
      <div
        style={{
          padding: "24px 16px",
          textAlign: "center",
          fontSize: "12px",
          color: "var(--aura-text-muted)",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "8px",
        }}
      >
        <GitCommitHorizontal size={20} style={{ opacity: 0.6 }} />
        <span>
          Select any commit from the graph to inspect details, diffs, and edit
          history.
        </span>
      </div>
    );
  }

  const copySha = () => {
    void navigator.clipboard?.writeText(details.sha);
    setCopiedSha(true);
    setTimeout(() => setCopiedSha(false), 1200);
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflowY: "auto",
        padding: "12px 14px 96px 14px",
        gap: "12px",
        background: "var(--aura-surface-base)",
      }}
    >
      {/* Header + Actions */}
      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "6px",
            flexWrap: "wrap",
          }}
        >
          <div
            style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
          >
            <code
              style={{
                fontFamily: "var(--aura-font-mono)",
                fontSize: "12px",
                fontWeight: 600,
                padding: "2px 6px",
                borderRadius: "5px",
                background: "var(--aura-surface-chip)",
                color: "var(--aura-text-strong)",
              }}
            >
              {details.shortSha}
            </code>
            <button
              type="button"
              onClick={copySha}
              style={MINI_BTN}
              title="Copy full SHA"
            >
              {copiedSha ? <Check size={11} /> : <Copy size={11} />}
            </button>
            {details.signatureStatus === "G" ? (
              <span
                title={`Signed by ${details.signatureSigner ?? "verified key"}`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "3px",
                  fontSize: "10.5px",
                  padding: "1px 6px",
                  borderRadius: "999px",
                  background: "var(--aura-accent-positive-bg)",
                  color: "var(--aura-accent-positive-fg)",
                }}
              >
                <ShieldCheck size={11} />
                Verified
              </span>
            ) : null}
            {details.isPushed === false ? (
              <span
                style={{
                  fontSize: "10.5px",
                  padding: "1px 6px",
                  borderRadius: "999px",
                  background: "var(--aura-accent-select-bg)",
                  color: "var(--aura-accent-select-fg)",
                }}
              >
                Local (Unpushed)
              </span>
            ) : null}
          </div>

          {details.remoteUrl ? (
            <a
              href={details.remoteUrl}
              target="_blank"
              rel="noreferrer"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                fontSize: "11px",
                color: "var(--aura-accent-select-fg)",
                textDecoration: "none",
              }}
            >
              Remote <ExternalLink size={11} />
            </a>
          ) : null}
        </div>

        <h2
          style={{
            margin: 0,
            fontSize: "14px",
            fontWeight: 600,
            color: "var(--aura-text-strong)",
            lineHeight: 1.4,
          }}
        >
          {details.subject}
        </h2>

        {details.body ? (
          <pre
            style={{
              margin: 0,
              padding: "8px 10px",
              borderRadius: "7px",
              background: "var(--aura-surface-sunken)",
              border: "1px solid var(--aura-border-hairline)",
              fontSize: "11.5px",
              fontFamily: "var(--aura-font-mono)",
              whiteSpace: "pre-wrap",
              color: "var(--aura-text-secondary)",
            }}
          >
            {details.body}
          </pre>
        ) : null}

        {/* Action buttons */}
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={() => onEditMessage(details)}
            style={ACTION_BTN}
          >
            <Pencil size={12} />
            Edit Message
          </button>
          <button
            type="button"
            onClick={() => onEditIdentity(details)}
            style={ACTION_BTN}
          >
            <UserCog size={12} />
            Edit Author / Committer
          </button>
          <button
            type="button"
            disabled={aiLoading}
            onClick={() => onExplainAi(details.sha)}
            style={ACTION_BTN}
          >
            <Sparkles size={12} />
            {aiLoading ? "Explaining..." : "AI Explain"}
          </button>
          <button
            type="button"
            onClick={() => onHistoryOp("cherry_pick", details.sha)}
            style={MINI_BTN}
          >
            Cherry-Pick
          </button>
          <button
            type="button"
            onClick={() => onHistoryOp("revert", details.sha)}
            style={MINI_BTN}
          >
            <RotateCcw size={11} />
            Revert
          </button>
          <button
            type="button"
            onClick={() => onHistoryOp("reset_soft", details.sha)}
            style={MINI_BTN}
          >
            Reset Soft
          </button>
        </div>
      </div>

      {/* Author & Committer Metadata Card */}
      <div
        style={{
          padding: "9px 11px",
          borderRadius: "8px",
          border: "1px solid var(--aura-border-default)",
          background: "var(--aura-surface-sunken)",
          display: "grid",
          gridTemplateColumns: "auto 1fr",
          gap: "4px 10px",
          fontSize: "11.5px",
        }}
      >
        <span style={{ color: "var(--aura-text-muted)", fontWeight: 600 }}>
          Author
        </span>
        <span>
          <strong style={{ color: "var(--aura-text-strong)" }}>
            {details.authorName}
          </strong>{" "}
          &lt;{details.authorEmail}&gt; ·{" "}
          <span
            title={formatIsoWithTimezone(
              details.authorTimestamp,
              details.authorTimezone,
            )}
            style={{ color: "var(--aura-text-muted)" }}
          >
            {formatRelativeTime(details.authorTimestamp)}
          </span>
        </span>
        <span style={{ color: "var(--aura-text-muted)", fontWeight: 600 }}>
          Committer
        </span>
        <span>
          <strong style={{ color: "var(--aura-text-strong)" }}>
            {details.committerName}
          </strong>{" "}
          &lt;{details.committerEmail}&gt; ·{" "}
          <span
            title={formatIsoWithTimezone(
              details.committerTimestamp,
              details.committerTimezone,
            )}
            style={{ color: "var(--aura-text-muted)" }}
          >
            {formatRelativeTime(details.committerTimestamp)}
          </span>
        </span>
        <span style={{ color: "var(--aura-text-muted)", fontWeight: 600 }}>
          Parents
        </span>
        <span style={{ fontFamily: "var(--aura-font-mono)", fontSize: "11px" }}>
          {details.parents.length === 0
            ? "(root commit)"
            : details.parents.map((p) => p.slice(0, 7)).join(", ")}
        </span>
      </div>

      {/* AI Explanation Box */}
      {aiExplanation ? (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid var(--aura-border-control)",
            background: "var(--aura-accent-select-bg)",
            fontSize: "12px",
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
          }}
        >
          <div
            style={{
              fontWeight: 600,
              fontSize: "11px",
              marginBottom: "4px",
              display: "flex",
              alignItems: "center",
              gap: "4px",
              color: "var(--aura-accent-select-fg)",
            }}
          >
            <Sparkles size={12} /> AI Commit Explanation
          </div>
          {aiExplanation}
        </div>
      ) : null}

      {/* Changed Files & Diff Viewer */}
      <div>
        <div
          style={{
            fontSize: "11px",
            fontWeight: 600,
            textTransform: "uppercase",
            letterSpacing: "0.04em",
            color: "var(--aura-text-muted)",
            marginBottom: "6px",
          }}
        >
          Changed Files ({details.files.length})
        </div>
        <DiffViewer
          files={diffFiles}
          selectedFilePath={selectedDiffFile}
          onSelectFile={setSelectedDiffFile}
          onOpenBlame={(filePath) => onOpenBlame(filePath, details.sha)}
          onOpenInArtifactPanel={
            onOpenDiffInPanel
              ? (filePath) => onOpenDiffInPanel(filePath, details.sha)
              : undefined
          }
        />
      </div>
    </div>
  );
}

const ACTION_BTN: React.CSSProperties = {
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

const MINI_BTN: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "4px 7px",
  borderRadius: "6px",
  border: "1px solid var(--aura-border-control)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-secondary)",
  fontSize: "11px",
  cursor: "pointer",
};
