import { Copy, FolderGit2, GitBranch, Plus, Sparkles, X } from "lucide-react";
import type { RepoStatusSummary, RepoTabState } from "../../shared/types";

export type RepoTabBarProps = {
  tabs: RepoTabState[];
  activeTabId: string | null;
  statusByTabId: Record<string, RepoStatusSummary | undefined>;
  onOpenRepoPicker: () => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onDuplicateTab: (tabId: string) => void;
  aiModelLabel?: string | null;
  onSelectAiModel?: (anchor?: {
    top: number;
    left: number;
    width: number;
    height: number;
  }) => void;
};

export function RepoTabBar({
  tabs,
  activeTabId,
  statusByTabId,
  onOpenRepoPicker,
  onSelectTab,
  onCloseTab,
  onDuplicateTab,
  aiModelLabel,
  onSelectAiModel,
}: RepoTabBarProps) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "4px",
        padding: "6px 10px",
        background: "var(--aura-surface-nav)",
        borderBottom: "1px solid var(--aura-border-default)",
        overflowX: "auto",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "6px",
          paddingRight: "8px",
          marginRight: "4px",
          borderRight: "1px solid var(--aura-border-hairline)",
          fontSize: "12px",
          fontWeight: 600,
          color: "var(--aura-text-strong)",
          flexShrink: 0,
        }}
      >
        <FolderGit2 size={14} />
        <span>SourceTrace</span>
      </div>

      {tabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        const status = statusByTabId[tab.tabId];
        const dirty = status ? status.files.length : 0;
        return (
          <div
            key={tab.tabId}
            role="tab"
            aria-selected={isActive}
            tabIndex={0}
            onClick={() => onSelectTab(tab.tabId)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelectTab(tab.tabId);
              }
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              padding: "4px 8px 4px 10px",
              borderRadius: "7px",
              border: isActive
                ? "1px solid var(--aura-border-control)"
                : "1px solid transparent",
              background: isActive ? "var(--aura-surface-base)" : "transparent",
              color: isActive
                ? "var(--aura-text-strong)"
                : "var(--aura-text-secondary)",
              fontSize: "12px",
              cursor: "pointer",
              flexShrink: 0,
              maxWidth: "260px",
            }}
          >
            <span
              style={{
                fontWeight: isActive ? 600 : 500,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={
                tab.scopeSubpath
                  ? `${tab.repoPath} (scoped: ${tab.scopeSubpath})`
                  : tab.repoPath
              }
            >
              {tab.label}
            </span>
            {tab.scopeSubpath ? (
              <span
                style={{
                  fontSize: "10px",
                  padding: "1px 5px",
                  borderRadius: "4px",
                  background: "var(--aura-surface-chip)",
                  color: "var(--aura-text-muted)",
                  fontFamily: "var(--aura-font-mono)",
                }}
              >
                /{tab.scopeSubpath}
              </span>
            ) : null}
            {status?.branch ? (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "3px",
                  fontSize: "10.5px",
                  padding: "1px 6px",
                  borderRadius: "999px",
                  background: "var(--aura-accent-select-bg)",
                  color: "var(--aura-accent-select-fg)",
                  fontFamily: "var(--aura-font-mono)",
                }}
              >
                <GitBranch size={10} />
                {status.branch}
              </span>
            ) : null}
            {dirty > 0 ? (
              <span
                title={`${dirty} changed file(s)`}
                style={{
                  width: "6px",
                  height: "6px",
                  borderRadius: "999px",
                  background: "var(--aura-accent-attention)",
                  flexShrink: 0,
                }}
              />
            ) : null}
            <button
              type="button"
              title="Duplicate tab"
              onClick={(e) => {
                e.stopPropagation();
                onDuplicateTab(tab.tabId);
              }}
              style={{
                border: "none",
                background: "transparent",
                color: "var(--aura-text-tertiary)",
                cursor: "pointer",
                padding: "2px",
                display: "inline-flex",
                borderRadius: "4px",
              }}
            >
              <Copy size={11} />
            </button>
            {tabs.length > 1 ? (
              <button
                type="button"
                title="Close tab"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.tabId);
                }}
                style={{
                  border: "none",
                  background: "transparent",
                  color: "var(--aura-text-tertiary)",
                  cursor: "pointer",
                  padding: "2px",
                  display: "inline-flex",
                  borderRadius: "4px",
                }}
              >
                <X size={11} />
              </button>
            ) : null}
          </div>
        );
      })}

      <button
        type="button"
        onClick={onOpenRepoPicker}
        title="Open another directory or Git repository in a new tab"
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
          padding: "4px 8px",
          borderRadius: "7px",
          border: "1px dashed var(--aura-border-control)",
          background: "transparent",
          color: "var(--aura-text-secondary)",
          fontSize: "11.5px",
          fontWeight: 500,
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        <Plus size={12} />
        Open Repo
      </button>

      {onSelectAiModel ? (
        <button
          type="button"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onSelectAiModel({
              top: r.top,
              left: r.left,
              width: r.width,
              height: r.height,
            });
          }}
          title="Select AI model for commit message drafting and commit explanations"
          style={{
            marginLeft: "auto",
            display: "inline-flex",
            alignItems: "center",
            gap: "5px",
            padding: "4px 9px",
            borderRadius: "7px",
            border: "1px solid var(--aura-border-control)",
            background: "var(--aura-surface-base)",
            color: "var(--aura-text-secondary)",
            fontSize: "11.5px",
            fontWeight: 500,
            cursor: "pointer",
            flexShrink: 0,
            maxWidth: "220px",
          }}
        >
          <Sparkles size={12} style={{ flexShrink: 0 }} />
          <span
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {aiModelLabel ? `AI: ${aiModelLabel}` : "AI: Default"}
          </span>
        </button>
      ) : null}
    </div>
  );
}
