import {
  AlertTriangle,
  Check,
  FileDiff,
  GitMerge,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ParsedDiffFile } from "../../shared/types";
import type { SourceTraceApi } from "../api";
import { DiffViewer } from "./CommitInspector";

const HEADER_BAR: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "8px",
  padding: "8px 12px",
  borderBottom: "1px solid var(--aura-border-default)",
  background: "var(--aura-surface-nav)",
  flexShrink: 0,
  flexWrap: "wrap",
};

const BTN: React.CSSProperties = {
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
  ...BTN,
  border: "1px solid var(--aura-control-dark)",
  background: "var(--aura-control-dark)",
  color: "var(--aura-text-on-dark)",
};

export type ArtifactDiffParams = {
  mode: "diff";
  repoPath: string;
  filePath: string;
  sha?: string;
  baseRef?: string;
  targetRef?: string;
  staged?: boolean;
};

export type ArtifactConflictParams = {
  mode: "conflict";
  repoPath: string;
  filePath: string;
};

export function ArtifactDiffView({
  api,
  params,
  onToast,
}: {
  api: SourceTraceApi;
  params: ArtifactDiffParams;
  onToast: (title: string, variant?: "default" | "success" | "error") => void;
}) {
  const [files, setFiles] = useState<ParsedDiffFile[]>([]);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getDiff({
        repoPath: params.repoPath,
        path: params.filePath,
        sha: params.sha,
        baseRef: params.baseRef,
        targetRef: params.targetRef,
        staged: params.staged,
        ignoreWhitespace,
      });
      setFiles(res.files);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, ignoreWhitespace, params]);

  useEffect(() => {
    void load();
  }, [load]);

  const isWorkingTreeDiff = !params.sha && !params.baseRef && !params.targetRef;

  const handleToggleStage = async () => {
    try {
      await api.stageAction({
        repoPath: params.repoPath,
        action: params.staged ? "unstage" : "stage",
        paths: [params.filePath],
      });
      onToast(
        params.staged
          ? `Unstaged ${params.filePath}`
          : `Staged ${params.filePath}`,
        "success",
      );
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        background: "var(--aura-surface-base)",
        color: "var(--aura-text-primary)",
        fontFamily: "var(--aura-font-ui)",
      }}
    >
      <div style={HEADER_BAR}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            minWidth: 0,
          }}
        >
          <FileDiff size={14} />
          <code
            style={{
              fontFamily: "var(--aura-font-mono)",
              fontSize: "12px",
              fontWeight: 600,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={params.filePath}
          >
            {params.filePath}
          </code>
          <span
            style={{
              fontSize: "10.5px",
              padding: "1px 6px",
              borderRadius: "999px",
              background: "var(--aura-surface-chip)",
              color: "var(--aura-text-muted)",
              fontFamily: "var(--aura-font-mono)",
            }}
          >
            {params.sha
              ? params.sha.slice(0, 7)
              : params.staged
                ? "staged"
                : "working tree"}
          </span>
        </div>

        <div
          style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
        >
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              fontSize: "11.5px",
              color: "var(--aura-text-secondary)",
            }}
          >
            <input
              type="checkbox"
              checked={ignoreWhitespace}
              onChange={(e) => setIgnoreWhitespace(e.target.checked)}
            />
            Ignore -w
          </label>
          {isWorkingTreeDiff ? (
            <button
              type="button"
              onClick={() => void handleToggleStage()}
              style={BTN_PRIMARY}
            >
              {params.staged ? "Unstage File" : "Stage File"}
            </button>
          ) : null}
          <button type="button" onClick={() => void load()} style={BTN}>
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      <div style={{ flex: 1, overflow: "auto", padding: "12px" }}>
        {error ? (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: "8px",
              background: "var(--aura-warn-surface)",
              border: "1px solid var(--aura-warn-border)",
              color: "var(--aura-warn-text)",
              fontSize: "12px",
            }}
          >
            {error}
          </div>
        ) : loading ? (
          <div style={{ fontSize: "12px", color: "var(--aura-text-muted)" }}>
            Loading diff...
          </div>
        ) : (
          <DiffViewer files={files} selectedFilePath={params.filePath} />
        )}
      </div>
    </div>
  );
}

export function ArtifactConflictView({
  api,
  params,
  onToast,
  onResolved,
}: {
  api: SourceTraceApi;
  params: ArtifactConflictParams;
  onToast: (title: string, variant?: "default" | "success" | "error") => void;
  onResolved?: () => void;
}) {
  const [base, setBase] = useState<string | null>(null);
  const [ours, setOurs] = useState<string | null>(null);
  const [theirs, setTheirs] = useState<string | null>(null);
  const [resultText, setResultText] = useState("");
  const [sideTab, setSideTab] = useState<"compare" | "base">("compare");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getConflictFile(params.repoPath, params.filePath);
      setBase(res.base);
      setOurs(res.ours);
      setTheirs(res.theirs);
      setResultText(res.working);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [api, params.filePath, params.repoPath]);

  useEffect(() => {
    void load();
  }, [load]);

  const resolveWith = async (strategy: "ours" | "theirs" | "manual") => {
    setSaving(true);
    setError(null);
    try {
      await api.resolveConflictFile({
        repoPath: params.repoPath,
        path: params.filePath,
        strategy,
        ...(strategy === "manual" ? { content: resultText } : {}),
        stage: true,
      });
      onToast(`Resolved & staged ${params.filePath} (${strategy})`, "success");
      onResolved?.();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const hasMarkers =
    resultText.includes("<<<<<<<") ||
    resultText.includes("=======") ||
    resultText.includes(">>>>>>>");

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        background: "var(--aura-surface-base)",
        color: "var(--aura-text-primary)",
        fontFamily: "var(--aura-font-ui)",
      }}
    >
      <div style={HEADER_BAR}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            minWidth: 0,
          }}
        >
          <GitMerge size={14} />
          <code
            style={{
              fontFamily: "var(--aura-font-mono)",
              fontSize: "12px",
              fontWeight: 600,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {params.filePath}
          </code>
          {hasMarkers ? (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                fontSize: "10.5px",
                padding: "1px 6px",
                borderRadius: "999px",
                background: "var(--aura-warn-surface)",
                color: "var(--aura-warn-text)",
              }}
            >
              <AlertTriangle size={10} />
              Conflict markers present
            </span>
          ) : null}
        </div>

        <div style={{ display: "inline-flex", gap: "6px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => void resolveWith("ours")}
            style={BTN}
          >
            Accept Current (Ours)
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void resolveWith("theirs")}
            style={BTN}
          >
            Accept Incoming (Theirs)
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void resolveWith("manual")}
            style={BTN_PRIMARY}
          >
            <Check size={12} />
            {saving ? "Saving..." : "Save & Stage Resolved"}
          </button>
        </div>
      </div>

      {error ? (
        <div
          style={{
            margin: "10px 12px 0",
            padding: "8px 10px",
            borderRadius: "8px",
            background: "var(--aura-warn-surface)",
            border: "1px solid var(--aura-warn-border)",
            color: "var(--aura-warn-text)",
            fontSize: "12px",
          }}
        >
          {error}
        </div>
      ) : null}

      {loading ? (
        <div
          style={{
            padding: "16px",
            fontSize: "12px",
            color: "var(--aura-text-muted)",
          }}
        >
          Loading conflict versions...
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            display: "grid",
            gridTemplateRows: "1fr 1fr",
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          {/* Top half: Ours vs Theirs (or Base) */}
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              borderBottom: "1px solid var(--aura-border-default)",
              minHeight: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                padding: "6px 12px",
                background: "var(--aura-surface-sunken)",
                borderBottom: "1px solid var(--aura-border-hairline)",
                fontSize: "11px",
              }}
            >
              <button
                type="button"
                onClick={() => setSideTab("compare")}
                style={sideTab === "compare" ? BTN_PRIMARY : BTN}
              >
                Ours vs Theirs
              </button>
              <button
                type="button"
                onClick={() => setSideTab("base")}
                style={sideTab === "base" ? BTN_PRIMARY : BTN}
              >
                Common Base (:1)
              </button>
            </div>

            {sideTab === "compare" ? (
              <div
                style={{
                  flex: 1,
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  minHeight: 0,
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    borderRight: "1px solid var(--aura-border-default)",
                    minHeight: 0,
                  }}
                >
                  <div
                    style={{
                      padding: "4px 10px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "rgba(16, 185, 129, 0.1)",
                      borderBottom: "1px solid var(--aura-border-hairline)",
                    }}
                  >
                    Current Change (Ours / :2)
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: "8px 10px",
                      flex: 1,
                      overflow: "auto",
                      fontFamily: "var(--aura-font-mono)",
                      fontSize: "11px",
                      lineHeight: 1.5,
                    }}
                  >
                    {ours ?? "(not present in ours)"}
                  </pre>
                </div>
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    minHeight: 0,
                  }}
                >
                  <div
                    style={{
                      padding: "4px 10px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "rgba(59, 130, 246, 0.1)",
                      borderBottom: "1px solid var(--aura-border-hairline)",
                    }}
                  >
                    Incoming Change (Theirs / :3)
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: "8px 10px",
                      flex: 1,
                      overflow: "auto",
                      fontFamily: "var(--aura-font-mono)",
                      fontSize: "11px",
                      lineHeight: 1.5,
                    }}
                  >
                    {theirs ?? "(not present in theirs)"}
                  </pre>
                </div>
              </div>
            ) : (
              <pre
                style={{
                  margin: 0,
                  padding: "8px 10px",
                  flex: 1,
                  overflow: "auto",
                  fontFamily: "var(--aura-font-mono)",
                  fontSize: "11px",
                  lineHeight: 1.5,
                }}
              >
                {base ?? "(no common base version)"}
              </pre>
            )}
          </div>

          {/* Bottom half: Editable resolved output */}
          <div
            style={{ display: "flex", flexDirection: "column", minHeight: 0 }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "5px 12px",
                background: "var(--aura-surface-sunken)",
                borderBottom: "1px solid var(--aura-border-hairline)",
                fontSize: "11px",
                fontWeight: 600,
              }}
            >
              <span>Resolved Result (Editable)</span>
              <div style={{ display: "inline-flex", gap: "6px" }}>
                {ours !== null ? (
                  <button
                    type="button"
                    onClick={() => setResultText(ours)}
                    style={BTN}
                  >
                    Fill Ours
                  </button>
                ) : null}
                {theirs !== null ? (
                  <button
                    type="button"
                    onClick={() => setResultText(theirs)}
                    style={BTN}
                  >
                    Fill Theirs
                  </button>
                ) : null}
              </div>
            </div>
            <textarea
              aria-label="Resolved conflict file content"
              value={resultText}
              onChange={(e) => setResultText(e.target.value)}
              style={{
                flex: 1,
                width: "100%",
                border: "none",
                padding: "10px 12px",
                background: "var(--aura-surface-base)",
                color: "var(--aura-text-primary)",
                fontFamily: "var(--aura-font-mono)",
                fontSize: "11.5px",
                lineHeight: 1.5,
                resize: "none",
                outline: "none",
                boxSizing: "border-box",
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
