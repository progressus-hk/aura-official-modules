import { type AuraClient, createAuraClient } from "@aura/app-sdk";
import {
  AlertCircle,
  FolderGit2,
  GitBranch,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";

type WorktreeEntry = {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  detached: boolean;
};

type ApiErrorBody = {
  error?: string;
  message?: string;
};

function detectCompactView(initViewId?: string): boolean {
  if (initViewId === "worktrees") return true;
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const queryView = params.get("view");
  if (queryView === "worktrees") return true;
  return window.location.pathname === "/tab";
}

function readErrorPayload(raw: unknown): ApiErrorBody {
  if (typeof raw === "object" && raw !== null) {
    return raw as ApiErrorBody;
  }
  return {};
}

export function App() {
  const clientRef = useRef<AuraClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = createAuraClient();
  }
  const client = clientRef.current;

  const branchInputRef = useRef<HTMLInputElement | null>(null);

  const [compact, setCompact] = useState<boolean>(() => detectCompactView());
  const [worktrees, setWorktrees] = useState<WorktreeEntry[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [removingPath, setRemovingPath] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{
    code: string;
    message: string;
  } | null>(null);
  const [showCreateForm, setShowCreateForm] = useState<boolean>(false);
  const [branch, setBranch] = useState<string>("");
  const [worktreePath, setWorktreePath] = useState<string>("");
  const [baseRef, setBaseRef] = useState<string>("");
  const [forceRemove, setForceRemove] = useState<boolean>(false);

  const loadWorktrees = useCallback(async () => {
    setLoading(true);
    setErrorState(null);
    try {
      const response = await client.backend.fetch("/api/worktrees");
      const body = (await response.json().catch(() => ({}))) as {
        worktrees?: WorktreeEntry[];
      } & ApiErrorBody;
      if (!response.ok) {
        setWorktrees([]);
        setErrorState({
          code: body.error ?? "request_failed",
          message:
            body.message ?? `Failed to load worktrees (${response.status}).`,
        });
        return;
      }
      setWorktrees(Array.isArray(body.worktrees) ? body.worktrees : []);
    } catch (error) {
      setWorktrees([]);
      setErrorState({
        code: "network_error",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    const unsubscribeCommand = client.ui.onCommand((event) => {
      if (event.commandId !== "worktree.create") return;
      const payload =
        typeof event.payload === "object" && event.payload !== null
          ? (event.payload as Record<string, unknown>)
          : null;
      if (payload) {
        if (typeof payload.branch === "string") setBranch(payload.branch);
        if (typeof payload.path === "string") setWorktreePath(payload.path);
        if (typeof payload.baseRef === "string") setBaseRef(payload.baseRef);
      }
      setShowCreateForm(true);
      queueMicrotask(() => {
        branchInputRef.current?.focus();
      });
    });

    void client
      .ready()
      .then((init) => {
        if (cancelled) return;
        setCompact(detectCompactView(init.viewId));
        return loadWorktrees();
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setErrorState({
          code: "bridge_error",
          message: error instanceof Error ? error.message : String(error),
        });
      });

    return () => {
      cancelled = true;
      unsubscribeCommand();
    };
  }, [client, loadWorktrees]);

  const handleCreate = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedBranch = branch.trim();
    const trimmedPath = worktreePath.trim();
    const trimmedBaseRef = baseRef.trim();
    if (!trimmedBranch || !trimmedPath) {
      setErrorState({
        code: "validation_error",
        message: "Both branch and worktree path are required.",
      });
      return;
    }

    setSubmitting(true);
    setErrorState(null);
    try {
      const response = await client.backend.fetch("/api/worktrees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branch: trimmedBranch,
          path: trimmedPath,
          ...(trimmedBaseRef ? { baseRef: trimmedBaseRef } : {}),
        }),
      });
      const raw = (await response.json().catch(() => ({}))) as {
        worktrees?: WorktreeEntry[];
      } & ApiErrorBody;
      if (!response.ok) {
        const err = readErrorPayload(raw);
        setErrorState({
          code: err.error ?? "create_failed",
          message:
            err.message ?? `Failed to create worktree (${response.status}).`,
        });
        return;
      }
      if (Array.isArray(raw.worktrees)) {
        setWorktrees(raw.worktrees);
      } else {
        await loadWorktrees();
      }
      setBranch("");
      setWorktreePath("");
      setBaseRef("");
      setShowCreateForm(false);
      void client.ui
        .toast({
          title: "Worktree created",
          description: `${trimmedBranch} → ${trimmedPath}`,
          variant: "success",
        })
        .catch(() => {});
    } catch (error) {
      setErrorState({
        code: "network_error",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemove = async (targetPath: string) => {
    setRemovingPath(targetPath);
    setErrorState(null);
    try {
      const response = await client.backend.fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: targetPath, force: forceRemove }),
      });
      const raw = (await response.json().catch(() => ({}))) as {
        worktrees?: WorktreeEntry[];
      } & ApiErrorBody;
      if (!response.ok) {
        const err = readErrorPayload(raw);
        setErrorState({
          code: err.error ?? "remove_failed",
          message:
            err.message ?? `Failed to remove worktree (${response.status}).`,
        });
        return;
      }
      if (Array.isArray(raw.worktrees)) {
        setWorktrees(raw.worktrees);
      } else {
        await loadWorktrees();
      }
      void client.ui
        .toast({
          title: "Worktree removed",
          description: targetPath,
          variant: "default",
        })
        .catch(() => {});
    } catch (error) {
      setErrorState({
        code: "network_error",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRemovingPath(null);
    }
  };

  const isWorkspaceMissing =
    errorState?.code === "space_root_missing" ||
    errorState?.code === "not_git_repository";

  return (
    <main
      style={{
        minHeight: "100%",
        padding: compact ? "14px" : "20px",
        background: "var(--aura-surface-base)",
        color: "var(--aura-text-primary)",
        fontFamily: "var(--aura-font-ui)",
      }}
    >
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          flexWrap: "wrap",
          marginBottom: "16px",
          paddingBottom: "12px",
          borderBottom: "1px solid var(--aura-border-default)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <div
            style={{
              width: "32px",
              height: "32px",
              borderRadius: "8px",
              background: "var(--aura-surface-chip)",
              border: "1px solid var(--aura-border-default)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--aura-text-strong)",
            }}
          >
            <FolderGit2 size={16} />
          </div>
          <div>
            <h1
              style={{
                margin: 0,
                fontSize: compact ? "15px" : "17px",
                fontWeight: 600,
                color: "var(--aura-text-strong)",
              }}
            >
              Git Worktrees
            </h1>
            <p
              style={{
                margin: 0,
                fontSize: "12px",
                color: "var(--aura-text-muted)",
              }}
            >
              Inspect, create, and remove worktrees in the attached repository
            </p>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <button
            type="button"
            onClick={() => void loadWorktrees()}
            disabled={loading}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              padding: "6px 10px",
              borderRadius: "8px",
              border: "1px solid var(--aura-border-control)",
              background: "var(--aura-surface-base)",
              color: "var(--aura-text-strong)",
              fontSize: "12px",
              fontWeight: 500,
              cursor: loading ? "not-allowed" : "pointer",
            }}
          >
            <RefreshCw size={13} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => {
              setShowCreateForm((prev) => !prev);
              if (!showCreateForm) {
                queueMicrotask(() => branchInputRef.current?.focus());
              }
            }}
            disabled={isWorkspaceMissing}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              padding: "6px 12px",
              borderRadius: "8px",
              border: "1px solid var(--aura-control-dark)",
              background: "var(--aura-control-dark)",
              color: "var(--aura-text-on-dark)",
              fontSize: "12px",
              fontWeight: 500,
              cursor: isWorkspaceMissing ? "not-allowed" : "pointer",
              opacity: isWorkspaceMissing ? 0.5 : 1,
            }}
          >
            <Plus size={13} />
            New Worktree
          </button>
        </div>
      </header>

      {isWorkspaceMissing ? (
        <section
          style={{
            padding: "18px",
            borderRadius: "12px",
            border: "1px solid var(--aura-warn-border)",
            background: "var(--aura-warn-surface)",
            color: "var(--aura-warn-text)",
            display: "flex",
            alignItems: "flex-start",
            gap: "12px",
            marginBottom: "16px",
          }}
        >
          <AlertCircle size={18} style={{ flexShrink: 0, marginTop: "2px" }} />
          <div>
            <div style={{ fontWeight: 600, fontSize: "13px" }}>
              {errorState?.code === "space_root_missing"
                ? "No workspace folder attached"
                : "Attached folder is not a Git repository"}
            </div>
            <p
              style={{
                margin: "4px 0 0",
                fontSize: "12px",
                lineHeight: 1.5,
              }}
            >
              {errorState?.code === "space_root_missing"
                ? "Attach a local Git repository folder to this Space in Workspace Settings to manage Git worktrees."
                : errorState?.message}
            </p>
          </div>
        </section>
      ) : null}

      {errorState && !isWorkspaceMissing ? (
        <div
          role="alert"
          style={{
            padding: "10px 12px",
            borderRadius: "8px",
            border: "1px solid var(--aura-warn-border)",
            background: "var(--aura-warn-surface)",
            color: "var(--aura-warn-text)",
            fontSize: "12px",
            marginBottom: "14px",
          }}
        >
          {errorState.message}
        </div>
      ) : null}

      {showCreateForm && !isWorkspaceMissing ? (
        <form
          onSubmit={(e) => void handleCreate(e)}
          style={{
            padding: "14px",
            borderRadius: "12px",
            border: "1px solid var(--aura-border-default)",
            background: "var(--aura-surface-sunken)",
            marginBottom: "16px",
            display: "grid",
            gridTemplateColumns: compact ? "1fr" : "1fr 1fr 1fr auto",
            gap: "10px",
            alignItems: "end",
          }}
        >
          <div>
            <label
              htmlFor="wt-branch"
              style={{
                display: "block",
                fontSize: "11px",
                fontWeight: 600,
                color: "var(--aura-text-secondary)",
                marginBottom: "4px",
              }}
            >
              Branch
            </label>
            <input
              id="wt-branch"
              ref={branchInputRef}
              type="text"
              value={branch}
              onChange={(e) => {
                const next = e.target.value;
                setBranch(next);
                if (!worktreePath) {
                  const slug = next
                    .trim()
                    .replace(/[^a-zA-Z0-9._-]+/g, "-")
                    .replace(/^-+|-+$/g, "");
                  if (slug) {
                    setWorktreePath(`.worktrees/${slug}`);
                  }
                }
              }}
              placeholder="feature/my-branch"
              required
              style={{
                width: "100%",
                padding: "6px 10px",
                borderRadius: "8px",
                border: "1px solid var(--aura-border-control)",
                background: "var(--aura-surface-base)",
                fontSize: "12px",
              }}
            />
          </div>

          <div>
            <label
              htmlFor="wt-path"
              style={{
                display: "block",
                fontSize: "11px",
                fontWeight: 600,
                color: "var(--aura-text-secondary)",
                marginBottom: "4px",
              }}
            >
              Worktree Path
            </label>
            <input
              id="wt-path"
              type="text"
              value={worktreePath}
              onChange={(e) => setWorktreePath(e.target.value)}
              placeholder=".worktrees/my-branch"
              required
              style={{
                width: "100%",
                padding: "6px 10px",
                borderRadius: "8px",
                border: "1px solid var(--aura-border-control)",
                background: "var(--aura-surface-base)",
                fontSize: "12px",
                fontFamily: "var(--aura-font-mono)",
              }}
            />
          </div>

          <div>
            <label
              htmlFor="wt-base-ref"
              style={{
                display: "block",
                fontSize: "11px",
                fontWeight: 600,
                color: "var(--aura-text-secondary)",
                marginBottom: "4px",
              }}
            >
              Base Ref (optional)
            </label>
            <input
              id="wt-base-ref"
              type="text"
              value={baseRef}
              onChange={(e) => setBaseRef(e.target.value)}
              placeholder="main"
              style={{
                width: "100%",
                padding: "6px 10px",
                borderRadius: "8px",
                border: "1px solid var(--aura-border-control)",
                background: "var(--aura-surface-base)",
                fontSize: "12px",
              }}
            />
          </div>

          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="submit"
              disabled={submitting}
              style={{
                padding: "7px 14px",
                borderRadius: "8px",
                border: "1px solid var(--aura-control-dark)",
                background: "var(--aura-control-dark)",
                color: "var(--aura-text-on-dark)",
                fontSize: "12px",
                fontWeight: 500,
                cursor: submitting ? "not-allowed" : "pointer",
              }}
            >
              {submitting ? "Creating..." : "Create"}
            </button>
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              style={{
                padding: "7px 10px",
                borderRadius: "8px",
                border: "1px solid var(--aura-border-control)",
                background: "var(--aura-surface-base)",
                color: "var(--aura-text-secondary)",
                fontSize: "12px",
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {!isWorkspaceMissing ? (
        <section
          style={{
            borderRadius: "12px",
            border: "1px solid var(--aura-border-default)",
            overflow: "hidden",
            background: "var(--aura-surface-base)",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "10px 14px",
              background: "var(--aura-surface-sunken)",
              borderBottom: "1px solid var(--aura-border-default)",
              fontSize: "12px",
            }}
          >
            <span style={{ fontWeight: 600, color: "var(--aura-text-strong)" }}>
              Active Worktrees ({worktrees.length})
            </span>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "11px",
                color: "var(--aura-text-muted)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={forceRemove}
                onChange={(e) => setForceRemove(e.target.checked)}
              />
              Force remove
            </label>
          </div>

          {loading ? (
            <div
              style={{
                padding: "24px",
                textAlign: "center",
                fontSize: "12px",
                color: "var(--aura-text-muted)",
              }}
            >
              Loading worktrees...
            </div>
          ) : worktrees.length === 0 ? (
            <div
              style={{
                padding: "24px",
                textAlign: "center",
                fontSize: "12px",
                color: "var(--aura-text-muted)",
              }}
            >
              No worktrees found in this repository.
            </div>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontSize: "12px",
                }}
              >
                <thead>
                  <tr
                    style={{
                      textAlign: "left",
                      color: "var(--aura-text-muted)",
                      borderBottom: "1px solid var(--aura-border-default)",
                    }}
                  >
                    <th style={{ padding: "8px 14px", fontWeight: 500 }}>
                      Branch
                    </th>
                    <th style={{ padding: "8px 14px", fontWeight: 500 }}>
                      HEAD
                    </th>
                    <th style={{ padding: "8px 14px", fontWeight: 500 }}>
                      Path
                    </th>
                    <th
                      style={{
                        padding: "8px 14px",
                        fontWeight: 500,
                        textAlign: "right",
                      }}
                    >
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {worktrees.map((wt, index) => {
                    const isPrimary = index === 0;
                    const isRemoving = removingPath === wt.path;
                    return (
                      <tr
                        key={wt.path}
                        style={{
                          borderBottom:
                            index < worktrees.length - 1
                              ? "1px solid var(--aura-border-hairline)"
                              : "none",
                        }}
                      >
                        <td style={{ padding: "10px 14px" }}>
                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              fontWeight: 500,
                              color: "var(--aura-text-strong)",
                            }}
                          >
                            <GitBranch size={13} />
                            <span>
                              {wt.branch ??
                                (wt.detached
                                  ? "detached"
                                  : wt.bare
                                    ? "bare"
                                    : "unknown")}
                            </span>
                            {isPrimary ? (
                              <span
                                style={{
                                  fontSize: "10px",
                                  padding: "1px 6px",
                                  borderRadius: "9999px",
                                  background: "var(--aura-accent-select-bg)",
                                  color: "var(--aura-accent-select-fg)",
                                }}
                              >
                                primary
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td
                          style={{
                            padding: "10px 14px",
                            fontFamily: "var(--aura-font-mono)",
                            fontSize: "11px",
                            color: "var(--aura-text-secondary)",
                          }}
                        >
                          {wt.head ? wt.head.slice(0, 7) : "—"}
                        </td>
                        <td
                          style={{
                            padding: "10px 14px",
                            fontFamily: "var(--aura-font-mono)",
                            fontSize: "11px",
                            color: "var(--aura-text-secondary)",
                            wordBreak: "break-all",
                          }}
                        >
                          {wt.path}
                        </td>
                        <td
                          style={{
                            padding: "10px 14px",
                            textAlign: "right",
                          }}
                        >
                          {isPrimary ? (
                            <span
                              style={{
                                fontSize: "11px",
                                color: "var(--aura-text-tertiary)",
                              }}
                            >
                              —
                            </span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleRemove(wt.path)}
                              disabled={isRemoving}
                              title={`Remove worktree ${wt.path}`}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "4px",
                                padding: "4px 8px",
                                borderRadius: "6px",
                                border: "1px solid var(--aura-border-control)",
                                background: "var(--aura-surface-base)",
                                color: "var(--aura-text-secondary)",
                                fontSize: "11px",
                                cursor: isRemoving ? "not-allowed" : "pointer",
                              }}
                            >
                              <Trash2 size={12} />
                              {isRemoving ? "Removing..." : "Remove"}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </main>
  );
}

const rootEl =
  typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(<App />);
}
