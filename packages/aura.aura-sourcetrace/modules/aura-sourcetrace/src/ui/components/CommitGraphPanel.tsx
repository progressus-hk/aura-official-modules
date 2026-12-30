import {
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckSquare,
  CloudDownload,
  GitCompare,
  GitMerge,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  UserCog,
  X,
} from "lucide-react";
import type {
  GraphCommitRow,
  GraphResponse,
  HistoryRewriteCheckpoint,
} from "../../shared/types";
import { formatRelativeTime } from "../api";

const LANE_COLORS = [
  "var(--aura-chart-1, #2563eb)",
  "var(--aura-chart-2, #10b981)",
  "var(--aura-chart-3, #f59e0b)",
  "var(--aura-chart-4, #8b5cf6)",
  "var(--aura-chart-5, #ec4899)",
  "var(--aura-chart-6, #06b6d4)",
];

const LANE_STEP = 14;
const ROW_H = 34;

function laneX(lane: number): number {
  return 10 + lane * LANE_STEP;
}

function colorFor(idx: number): string {
  return LANE_COLORS[Math.abs(idx) % LANE_COLORS.length] ?? "#2563eb";
}

function GraphSwimlaneCell({
  row,
  totalLanes,
}: {
  row: GraphCommitRow;
  totalLanes: number;
}) {
  const width = Math.max(36, Math.min(180, 20 + totalLanes * LANE_STEP));
  const midY = ROW_H / 2;
  const cx = laneX(row.lane);
  const nodeColor = colorFor(row.colorIndex);

  return (
    <svg
      width={width}
      height={ROW_H}
      viewBox={`0 0 ${width} ${ROW_H}`}
      style={{ display: "block", flexShrink: 0 }}
      aria-hidden="true"
    >
      <title>Commit graph lane</title>
      {/* Active pass-through lanes */}
      {row.activeLanes.map((l) => (
        <line
          key={`a-${l.lane}`}
          x1={laneX(l.lane)}
          y1={0}
          x2={laneX(l.lane)}
          y2={ROW_H}
          stroke={colorFor(l.colorIndex)}
          strokeWidth={1.75}
          strokeOpacity={0.75}
        />
      ))}

      {/* Incoming segments from top to commit node */}
      {row.incomingSegments.map((seg) => {
        const x1 = laneX(seg.fromLane);
        const x2 = laneX(seg.toLane);
        const stroke = colorFor(seg.colorIndex);
        const segKey = `in-${seg.fromLane}-${seg.toLane}-${seg.colorIndex}`;
        if (x1 === x2) {
          return (
            <line
              key={segKey}
              x1={x1}
              y1={0}
              x2={x2}
              y2={midY}
              stroke={stroke}
              strokeWidth={1.75}
            />
          );
        }
        return (
          <path
            key={segKey}
            d={`M ${x1} 0 C ${x1} ${midY * 0.65}, ${x2} ${midY * 0.35}, ${x2} ${midY}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.75}
          />
        );
      })}

      {/* Outgoing segments from commit node to bottom */}
      {row.outgoingSegments.map((seg) => {
        const x1 = laneX(seg.fromLane);
        const x2 = laneX(seg.toLane);
        const stroke = colorFor(seg.colorIndex);
        const segKey = `out-${seg.fromLane}-${seg.toLane}-${seg.colorIndex}`;
        if (x1 === x2) {
          return (
            <line
              key={segKey}
              x1={x1}
              y1={midY}
              x2={x2}
              y2={ROW_H}
              stroke={stroke}
              strokeWidth={1.75}
            />
          );
        }
        return (
          <path
            key={segKey}
            d={`M ${x1} ${midY} C ${x1} ${midY + (ROW_H - midY) * 0.65}, ${x2} ${midY + (ROW_H - midY) * 0.35}, ${x2} ${ROW_H}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.75}
          />
        );
      })}

      {/* Commit node dot */}
      {row.isHead ? (
        <circle
          cx={cx}
          cy={midY}
          r={6}
          fill="var(--aura-surface-base)"
          stroke={nodeColor}
          strokeWidth={2.2}
        />
      ) : null}
      <circle
        cx={cx}
        cy={midY}
        r={row.parents.length > 1 ? 4.2 : 3.5}
        fill={row.parents.length > 1 ? "var(--aura-surface-base)" : nodeColor}
        stroke={nodeColor}
        strokeWidth={1.8}
      />
    </svg>
  );
}

export type CommitGraphPanelProps = {
  graph: GraphResponse | null;
  loading: boolean;
  searchQuery: string;
  scopeSubpath: string | null;
  selectedSha: string | null;
  checkedShas: string[];
  latestUndo: HistoryRewriteCheckpoint | null;
  syncingAction: "fetch" | "pull" | "push" | null;
  onSearchChange: (q: string) => void;
  onClearScope: () => void;
  onRefresh: () => void;
  onLoadMore: () => void;
  onSelectCommit: (sha: string) => void;
  onToggleChecked: (sha: string) => void;
  onClearChecked: () => void;
  onOpenChanges: () => void;
  onOpenEditMessage: (sha: string) => void;
  onOpenEditIdentity: (shas: string[]) => void;
  onOpenSquash: (shas: string[]) => void;
  onCompareSelected: (shaA: string, shaB: string) => void;
  onUndoLastRewrite: () => void;
  onSync: (action: "fetch" | "pull" | "push") => void;
};

export function CommitGraphPanel({
  graph,
  loading,
  searchQuery,
  scopeSubpath,
  selectedSha,
  checkedShas,
  latestUndo,
  syncingAction,
  onSearchChange,
  onClearScope,
  onRefresh,
  onLoadMore,
  onSelectCommit,
  onToggleChecked,
  onClearChecked,
  onOpenChanges,
  onOpenEditMessage,
  onOpenEditIdentity,
  onOpenSquash,
  onCompareSelected,
  onUndoLastRewrite,
  onSync,
}: CommitGraphPanelProps) {
  const checkedSet = new Set(checkedShas);
  const wipTotal = graph
    ? graph.wip.stagedCount +
      graph.wip.unstagedCount +
      graph.wip.untrackedCount +
      graph.wip.conflictedCount
    : 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        minWidth: 0,
        background: "var(--aura-surface-base)",
      }}
    >
      {/* Top toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "6px",
          padding: "8px 10px",
          borderBottom: "1px solid var(--aura-border-default)",
          flexWrap: "wrap",
          flexShrink: 0,
        }}
      >
        <div
          style={{
            position: "relative",
            flex: "1 1 180px",
            minWidth: "140px",
            display: "flex",
            alignItems: "center",
          }}
        >
          <Search
            size={12}
            style={{
              position: "absolute",
              left: "8px",
              color: "var(--aura-text-tertiary)",
              pointerEvents: "none",
            }}
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Filter commits by message..."
            style={{
              width: "100%",
              padding: "5px 24px 5px 26px",
              borderRadius: "7px",
              border: "1px solid var(--aura-border-control)",
              background: "var(--aura-surface-sunken)",
              color: "var(--aura-text-primary)",
              fontSize: "12px",
              boxSizing: "border-box",
            }}
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => onSearchChange("")}
              style={{
                position: "absolute",
                right: "6px",
                border: "none",
                background: "transparent",
                color: "var(--aura-text-muted)",
                cursor: "pointer",
                padding: "2px",
              }}
            >
              <X size={11} />
            </button>
          ) : null}
        </div>

        {scopeSubpath ? (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              padding: "3px 7px",
              borderRadius: "999px",
              background: "var(--aura-accent-select-bg)",
              color: "var(--aura-accent-select-fg)",
              fontSize: "11px",
              fontFamily: "var(--aura-font-mono)",
            }}
          >
            scope: {scopeSubpath}
            <button
              type="button"
              onClick={onClearScope}
              title="Clear path scope"
              style={{
                border: "none",
                background: "transparent",
                color: "inherit",
                cursor: "pointer",
                padding: 0,
                display: "inline-flex",
              }}
            >
              <X size={11} />
            </button>
          </span>
        ) : null}

        <div
          style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}
        >
          <button
            type="button"
            disabled={syncingAction !== null}
            onClick={() => onSync("fetch")}
            title="Git Fetch (--all)"
            style={TOOLBAR_BTN}
          >
            <CloudDownload size={12} />
            {syncingAction === "fetch" ? "..." : "Fetch"}
          </button>
          <button
            type="button"
            disabled={syncingAction !== null}
            onClick={() => onSync("pull")}
            title="Git Pull"
            style={TOOLBAR_BTN}
          >
            <ArrowDownToLine size={12} />
            {syncingAction === "pull" ? "..." : "Pull"}
          </button>
          <button
            type="button"
            disabled={syncingAction !== null}
            onClick={() => onSync("push")}
            title="Git Push"
            style={TOOLBAR_BTN}
          >
            <ArrowUpFromLine size={12} />
            {syncingAction === "push" ? "..." : "Push"}
          </button>
          {latestUndo ? (
            <button
              type="button"
              onClick={onUndoLastRewrite}
              title={`Undo: ${latestUndo.description} (restore ${latestUndo.previousHeadSha.slice(0, 7)})`}
              style={{
                ...TOOLBAR_BTN,
                borderColor: "var(--aura-warn-border)",
                background: "var(--aura-warn-surface)",
                color: "var(--aura-warn-text)",
              }}
            >
              <RotateCcw size={12} />
              Undo Rewrite
            </button>
          ) : null}
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            title="Refresh commit graph"
            style={TOOLBAR_BTN}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* Multi-select history-editing action bar */}
      {checkedShas.length > 0 ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
            padding: "6px 10px",
            background: "var(--aura-accent-select-bg)",
            borderBottom: "1px solid var(--aura-border-default)",
            fontSize: "11.5px",
            flexWrap: "wrap",
          }}
        >
          <span
            style={{
              fontWeight: 600,
              color: "var(--aura-accent-select-fg)",
            }}
          >
            {checkedShas.length} commit{checkedShas.length === 1 ? "" : "s"}{" "}
            selected
          </span>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              flexWrap: "wrap",
            }}
          >
            {checkedShas.length >= 2 ? (
              <button
                type="button"
                onClick={() => onOpenSquash(checkedShas)}
                style={PRIMARY_PILL_BTN}
              >
                <GitMerge size={12} />
                Squash ({checkedShas.length})
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => onOpenEditIdentity(checkedShas)}
              style={TOOLBAR_BTN}
            >
              <UserCog size={12} />
              Edit Author / Committer
            </button>
            {checkedShas.length === 1 && checkedShas[0] ? (
              <button
                type="button"
                onClick={() => {
                  const target = checkedShas[0];
                  if (target) onOpenEditMessage(target);
                }}
                style={TOOLBAR_BTN}
              >
                <Pencil size={12} />
                Edit Message
              </button>
            ) : null}
            {checkedShas.length === 2 && checkedShas[0] && checkedShas[1] ? (
              <button
                type="button"
                onClick={() => {
                  const first = checkedShas[0];
                  const second = checkedShas[1];
                  if (first && second) onCompareSelected(second, first);
                }}
                style={TOOLBAR_BTN}
              >
                <GitCompare size={12} />
                Compare Pair
              </button>
            ) : null}
            <button
              type="button"
              onClick={onClearChecked}
              style={{
                border: "none",
                background: "transparent",
                color: "var(--aura-text-secondary)",
                fontSize: "11.5px",
                cursor: "pointer",
              }}
            >
              Clear
            </button>
          </div>
        </div>
      ) : null}

      {/* Commit Rows */}
      <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden" }}>
        {/* Live WIP working tree synthetic row */}
        {wipTotal > 0 ? (
          <button
            type="button"
            onClick={onOpenChanges}
            style={{
              width: "100%",
              border: "none",
              display: "flex",
              alignItems: "center",
              gap: "8px",
              height: `${ROW_H}px`,
              padding: "0 10px",
              borderBottom: "1px solid var(--aura-border-hairline)",
              background: "var(--aura-accent-attention-bg)",
              cursor: "pointer",
              fontSize: "12px",
              textAlign: "left",
            }}
          >
            <span
              style={{
                width: "16px",
                textAlign: "center",
                color: "var(--aura-accent-attention-fg)",
                fontWeight: 700,
              }}
            >
              ●
            </span>
            <span
              style={{
                fontWeight: 600,
                color: "var(--aura-accent-attention-fg)",
              }}
            >
              Working Tree (WIP)
            </span>
            <span
              style={{ fontSize: "11px", color: "var(--aura-text-secondary)" }}
            >
              {graph?.wip.stagedCount ? `${graph.wip.stagedCount} staged` : ""}
              {graph?.wip.stagedCount && graph?.wip.unstagedCount ? " · " : ""}
              {graph?.wip.unstagedCount
                ? `${graph.wip.unstagedCount} modified`
                : ""}
              {graph?.wip.untrackedCount
                ? ` · ${graph.wip.untrackedCount} untracked`
                : ""}
              {graph?.wip.conflictedCount
                ? ` · ${graph.wip.conflictedCount} conflicted`
                : ""}
            </span>
          </button>
        ) : null}

        {loading && !graph ? (
          <div
            style={{
              padding: "24px",
              textAlign: "center",
              fontSize: "12px",
              color: "var(--aura-text-muted)",
            }}
          >
            Loading commit graph...
          </div>
        ) : !graph || graph.rows.length === 0 ? (
          <div
            style={{
              padding: "24px",
              textAlign: "center",
              fontSize: "12px",
              color: "var(--aura-text-muted)",
            }}
          >
            No commits found for the current filter.
          </div>
        ) : (
          graph.rows.map((row) => {
            const isSelected = row.sha === selectedSha;
            const isChecked = checkedSet.has(row.sha);

            return (
              <div
                key={row.sha}
                role="option"
                aria-selected={isSelected}
                tabIndex={0}
                onClick={() => onSelectCommit(row.sha)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectCommit(row.sha);
                  }
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  height: `${ROW_H}px`,
                  padding: "0 10px 0 6px",
                  borderBottom: "1px solid var(--aura-border-hairline)",
                  background: isSelected
                    ? "var(--aura-surface-active)"
                    : isChecked
                      ? "var(--aura-accent-select-bg)"
                      : "transparent",
                  cursor: "pointer",
                  fontSize: "12px",
                  gap: "6px",
                }}
              >
                <button
                  type="button"
                  title="Select commit for squash or identity edit"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleChecked(row.sha);
                  }}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: isChecked
                      ? "var(--aura-accent-select-fg)"
                      : "var(--aura-text-tertiary)",
                    cursor: "pointer",
                    padding: "2px",
                    display: "inline-flex",
                    flexShrink: 0,
                  }}
                >
                  {isChecked ? <CheckSquare size={13} /> : <Square size={13} />}
                </button>

                <GraphSwimlaneCell row={row} totalLanes={graph.totalLanes} />

                {/* Ref badges + Subject */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "5px",
                    flex: 1,
                    minWidth: 0,
                    overflow: "hidden",
                  }}
                >
                  {row.refs.slice(0, 3).map((ref) => (
                    <span
                      key={ref.fullName}
                      style={{
                        fontSize: "10px",
                        fontWeight: 600,
                        padding: "1px 5px",
                        borderRadius: "4px",
                        flexShrink: 0,
                        fontFamily: "var(--aura-font-mono)",
                        background:
                          ref.kind === "head"
                            ? "var(--aura-control-dark)"
                            : ref.kind === "tag"
                              ? "var(--aura-accent-attention-bg)"
                              : ref.kind === "remote"
                                ? "var(--aura-surface-chip)"
                                : "var(--aura-accent-select-bg)",
                        color:
                          ref.kind === "head"
                            ? "var(--aura-text-on-dark)"
                            : ref.kind === "tag"
                              ? "var(--aura-accent-attention-fg)"
                              : ref.kind === "remote"
                                ? "var(--aura-text-secondary)"
                                : "var(--aura-accent-select-fg)",
                      }}
                    >
                      {ref.name}
                    </span>
                  ))}
                  {row.refs.length > 3 ? (
                    <span
                      style={{
                        fontSize: "10px",
                        color: "var(--aura-text-muted)",
                        flexShrink: 0,
                      }}
                    >
                      +{row.refs.length - 3}
                    </span>
                  ) : null}
                  <span
                    style={{
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      color: "var(--aura-text-strong)",
                      fontWeight: row.isHead ? 600 : 400,
                    }}
                    title={row.subject}
                  >
                    {row.subject || "(no subject)"}
                  </span>
                </div>

                {/* Author */}
                <span
                  style={{
                    width: "104px",
                    flexShrink: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "11px",
                    color: "var(--aura-text-secondary)",
                    textAlign: "right",
                  }}
                  title={`${row.authorName} <${row.authorEmail}>`}
                >
                  {row.authorName}
                </span>

                {/* Relative Time */}
                <span
                  style={{
                    width: "56px",
                    flexShrink: 0,
                    fontSize: "11px",
                    color: "var(--aura-text-muted)",
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {formatRelativeTime(row.authorTimestamp)}
                </span>

                {/* Short SHA */}
                <code
                  style={{
                    width: "58px",
                    flexShrink: 0,
                    fontSize: "11px",
                    fontFamily: "var(--aura-font-mono)",
                    color: "var(--aura-text-tertiary)",
                    textAlign: "right",
                  }}
                >
                  {row.shortSha}
                </code>

                {/* Quick inline Edit actions */}
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "2px",
                    flexShrink: 0,
                  }}
                >
                  <button
                    type="button"
                    title="Edit commit message"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenEditMessage(row.sha);
                    }}
                    style={ICON_TINY_BTN}
                  >
                    <Pencil size={11} />
                  </button>
                  <button
                    type="button"
                    title="Edit author / committer"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenEditIdentity([row.sha]);
                    }}
                    style={ICON_TINY_BTN}
                  >
                    <UserCog size={11} />
                  </button>
                </div>
              </div>
            );
          })
        )}

        {graph?.hasMore ? (
          <div style={{ padding: "10px", textAlign: "center" }}>
            <button
              type="button"
              onClick={onLoadMore}
              disabled={loading}
              style={TOOLBAR_BTN}
            >
              {loading ? "Loading..." : "Load More Commits"}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const TOOLBAR_BTN: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "4px 8px",
  borderRadius: "6px",
  border: "1px solid var(--aura-border-control)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-strong)",
  fontSize: "11.5px",
  fontWeight: 500,
  cursor: "pointer",
};

const PRIMARY_PILL_BTN: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: "4px",
  padding: "4px 9px",
  borderRadius: "6px",
  border: "1px solid var(--aura-control-dark)",
  background: "var(--aura-control-dark)",
  color: "var(--aura-text-on-dark)",
  fontSize: "11.5px",
  fontWeight: 500,
  cursor: "pointer",
};

const ICON_TINY_BTN: React.CSSProperties = {
  border: "none",
  background: "transparent",
  color: "var(--aura-text-tertiary)",
  cursor: "pointer",
  padding: "3px",
  borderRadius: "4px",
  display: "inline-flex",
};
