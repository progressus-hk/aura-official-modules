import {
  type AuraClient,
  type AuraModelSelection,
  createAuraClient,
} from "@aura/app-sdk";
import {
  AlertCircle,
  ArrowLeftRight,
  FileClock,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type {
  CommitDetails,
  ContributorEntry,
  GraphResponse,
  ParsedDiffFile,
  RepoStatusSummary,
  RepoTabState,
  SourceTracePanel,
} from "../shared/types";
import {
  ApiRequestError,
  formatIsoWithTimezone,
  type PersistedTabsPayload,
  SourceTraceApi,
  TABS_STATE_KEY,
} from "./api";
import {
  type ArtifactConflictParams,
  ArtifactConflictView,
  type ArtifactDiffParams,
  ArtifactDiffView,
} from "./components/ArtifactTabViews";
import { CommitGraphPanel } from "./components/CommitGraphPanel";
import { CommitInspector } from "./components/CommitInspector";
import {
  EditIdentityModal,
  EditMessageModal,
  SquashCommitsModal,
} from "./components/HistoryEditModals";
import { RepoTabBar } from "./components/RepoTabBar";
import {
  BlameHistoryPanel,
  RefsManagementPanel,
  SearchComparePanel,
  WorkingTreePanel,
} from "./components/SecondaryPanels";

function detectInitialPanel(initViewId?: string): SourceTracePanel {
  const view =
    initViewId ??
    (typeof window !== "undefined"
      ? (new URLSearchParams(window.location.search).get("view") ?? undefined)
      : undefined);
  if (view === "inspector") return "blame";
  return "graph";
}

function makeDefaultTab(panel: SourceTracePanel = "graph"): RepoTabState {
  return {
    tabId: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    repoPath: ".",
    scopeSubpath: null,
    label: "Workspace Root",
    activePanel: panel,
    selectedCommitSha: null,
    selectedFilePath: null,
    undoStack: [],
  };
}

function parseDynamicArtifactParams(
  raw: Record<string, unknown> | undefined,
): ArtifactDiffParams | ArtifactConflictParams | null {
  if (!raw || typeof raw.mode !== "string") return null;
  if (
    raw.mode === "diff" &&
    typeof raw.repoPath === "string" &&
    typeof raw.filePath === "string"
  ) {
    return {
      mode: "diff",
      repoPath: raw.repoPath,
      filePath: raw.filePath,
      ...(typeof raw.sha === "string" ? { sha: raw.sha } : {}),
      ...(typeof raw.baseRef === "string" ? { baseRef: raw.baseRef } : {}),
      ...(typeof raw.targetRef === "string"
        ? { targetRef: raw.targetRef }
        : {}),
      ...(typeof raw.staged === "boolean" ? { staged: raw.staged } : {}),
    };
  }
  if (
    raw.mode === "conflict" &&
    typeof raw.repoPath === "string" &&
    typeof raw.filePath === "string"
  ) {
    return {
      mode: "conflict",
      repoPath: raw.repoPath,
      filePath: raw.filePath,
    };
  }
  return null;
}

function makeArtifactSlug(
  prefix: string,
  filePath: string,
  suffix = "",
): string {
  const clean = `${prefix}_${filePath}_${suffix}`
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60);
  return clean || `${prefix}_${Date.now().toString(36)}`;
}

export function App() {
  const clientRef = useRef<AuraClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = createAuraClient();
  }
  const client = clientRef.current;
  const api = useMemo(() => new SourceTraceApi(client), [client]);

  const [ready, setReady] = useState(false);
  const [dynamicArtifactParams, setDynamicArtifactParams] = useState<
    ArtifactDiffParams | ArtifactConflictParams | null
  >(null);
  const [tabs, setTabs] = useState<RepoTabState[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);

  const [statusByTabId, setStatusByTabId] = useState<
    Record<string, RepoStatusSummary | undefined>
  >({});
  const [graph, setGraph] = useState<GraphResponse | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [checkedShas, setCheckedShas] = useState<string[]>([]);
  const [syncingAction, setSyncingAction] = useState<
    "fetch" | "pull" | "push" | null
  >(null);

  const [commitDetails, setCommitDetails] = useState<CommitDetails | null>(
    null,
  );
  const [commitDiffFiles, setCommitDiffFiles] = useState<ParsedDiffFile[]>([]);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [aiExplanation, setAiExplanation] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [contributors, setContributors] = useState<ContributorEntry[]>([]);
  const [compareSeed, setCompareSeed] = useState<{
    baseRef: string;
    targetRef: string;
  } | null>(null);
  const [blameRefSeed, setBlameRefSeed] = useState<string | null>(null);

  const [workspaceError, setWorkspaceError] = useState<{
    code: string;
    message: string;
  } | null>(null);

  // History-editing modals
  const [editMessageTarget, setEditMessageTarget] =
    useState<CommitDetails | null>(null);
  const [editIdentityShas, setEditIdentityShas] = useState<string[] | null>(
    null,
  );
  const [squashShas, setSquashShas] = useState<string[] | null>(null);
  const [modalSubmitting, setModalSubmitting] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Selected AI model (persisted via aura.state, chosen via Aura native model picker)
  const [selectedAiModel, setSelectedAiModel] =
    useState<AuraModelSelection | null>(null);
  const [selectedAiModelLabel, setSelectedAiModelLabel] = useState<
    string | null
  >(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.tabId === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId],
  );

  const toast = useCallback(
    (title: string, variant: "default" | "success" | "error" = "default") => {
      void client.ui.toast({ title, variant }).catch(() => {});
    },
    [client],
  );

  const persistTabs = useCallback(
    (nextTabs: RepoTabState[], nextActiveId: string | null) => {
      const payload: PersistedTabsPayload = {
        tabs: nextTabs,
        activeTabId: nextActiveId,
      };
      void client.state.set(TABS_STATE_KEY, payload).catch(() => {});
    },
    [client],
  );

  const updateActiveTab = useCallback(
    (updater: (tab: RepoTabState) => RepoTabState) => {
      setTabs((prev) => {
        const next = prev.map((t) =>
          t.tabId === activeTab?.tabId ? updater(t) : t,
        );
        persistTabs(next, activeTab?.tabId ?? null);
        return next;
      });
    },
    [activeTab?.tabId, persistTabs],
  );

  // Boot SDK & restore persisted tabs from aura.state
  useEffect(() => {
    let cancelled = false;
    void client
      .ready()
      .then(async (init) => {
        if (cancelled) return;
        const parsedArtifact = parseDynamicArtifactParams(init.params);
        if (parsedArtifact) {
          setDynamicArtifactParams(parsedArtifact);
          setReady(true);
          return;
        }
        const defaultPanel = detectInitialPanel(init.viewId);
        const [saved, savedModel, modelList] = await Promise.all([
          client.state
            .get<PersistedTabsPayload>(TABS_STATE_KEY)
            .catch(() => null),
          client.state
            .get<AuraModelSelection>("sourcetrace.aiModel")
            .catch(() => null),
          client.ai.listModels().catch(() => null),
        ]);
        if (savedModel?.providerId && savedModel?.model) {
          setSelectedAiModel(savedModel);
          const matched = modelList?.models.find(
            (m) =>
              m.providerId === savedModel.providerId &&
              m.model === savedModel.model,
          );
          setSelectedAiModelLabel(matched?.label ?? savedModel.model);
        }

        if (saved && Array.isArray(saved.tabs) && saved.tabs.length > 0) {
          setTabs(saved.tabs);
          setActiveTabId(saved.activeTabId ?? saved.tabs[0]?.tabId ?? null);
        } else {
          // Try auto-discovering workspace repos to open the best initial tab
          let initialTab = makeDefaultTab(defaultPanel);
          try {
            const discovered = await api.discoverRepos(3);
            const firstRepo = discovered.repos[0];
            if (firstRepo) {
              initialTab = {
                ...initialTab,
                repoPath: firstRepo.repoPath,
                label: firstRepo.name,
              };
            }
          } catch (err) {
            if (
              err instanceof ApiRequestError &&
              err.code === "space_root_missing"
            ) {
              setWorkspaceError({ code: err.code, message: err.message });
            }
          }
          setTabs([initialTab]);
          setActiveTabId(initialTab.tabId);
          persistTabs([initialTab], initialTab.tabId);
        }
        setReady(true);
      })
      .catch((err) => {
        if (cancelled) return;
        setWorkspaceError({
          code: "bridge_error",
          message: err instanceof Error ? err.message : String(err),
        });
        setReady(true);
      });

    return () => {
      cancelled = true;
    };
  }, [api, client, persistTabs]);

  // Listen to live dynamic Artifact Panel tab param updates
  useEffect(() => {
    return client.ui.onParamsChange((nextParams) => {
      const parsed = parseDynamicArtifactParams(nextParams);
      if (parsed) {
        setDynamicArtifactParams(parsed);
      }
    });
  }, [client]);

  const openRepoPickerRef = useRef<() => Promise<void>>(async () => {});

  // Listen to Aura ⌘K commands
  useEffect(() => {
    return client.ui.onCommand((event) => {
      switch (event.commandId) {
        case "sourcetrace.openRepoPicker":
          void openRepoPickerRef.current();
          break;
        case "sourcetrace.showGraph":
          updateActiveTab((t) => ({ ...t, activePanel: "graph" }));
          break;
        case "sourcetrace.showChanges":
          updateActiveTab((t) => ({ ...t, activePanel: "changes" }));
          break;
        case "sourcetrace.showBlame":
          updateActiveTab((t) => ({ ...t, activePanel: "blame" }));
          break;
        case "sourcetrace.showCompare":
          updateActiveTab((t) => ({ ...t, activePanel: "compare" }));
          break;
      }
    });
  }, [client, updateActiveTab]);

  const activeTabIdVal = activeTab?.tabId ?? null;
  const activeRepoPath = activeTab?.repoPath ?? null;
  const activeScopeSubpath = activeTab?.scopeSubpath ?? null;

  // Load status + graph for active tab
  const loadActiveRepoData = useCallback(
    async (opts: { appendSkip?: number } = {}) => {
      if (!activeTabIdVal || !activeRepoPath) return;
      setGraphLoading(true);
      setWorkspaceError(null);
      try {
        const skip = opts.appendSkip ?? 0;
        const [statusRes, graphRes, contribRes] = await Promise.all([
          api.getStatus(activeRepoPath),
          api.getGraph({
            repoPath: activeRepoPath,
            path: activeScopeSubpath,
            search: searchQuery.trim() || undefined,
            limit: 80,
            skip,
          }),
          api
            .listContributors(activeRepoPath)
            .catch(() => ({ contributors: [] })),
        ]);
        setStatusByTabId((prev) => ({ ...prev, [activeTabIdVal]: statusRes }));
        setContributors(contribRes.contributors);
        if (skip > 0) {
          setGraph((prev) =>
            prev
              ? { ...graphRes, rows: [...prev.rows, ...graphRes.rows] }
              : graphRes,
          );
        } else {
          setGraph(graphRes);
        }
      } catch (err) {
        if (err instanceof ApiRequestError) {
          setWorkspaceError({ code: err.code, message: err.message });
        } else {
          setWorkspaceError({
            code: "request_failed",
            message: err instanceof Error ? err.message : String(err),
          });
        }
        setGraph(null);
      } finally {
        setGraphLoading(false);
      }
    },
    [activeTabIdVal, activeRepoPath, activeScopeSubpath, api, searchQuery],
  );

  useEffect(() => {
    if (!ready || !activeTabIdVal) return;
    setCheckedShas([]);
    setCommitDetails(null);
    setCommitDiffFiles([]);
    setAiExplanation(null);
    void loadActiveRepoData();
  }, [ready, activeTabIdVal, loadActiveRepoData]);

  // Load commit details when selectedCommitSha changes
  const loadCommitDetails = useCallback(
    async (sha: string) => {
      if (!activeTab) return;
      setDetailsLoading(true);
      setAiExplanation(null);
      try {
        const [details, diff] = await Promise.all([
          api.getCommitDetails(activeTab.repoPath, sha),
          api.getDiff({ repoPath: activeTab.repoPath, sha }),
        ]);
        setCommitDetails(details);
        setCommitDiffFiles(diff.files);
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      } finally {
        setDetailsLoading(false);
      }
    },
    [activeTab, api, toast],
  );

  const handleSelectCommit = (sha: string) => {
    updateActiveTab((t) => ({ ...t, selectedCommitSha: sha }));
    void loadCommitDetails(sha);
  };

  // Tab management
  const handleOpenRepoTab = useCallback(
    (input: {
      repoPath: string;
      scopeSubpath: string | null;
      label?: string;
    }) => {
      const newTab: RepoTabState = {
        tabId: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        repoPath: input.repoPath,
        scopeSubpath: input.scopeSubpath,
        label:
          input.label ??
          (input.repoPath === "."
            ? "Workspace Root"
            : (input.repoPath.split("/").pop() ?? input.repoPath)),
        activePanel: "graph",
        selectedCommitSha: null,
        selectedFilePath: null,
        undoStack: [],
      };
      setTabs((prev) => {
        const nextTabs = [...prev, newTab];
        persistTabs(nextTabs, newTab.tabId);
        return nextTabs;
      });
      setActiveTabId(newTab.tabId);
    },
    [persistTabs],
  );

  const handleOpenRepoPicker = useCallback(async () => {
    try {
      const discovered = await api
        .discoverRepos(4)
        .then((res) => res.repos)
        .catch(() => []);

      const CUSTOM_OPTION = "__custom__";
      const options = [
        ...discovered.map((repo) => ({
          value: repo.repoPath,
          label: `${repo.name}${repo.branch ? ` (${repo.branch})` : ""} — ${repo.repoPath}`,
        })),
        {
          value: CUSTOM_OPTION,
          label: "Custom workspace folder path…",
        },
      ];

      const result = await client.ui.showDialog({
        title: "Open Repository Tab",
        description:
          "Pick a discovered Git repository or enter any relative directory path inside this Space.",
        size: "md",
        confirmLabel: "Open Tab",
        cancelLabel: "Cancel",
        fields: [
          {
            name: "repoPath",
            type: "select",
            label: "Discovered repository",
            value: discovered[0]?.repoPath ?? CUSTOM_OPTION,
            options,
          },
          {
            name: "customPath",
            type: "text",
            label: "Custom folder or subfolder path (optional)",
            placeholder: "e.g. . or packages/web",
            description:
              "Overrides the selection above. Subfolders open scoped to that directory.",
          },
          {
            name: "label",
            type: "text",
            label: "Tab label (optional)",
            placeholder: "Defaults to folder name",
          },
        ],
      });
      if (!result.confirmed) return;

      const selectedRepo = String(result.values.repoPath ?? "").trim();
      const customPath = String(result.values.customPath ?? "").trim();
      const customLabel = String(result.values.label ?? "").trim();

      if (!customPath && selectedRepo && selectedRepo !== CUSTOM_OPTION) {
        const matched = discovered.find((r) => r.repoPath === selectedRepo);
        handleOpenRepoTab({
          repoPath: selectedRepo,
          scopeSubpath: null,
          label: customLabel || matched?.name,
        });
        return;
      }

      const targetPath = customPath || ".";
      const resolvedRoot = await api.resolveGitRoot(targetPath);
      if (resolvedRoot.isGitRepo && resolvedRoot.repoPath) {
        handleOpenRepoTab({
          repoPath: resolvedRoot.repoPath,
          scopeSubpath: resolvedRoot.scopeSubpath ?? null,
          label:
            customLabel ||
            (targetPath === "."
              ? "Workspace Root"
              : (targetPath.split("/").pop() ?? targetPath)),
        });
        return;
      }

      const shouldInit = await client.ui.confirm({
        title: "Initialize Git Repository?",
        message: `"${targetPath}" is not inside a Git repository. Initialize a new Git repository there and open it?`,
        confirmLabel: "Initialize Git Repo",
        cancelLabel: "Cancel",
      });
      if (!shouldInit) return;

      const initialized = await api.initRepo(targetPath);
      handleOpenRepoTab({
        repoPath: initialized.repoPath ?? targetPath,
        scopeSubpath: null,
        label:
          customLabel ||
          (targetPath === "."
            ? "Workspace Root"
            : (targetPath.split("/").pop() ?? targetPath)),
      });
      toast(`Initialized Git repo at ${targetPath}`, "success");
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  }, [api, client, handleOpenRepoTab, toast]);

  openRepoPickerRef.current = handleOpenRepoPicker;

  const handleCloseTab = (tabId: string) => {
    if (tabs.length <= 1) return;
    const idx = tabs.findIndex((t) => t.tabId === tabId);
    const nextTabs = tabs.filter((t) => t.tabId !== tabId);
    const nextActive =
      activeTabId === tabId
        ? (nextTabs[Math.max(0, idx - 1)]?.tabId ?? nextTabs[0]?.tabId ?? null)
        : activeTabId;
    setTabs(nextTabs);
    setActiveTabId(nextActive);
    persistTabs(nextTabs, nextActive);
  };

  const handleDuplicateTab = (tabId: string) => {
    const src = tabs.find((t) => t.tabId === tabId);
    if (!src) return;
    const dup: RepoTabState = {
      ...src,
      tabId: `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    };
    const nextTabs = [...tabs, dup];
    setTabs(nextTabs);
    setActiveTabId(dup.tabId);
    persistTabs(nextTabs, dup.tabId);
  };

  const openDiffInArtifactPanel = useCallback(
    async (input: { filePath: string; sha?: string; staged?: boolean }) => {
      if (!activeTab) return;
      const base = input.filePath.split("/").pop() ?? input.filePath;
      const suffix = input.sha
        ? input.sha.slice(0, 7)
        : input.staged
          ? "staged"
          : "wt";
      try {
        await client.ui.openArtifactTab({
          ephemeral: true,
          viewId: makeArtifactSlug("diff", input.filePath, suffix),
          title: `Diff: ${base}`,
          icon: "file-diff",
          viewPath: "/?view=diff",
          params: {
            mode: "diff",
            repoPath: activeTab.repoPath,
            filePath: input.filePath,
            ...(input.sha ? { sha: input.sha } : {}),
            ...(input.staged !== undefined ? { staged: input.staged } : {}),
          },
        });
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [activeTab, client, toast],
  );

  const openConflictInArtifactPanel = useCallback(
    async (filePath: string) => {
      if (!activeTab) return;
      const base = filePath.split("/").pop() ?? filePath;
      try {
        await client.ui.openArtifactTab({
          ephemeral: true,
          viewId: makeArtifactSlug("conflict", filePath),
          title: `Conflict: ${base}`,
          icon: "git-merge",
          viewPath: "/?view=conflict",
          params: {
            mode: "conflict",
            repoPath: activeTab.repoPath,
            filePath,
          },
        });
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [activeTab, client, toast],
  );

  // History Rewrite Handlers (prefer native Aura-side Dialog via client.ui.showDialog,
  // falling back to local modal only if dialog host is unavailable)
  const openEditMessageBySha = async (sha: string) => {
    if (!activeTab) return;
    setModalError(null);
    let target: CommitDetails;
    try {
      target =
        commitDetails && commitDetails.sha === sha
          ? commitDetails
          : await api.getCommitDetails(activeTab.repoPath, sha);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
      return;
    }

    try {
      const dialogRes = await client.ui.showDialog({
        title: `Edit Commit Message (${target.shortSha})`,
        description:
          "Rewrites the commit message cleanly via pure-Git object plumbing and saves an Undo checkpoint.",
        ...(target.isPushed
          ? {
              notice: {
                tone: "warning" as const,
                text: "This commit appears to be pushed to a remote. Rewriting history creates new SHAs and requires git push --force-with-lease.",
              },
            }
          : {}),
        fields: [
          {
            name: "message",
            label: "Commit Message",
            type: "textarea",
            value: target.fullMessage,
            required: true,
            mono: true,
            rows: 7,
            colSpan: 2,
          },
        ],
        confirmLabel: "Save Message",
        size: "md",
      });
      if (!dialogRes.confirmed) return;
      const nextMsg = String(dialogRes.values.message ?? "").trim();
      if (!nextMsg) return;
      const res = await api.editCommitMessage({
        repoPath: activeTab.repoPath,
        sha: target.sha,
        message: nextMsg,
      });
      updateActiveTab((t) => ({
        ...t,
        selectedCommitSha: res.newHeadSha,
        undoStack: [res.checkpoint, ...t.undoStack].slice(0, 15),
      }));
      toast(
        `Updated commit message (${res.rewrittenCount} commit${res.rewrittenCount === 1 ? "" : "s"} rewritten)`,
        "success",
      );
      await loadActiveRepoData();
      await loadCommitDetails(res.newHeadSha);
    } catch {
      // Fallback to in-iframe modal when Aura dialog host is unavailable.
      setEditMessageTarget(target);
    }
  };

  const openEditIdentityDialog = async (shas: string[]) => {
    if (!activeTab || shas.length === 0) return;
    setModalError(null);
    const isBatch = shas.length > 1;
    const bySha = new Map((graph?.rows ?? []).map((r) => [r.sha, r]));
    const firstSha = shas[0] ?? "";
    const firstDetail =
      commitDetails && commitDetails.sha === firstSha ? commitDetails : null;
    const firstRow = bySha.get(firstSha);
    const anyPushed = shas.some((s) => bySha.get(s)?.isPushed);

    try {
      const dialogRes = await client.ui.showDialog({
        title: isBatch
          ? `Edit Author & Committer (${shas.length} commits)`
          : `Edit Author & Committer (${firstSha.slice(0, 7)})`,
        description: isBatch
          ? "Leave any field blank to keep each commit's existing value."
          : "Edit author and/or committer metadata including timestamps.",
        ...(anyPushed
          ? {
              notice: {
                tone: "warning" as const,
                text: "One or more selected commits are pushed to a remote. Rewriting history requires force-with-lease push.",
              },
            }
          : {}),
        fields: [
          {
            name: "authorName",
            label: "Author Name",
            type: "text",
            value: isBatch
              ? ""
              : (firstDetail?.authorName ?? firstRow?.authorName ?? ""),
            placeholder: isBatch ? "(unchanged)" : "Jane Doe",
            colSpan: 1,
          },
          {
            name: "authorEmail",
            label: "Author Email",
            type: "email",
            value: isBatch
              ? ""
              : (firstDetail?.authorEmail ?? firstRow?.authorEmail ?? ""),
            placeholder: isBatch ? "(unchanged)" : "jane@example.com",
            colSpan: 1,
          },
          {
            name: "authorDate",
            label: "Author Date (ISO-8601 or Unix)",
            type: "text",
            mono: true,
            value: isBatch
              ? ""
              : formatIsoWithTimezone(
                  firstDetail?.authorTimestamp ??
                    firstRow?.authorTimestamp ??
                    0,
                  firstDetail?.authorTimezone ?? "+0000",
                ),
            placeholder: "2026-12-17T10:30:00+08:00",
            colSpan: 2,
          },
          {
            name: "syncCommitterToAuthor",
            label: "Sync Committer identical to Author (name, email & date)",
            type: "checkbox",
            value: false,
            colSpan: 2,
          },
          {
            name: "committerName",
            label: "Committer Name",
            type: "text",
            value: isBatch
              ? ""
              : (firstDetail?.committerName ?? firstRow?.committerName ?? ""),
            placeholder: isBatch ? "(unchanged)" : "Jane Doe",
            colSpan: 1,
          },
          {
            name: "committerEmail",
            label: "Committer Email",
            type: "email",
            value: isBatch
              ? ""
              : (firstDetail?.committerEmail ?? firstRow?.committerEmail ?? ""),
            placeholder: isBatch ? "(unchanged)" : "jane@example.com",
            colSpan: 1,
          },
          {
            name: "committerDate",
            label: "Committer Date (ISO-8601 or Unix)",
            type: "text",
            mono: true,
            value: isBatch
              ? ""
              : formatIsoWithTimezone(
                  firstDetail?.committerTimestamp ??
                    firstRow?.committerTimestamp ??
                    0,
                  firstDetail?.committerTimezone ?? "+0000",
                ),
            placeholder: "2026-12-17T10:30:00+08:00",
            colSpan: 2,
          },
        ],
        confirmLabel: "Apply Identity",
        size: "md",
      });
      if (!dialogRes.confirmed) return;
      const v = dialogRes.values;
      const sync = Boolean(v.syncCommitterToAuthor);
      const str = (k: string) =>
        typeof v[k] === "string" && v[k].trim() ? v[k].trim() : undefined;
      const res = await api.editCommitIdentity({
        repoPath: activeTab.repoPath,
        shas,
        authorName: str("authorName"),
        authorEmail: str("authorEmail"),
        authorDate: str("authorDate"),
        syncCommitterToAuthor: sync,
        ...(sync
          ? {}
          : {
              committerName: str("committerName"),
              committerEmail: str("committerEmail"),
              committerDate: str("committerDate"),
            }),
      });
      updateActiveTab((t) => ({
        ...t,
        selectedCommitSha: res.newHeadSha,
        undoStack: [res.checkpoint, ...t.undoStack].slice(0, 15),
      }));
      setCheckedShas([]);
      toast(
        `Updated identity (${res.rewrittenCount} commit${res.rewrittenCount === 1 ? "" : "s"} rewritten)`,
        "success",
      );
      await loadActiveRepoData();
      await loadCommitDetails(res.newHeadSha);
    } catch {
      setEditIdentityShas(shas);
    }
  };

  const openSquashDialog = async (shas: string[]) => {
    if (!activeTab || !graph || shas.length < 2) return;
    setModalError(null);
    const set = new Set(shas);
    const ordered = graph.rows.filter((r) => set.has(r.sha)).reverse();
    if (ordered.length < 2) return;
    const oldest = ordered[0];
    const newest = ordered[ordered.length - 1];
    const anyPushed = ordered.some((c) => c.isPushed);

    try {
      const dialogRes = await client.ui.showDialog({
        title: `Squash ${ordered.length} Commits`,
        description: ordered
          .map((c) => `${c.shortSha} ${c.subject}`)
          .join(" → "),
        ...(anyPushed
          ? {
              notice: {
                tone: "warning" as const,
                text: "One or more selected commits are pushed to a remote. Squashing creates a new SHA and requires force-with-lease push.",
              },
            }
          : {}),
        fields: [
          {
            name: "message",
            label: "Combined Commit Message",
            type: "textarea",
            value: ordered.map((c) => c.subject).join("\n\n"),
            required: true,
            mono: true,
            rows: 5,
            colSpan: 2,
          },
          {
            name: "authorName",
            label: "Author Name",
            type: "text",
            value: oldest?.authorName ?? "",
            colSpan: 1,
          },
          {
            name: "authorEmail",
            label: "Author Email",
            type: "email",
            value: oldest?.authorEmail ?? "",
            colSpan: 1,
          },
          {
            name: "committerName",
            label: "Committer Name",
            type: "text",
            value: newest?.committerName ?? "",
            colSpan: 1,
          },
          {
            name: "committerEmail",
            label: "Committer Email",
            type: "email",
            value: newest?.committerEmail ?? "",
            colSpan: 1,
          },
        ],
        confirmLabel: `Squash ${ordered.length} Commits`,
        size: "md",
      });
      if (!dialogRes.confirmed) return;
      const v = dialogRes.values;
      const str = (k: string) =>
        typeof v[k] === "string" && v[k].trim() ? v[k].trim() : undefined;
      const res = await api.squashCommits({
        repoPath: activeTab.repoPath,
        shas: ordered.map((c) => c.sha),
        message: String(v.message ?? ""),
        authorName: str("authorName"),
        authorEmail: str("authorEmail"),
        committerName: str("committerName"),
        committerEmail: str("committerEmail"),
      });
      updateActiveTab((t) => ({
        ...t,
        selectedCommitSha: res.newHeadSha,
        undoStack: [res.checkpoint, ...t.undoStack].slice(0, 15),
      }));
      setCheckedShas([]);
      toast(`Squashed ${ordered.length} commits`, "success");
      await loadActiveRepoData();
      await loadCommitDetails(res.newHeadSha);
    } catch {
      setSquashShas(shas);
    }
  };

  const handleEditMessageSubmit = async (message: string) => {
    if (!activeTab || !editMessageTarget) return;
    setModalSubmitting(true);
    setModalError(null);
    try {
      const res = await api.editCommitMessage({
        repoPath: activeTab.repoPath,
        sha: editMessageTarget.sha,
        message,
      });
      updateActiveTab((t) => ({
        ...t,
        selectedCommitSha: res.newHeadSha,
        undoStack: [res.checkpoint, ...t.undoStack].slice(0, 15),
      }));
      setEditMessageTarget(null);
      toast(
        `Updated commit message (${res.rewrittenCount} commit${res.rewrittenCount === 1 ? "" : "s"} rewritten)`,
        "success",
      );
      await loadActiveRepoData();
      await loadCommitDetails(res.newHeadSha);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleEditIdentitySubmit = async (payload: {
    shas: string[];
    authorName?: string;
    authorEmail?: string;
    authorDate?: string;
    committerName?: string;
    committerEmail?: string;
    committerDate?: string;
    syncCommitterToAuthor?: boolean;
  }) => {
    if (!activeTab) return;
    setModalSubmitting(true);
    setModalError(null);
    try {
      const res = await api.editCommitIdentity({
        repoPath: activeTab.repoPath,
        ...payload,
      });
      updateActiveTab((t) => ({
        ...t,
        selectedCommitSha: res.newHeadSha,
        undoStack: [res.checkpoint, ...t.undoStack].slice(0, 15),
      }));
      setEditIdentityShas(null);
      setCheckedShas([]);
      toast(
        `Updated identity (${res.rewrittenCount} commit${res.rewrittenCount === 1 ? "" : "s"} rewritten)`,
        "success",
      );
      await loadActiveRepoData();
      await loadCommitDetails(res.newHeadSha);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleSquashSubmit = async (payload: {
    shas: string[];
    message: string;
    authorName?: string;
    authorEmail?: string;
    committerName?: string;
    committerEmail?: string;
  }) => {
    if (!activeTab) return;
    setModalSubmitting(true);
    setModalError(null);
    try {
      const res = await api.squashCommits({
        repoPath: activeTab.repoPath,
        ...payload,
      });
      updateActiveTab((t) => ({
        ...t,
        selectedCommitSha: res.newHeadSha,
        undoStack: [res.checkpoint, ...t.undoStack].slice(0, 15),
      }));
      setSquashShas(null);
      setCheckedShas([]);
      toast(`Squashed ${payload.shas.length} commits`, "success");
      await loadActiveRepoData();
      await loadCommitDetails(res.newHeadSha);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleUndoLastRewrite = async () => {
    if (!activeTab || activeTab.undoStack.length === 0) return;
    const latest = activeTab.undoStack[0]!;
    try {
      await api.undoRewrite({
        repoPath: activeTab.repoPath,
        restoreSha: latest.previousHeadSha,
        expectedHeadSha: latest.newHeadSha,
      });
      updateActiveTab((t) => ({
        ...t,
        undoStack: t.undoStack.slice(1),
      }));
      toast(
        `Restored HEAD to ${latest.previousHeadSha.slice(0, 7)}`,
        "success",
      );
      await loadActiveRepoData();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSync = async (action: "fetch" | "pull" | "push") => {
    if (!activeTab) return;
    setSyncingAction(action);
    try {
      const res = await api.syncRemote({
        repoPath: activeTab.repoPath,
        action,
      });
      setStatusByTabId((prev) => ({ ...prev, [activeTab.tabId]: res.status }));
      toast(`git ${action} completed`, "success");
      await loadActiveRepoData();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSyncingAction(null);
    }
  };

  const handleSelectAiModel = useCallback(
    async (anchor?: {
      top: number;
      left: number;
      width: number;
      height: number;
    }) => {
      try {
        const result = await client.ai.selectModel({
          title: "Select AI Model for SourceTrace",
          description:
            "Choose which model powers AI Draft commit messages and AI Commit Explanations.",
          value: selectedAiModel,
          allowDefault: true,
          includeThinking: true,
          ...(anchor ? { anchor } : {}),
        });
        if (!result.confirmed) return;
        setSelectedAiModel(result.selection);
        setSelectedAiModelLabel(
          result.selection
            ? (result.model?.label ?? result.selection.model)
            : null,
        );
        if (result.selection) {
          await client.state
            .set("sourcetrace.aiModel", result.selection)
            .catch(() => {});
          toast(
            `AI model set to ${result.model?.label ?? result.selection.model}`,
            "success",
          );
        } else {
          await client.state.delete("sourcetrace.aiModel").catch(() => {});
          toast("AI model reset to Aura default", "success");
        }
      } catch (err) {
        toast(err instanceof Error ? err.message : String(err), "error");
      }
    },
    [client, selectedAiModel, toast],
  );

  const handleExplainAi = async (sha: string) => {
    if (!activeTab) return;
    setAiLoading(true);
    try {
      const res = await api.explainCommit(
        activeTab.repoPath,
        sha,
        selectedAiModel,
      );
      setAiExplanation(res.explanation);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setAiLoading(false);
    }
  };

  const handleHistoryOp = async (
    action: "cherry_pick" | "revert" | "reset_soft",
    sha: string,
  ) => {
    if (!activeTab) return;
    try {
      await api.historyOp({ repoPath: activeTab.repoPath, action, ref: sha });
      toast(
        `${action.replace("_", " ")} ${sha.slice(0, 7)} completed`,
        "success",
      );
      await loadActiveRepoData();
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const activeStatus = activeTab
    ? (statusByTabId[activeTab.tabId] ?? null)
    : null;
  const isMissingSpaceOrRepo =
    workspaceError?.code === "space_root_missing" ||
    workspaceError?.code === "not_git_repository";

  // Build commit lists for modals
  const identityCommits = useMemo(() => {
    if (!editIdentityShas) return [];
    const bySha = new Map((graph?.rows ?? []).map((r) => [r.sha, r]));
    return editIdentityShas.map((sha) => {
      if (commitDetails && commitDetails.sha === sha) {
        return {
          sha: commitDetails.sha,
          shortSha: commitDetails.shortSha,
          authorName: commitDetails.authorName,
          authorEmail: commitDetails.authorEmail,
          authorTimestamp: commitDetails.authorTimestamp,
          authorTimezone: commitDetails.authorTimezone,
          committerName: commitDetails.committerName,
          committerEmail: commitDetails.committerEmail,
          committerTimestamp: commitDetails.committerTimestamp,
          committerTimezone: commitDetails.committerTimezone,
          isPushed: commitDetails.isPushed,
        };
      }
      const row = bySha.get(sha);
      return {
        sha,
        shortSha: sha.slice(0, 7),
        authorName: row?.authorName ?? "",
        authorEmail: row?.authorEmail ?? "",
        authorTimestamp: row?.authorTimestamp ?? 0,
        committerName: row?.committerName ?? "",
        committerEmail: row?.committerEmail ?? "",
        committerTimestamp: row?.committerTimestamp ?? 0,
        isPushed: row?.isPushed ?? null,
      };
    });
  }, [editIdentityShas, graph, commitDetails]);

  const squashCommitRows = useMemo(() => {
    if (!squashShas || !graph) return [];
    const set = new Set(squashShas);
    return graph.rows.filter((r) => set.has(r.sha));
  }, [squashShas, graph]);

  // Dedicated dynamic Artifact Panel views (File Diff or Merge Conflict Studio)
  if (dynamicArtifactParams?.mode === "diff") {
    return (
      <ArtifactDiffView
        api={api}
        params={dynamicArtifactParams}
        onToast={toast}
      />
    );
  }
  if (dynamicArtifactParams?.mode === "conflict") {
    return (
      <ArtifactConflictView
        api={api}
        params={dynamicArtifactParams}
        onToast={toast}
      />
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        width: "100%",
        background: "var(--aura-surface-base)",
        color: "var(--aura-text-primary)",
        fontFamily: "var(--aura-font-ui)",
        overflow: "hidden",
      }}
    >
      {/* Multi-Tab Repo Bar */}
      <RepoTabBar
        tabs={tabs}
        activeTabId={activeTab?.tabId ?? null}
        statusByTabId={statusByTabId}
        onOpenRepoPicker={() => void handleOpenRepoPicker()}
        onSelectTab={(id) => {
          setActiveTabId(id);
          persistTabs(tabs, id);
        }}
        onCloseTab={handleCloseTab}
        onDuplicateTab={handleDuplicateTab}
        aiModelLabel={selectedAiModelLabel}
        onSelectAiModel={(anchor) => void handleSelectAiModel(anchor)}
      />

      {isMissingSpaceOrRepo ? (
        <div
          style={{
            margin: "24px auto",
            maxWidth: "560px",
            padding: "18px",
            borderRadius: "12px",
            border: "1px solid var(--aura-warn-border)",
            background: "var(--aura-warn-surface)",
            color: "var(--aura-warn-text)",
            display: "flex",
            alignItems: "flex-start",
            gap: "12px",
          }}
        >
          <AlertCircle size={18} style={{ flexShrink: 0, marginTop: "2px" }} />
          <div>
            <div style={{ fontWeight: 600, fontSize: "13px" }}>
              {workspaceError?.code === "space_root_missing"
                ? "No workspace folder attached"
                : "Selected directory is not a Git repository"}
            </div>
            <p
              style={{
                margin: "6px 0 10px",
                fontSize: "12px",
                lineHeight: 1.5,
              }}
            >
              {workspaceError?.code === "space_root_missing"
                ? "Attach a local folder to this Space in Workspace Settings to use Aura SourceTrace."
                : "Use Open Repo above to select any Git repository directory inside this Space or initialize one."}
            </p>
            {workspaceError?.code !== "space_root_missing" ? (
              <button
                type="button"
                onClick={() => void handleOpenRepoPicker()}
                style={{
                  padding: "6px 12px",
                  borderRadius: "7px",
                  border: "1px solid var(--aura-control-dark)",
                  background: "var(--aura-control-dark)",
                  color: "var(--aura-text-on-dark)",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Choose Directory in Workspace
              </button>
            ) : null}
          </div>
        </div>
      ) : activeTab ? (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "52px 1fr",
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
          }}
        >
          {/* Left Navigation Rail */}
          <nav
            aria-label="SourceTrace Panels"
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "6px",
              padding: "10px 4px",
              borderRight: "1px solid var(--aura-border-default)",
              background: "var(--aura-surface-nav)",
            }}
          >
            {(
              [
                { id: "graph", label: "Graph", icon: GitCommitHorizontal },
                { id: "changes", label: "Changes", icon: FileDiff },
                { id: "blame", label: "Blame", icon: FileClock },
                { id: "refs", label: "Refs", icon: GitBranch },
                { id: "compare", label: "Compare", icon: ArrowLeftRight },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              const isActive = activeTab.activePanel === item.id;
              // Dedicated dynamic Artifact Panel views (File Diff or Merge Conflict Studio)
              if (dynamicArtifactParams?.mode === "diff") {
                return (
                  <ArtifactDiffView
                    api={api}
                    params={dynamicArtifactParams}
                    onToast={toast}
                  />
                );
              }
              if (dynamicArtifactParams?.mode === "conflict") {
                return (
                  <ArtifactConflictView
                    api={api}
                    params={dynamicArtifactParams}
                    onToast={toast}
                  />
                );
              }

              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  onClick={() =>
                    updateActiveTab((t) => ({ ...t, activePanel: item.id }))
                  }
                  style={{
                    width: "40px",
                    height: "40px",
                    borderRadius: "8px",
                    border: isActive
                      ? "1px solid var(--aura-border-control)"
                      : "1px solid transparent",
                    background: isActive
                      ? "var(--aura-surface-base)"
                      : "transparent",
                    color: isActive
                      ? "var(--aura-text-strong)"
                      : "var(--aura-text-muted)",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "2px",
                    cursor: "pointer",
                    fontSize: "9px",
                    fontWeight: isActive ? 600 : 400,
                  }}
                >
                  <Icon size={15} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Main Active Panel */}
          <main style={{ minWidth: 0, minHeight: 0, overflow: "hidden" }}>
            {activeTab.activePanel === "graph" ? (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: commitDetails
                    ? "1.25fr 1fr"
                    : "1fr 380px",
                  height: "100%",
                  minHeight: 0,
                }}
              >
                <div
                  style={{
                    borderRight: "1px solid var(--aura-border-default)",
                    minWidth: 0,
                    minHeight: 0,
                    overflow: "hidden",
                  }}
                >
                  <CommitGraphPanel
                    graph={graph}
                    loading={graphLoading}
                    searchQuery={searchQuery}
                    scopeSubpath={activeTab.scopeSubpath}
                    selectedSha={activeTab.selectedCommitSha}
                    checkedShas={checkedShas}
                    latestUndo={activeTab.undoStack[0] ?? null}
                    syncingAction={syncingAction}
                    onSearchChange={setSearchQuery}
                    onClearScope={() =>
                      updateActiveTab((t) => ({ ...t, scopeSubpath: null }))
                    }
                    onRefresh={() => void loadActiveRepoData()}
                    onLoadMore={() =>
                      void loadActiveRepoData({
                        appendSkip: graph?.rows.length ?? 0,
                      })
                    }
                    onSelectCommit={handleSelectCommit}
                    onToggleChecked={(sha) =>
                      setCheckedShas((prev) =>
                        prev.includes(sha)
                          ? prev.filter((s) => s !== sha)
                          : [...prev, sha],
                      )
                    }
                    onClearChecked={() => setCheckedShas([])}
                    onOpenChanges={() =>
                      updateActiveTab((t) => ({ ...t, activePanel: "changes" }))
                    }
                    onOpenEditMessage={(sha) => void openEditMessageBySha(sha)}
                    onOpenEditIdentity={(shas) => {
                      void openEditIdentityDialog(shas);
                    }}
                    onOpenSquash={(shas) => {
                      void openSquashDialog(shas);
                    }}
                    onCompareSelected={(a, b) => {
                      setCompareSeed({ baseRef: a, targetRef: b });
                      updateActiveTab((t) => ({
                        ...t,
                        activePanel: "compare",
                      }));
                    }}
                    onUndoLastRewrite={() => void handleUndoLastRewrite()}
                    onSync={(action) => void handleSync(action)}
                  />
                </div>
                <CommitInspector
                  details={commitDetails}
                  diffFiles={commitDiffFiles}
                  loading={detailsLoading}
                  aiExplanation={aiExplanation}
                  aiLoading={aiLoading}
                  onEditMessage={(d) => {
                    void openEditMessageBySha(d.sha);
                  }}
                  onEditIdentity={(d) => {
                    void openEditIdentityDialog([d.sha]);
                  }}
                  onExplainAi={(sha) => void handleExplainAi(sha)}
                  onHistoryOp={(op, sha) => void handleHistoryOp(op, sha)}
                  onOpenBlame={(filePath, ref) => {
                    setBlameRefSeed(ref ?? null);
                    updateActiveTab((t) => ({
                      ...t,
                      selectedFilePath: filePath,
                      activePanel: "blame",
                    }));
                  }}
                  onOpenDiffInPanel={(filePath, sha) => {
                    void openDiffInArtifactPanel({ filePath, sha });
                  }}
                />
              </div>
            ) : activeTab.activePanel === "changes" ? (
              <WorkingTreePanel
                api={api}
                repoPath={activeTab.repoPath}
                status={activeStatus}
                selectedAiModel={selectedAiModel}
                onStatusUpdated={(next) =>
                  setStatusByTabId((prev) => ({
                    ...prev,
                    [activeTab.tabId]: next,
                  }))
                }
                onCommitCreated={() => void loadActiveRepoData()}
                onOpenDiffInPanel={(filePath, staged) => {
                  void openDiffInArtifactPanel({ filePath, staged });
                }}
                onOpenConflictInPanel={(filePath) => {
                  void openConflictInArtifactPanel(filePath);
                }}
                onConfirmDiscard={async (filePath) => {
                  try {
                    return await client.ui.confirm({
                      title: "Discard Changes?",
                      description: `Revert all unstaged changes in ${filePath}? This cannot be undone.`,
                      confirmLabel: "Discard",
                      tone: "danger",
                    });
                  } catch {
                    return true;
                  }
                }}
                onToast={toast}
              />
            ) : activeTab.activePanel === "blame" ? (
              <BlameHistoryPanel
                api={api}
                repoPath={activeTab.repoPath}
                initialFilePath={activeTab.selectedFilePath}
                initialRef={blameRefSeed}
                onSelectCommitInGraph={(sha) => {
                  updateActiveTab((t) => ({
                    ...t,
                    activePanel: "graph",
                    selectedCommitSha: sha,
                  }));
                  void loadCommitDetails(sha);
                }}
              />
            ) : activeTab.activePanel === "refs" ? (
              <RefsManagementPanel
                api={api}
                repoPath={activeTab.repoPath}
                onMutated={() => void loadActiveRepoData()}
                onToast={toast}
              />
            ) : (
              <SearchComparePanel
                api={api}
                repoPath={activeTab.repoPath}
                initialCompare={compareSeed}
                onSelectCommit={(sha) => {
                  updateActiveTab((t) => ({
                    ...t,
                    activePanel: "graph",
                    selectedCommitSha: sha,
                  }));
                  void loadCommitDetails(sha);
                }}
              />
            )}
          </main>
        </div>
      ) : null}

      {/* History Editing Modals */}
      {editMessageTarget ? (
        <EditMessageModal
          commit={editMessageTarget}
          submitting={modalSubmitting}
          error={modalError}
          onClose={() => setEditMessageTarget(null)}
          onSubmit={handleEditMessageSubmit}
        />
      ) : null}

      {editIdentityShas && identityCommits.length > 0 ? (
        <EditIdentityModal
          commits={identityCommits}
          currentUser={activeStatus?.currentUser ?? { name: null, email: null }}
          contributors={contributors}
          submitting={modalSubmitting}
          error={modalError}
          onClose={() => setEditIdentityShas(null)}
          onSubmit={handleEditIdentitySubmit}
        />
      ) : null}

      {squashShas && squashCommitRows.length >= 2 ? (
        <SquashCommitsModal
          commits={squashCommitRows}
          submitting={modalSubmitting}
          error={modalError}
          onClose={() => setSquashShas(null)}
          onSubmit={handleSquashSubmit}
        />
      ) : null}
    </div>
  );
}

const rootEl =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
