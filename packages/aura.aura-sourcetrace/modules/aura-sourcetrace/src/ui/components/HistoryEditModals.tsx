import { AlertTriangle, GitMerge, Pencil, UserCog, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import type {
  CommitDetails,
  ContributorEntry,
  GraphCommitRow,
} from "../../shared/types";
import { formatIsoWithTimezone } from "../api";

const MODAL_BACKDROP: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 120,
  background: "rgba(0,0,0,0.45)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "20px",
};

const MODAL_CARD: React.CSSProperties = {
  width: "min(580px, 95vw)",
  maxHeight: "88vh",
  display: "flex",
  flexDirection: "column",
  borderRadius: "12px",
  border: "1px solid var(--aura-border-default)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-primary)",
  overflow: "hidden",
  boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
};

const INPUT_STYLE: React.CSSProperties = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: "7px",
  border: "1px solid var(--aura-border-control)",
  background: "var(--aura-surface-base)",
  color: "var(--aura-text-primary)",
  fontSize: "12px",
  boxSizing: "border-box",
};

const LABEL_STYLE: React.CSSProperties = {
  display: "block",
  fontSize: "11px",
  fontWeight: 600,
  color: "var(--aura-text-secondary)",
  marginBottom: "4px",
};

function PushedWarningBanner({ isPushed }: { isPushed: boolean | null }) {
  if (!isPushed) return null;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: "8px",
        padding: "8px 10px",
        borderRadius: "8px",
        background: "var(--aura-warn-surface)",
        border: "1px solid var(--aura-warn-border)",
        color: "var(--aura-warn-text)",
        fontSize: "11.5px",
        lineHeight: 1.45,
      }}
    >
      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: "1px" }} />
      <span>
        One or more selected commits appear to be pushed to a remote. Rewriting
        history creates new commit SHAs and will require{" "}
        <code>git push --force-with-lease</code>. An instant Undo checkpoint
        will be saved.
      </span>
    </div>
  );
}

// --- 1. Edit Commit Message Modal ---

export function EditMessageModal({
  commit,
  submitting,
  error,
  onClose,
  onSubmit,
}: {
  commit: CommitDetails;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (message: string) => Promise<void>;
}) {
  const [message, setMessage] = useState(commit.fullMessage);
  const firstLineLen = (message.split("\n")[0] ?? "").length;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!message.trim()) return;
    await onSubmit(message);
  };

  return (
    <div
      style={MODAL_BACKDROP}
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      role="dialog"
      aria-modal="true"
    >
      <form
        style={MODAL_CARD}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "1px solid var(--aura-border-default)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <Pencil size={14} />
            <span style={{ fontWeight: 600, fontSize: "13.5px" }}>
              Edit Commit Message ({commit.shortSha})
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              border: "none",
              background: "transparent",
              color: "var(--aura-text-muted)",
              cursor: "pointer",
            }}
          >
            <X size={15} />
          </button>
        </div>

        <div
          style={{
            padding: "14px 16px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            overflowY: "auto",
          }}
        >
          <PushedWarningBanner isPushed={commit.isPushed} />
          {error ? (
            <div
              style={{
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

          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "4px",
              }}
            >
              <label
                htmlFor="edit-msg-textarea"
                style={{ ...LABEL_STYLE, marginBottom: 0 }}
              >
                Commit Message
              </label>
              <span
                style={{
                  fontSize: "11px",
                  fontFamily: "var(--aura-font-mono)",
                  color:
                    firstLineLen > 72
                      ? "var(--aura-warn-text)"
                      : "var(--aura-text-muted)",
                }}
              >
                subject: {firstLineLen}/72
              </span>
            </div>
            <textarea
              id="edit-msg-textarea"
              rows={7}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              required
              style={{
                ...INPUT_STYLE,
                fontFamily: "var(--aura-font-mono)",
                resize: "vertical",
                lineHeight: 1.45,
              }}
            />
          </div>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "8px",
            padding: "10px 16px",
            borderTop: "1px solid var(--aura-border-default)",
            background: "var(--aura-surface-sunken)",
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "6px 12px",
              borderRadius: "7px",
              border: "1px solid var(--aura-border-control)",
              background: "var(--aura-surface-base)",
              color: "var(--aura-text-secondary)",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || !message.trim()}
            style={{
              padding: "6px 14px",
              borderRadius: "7px",
              border: "1px solid var(--aura-control-dark)",
              background: "var(--aura-control-dark)",
              color: "var(--aura-text-on-dark)",
              fontSize: "12px",
              fontWeight: 500,
              cursor: submitting ? "not-allowed" : "pointer",
            }}
          >
            {submitting ? "Rewriting..." : "Save Message"}
          </button>
        </div>
      </form>
    </div>
  );
}

// --- 2. Edit Author & Committer Modal (Single or Batch) ---

export function EditIdentityModal({
  commits,
  currentUser,
  contributors,
  submitting,
  error,
  onClose,
  onSubmit,
}: {
  commits: Array<{
    sha: string;
    shortSha: string;
    authorName: string;
    authorEmail: string;
    authorTimestamp: number;
    authorTimezone?: string;
    committerName: string;
    committerEmail: string;
    committerTimestamp: number;
    committerTimezone?: string;
    isPushed: boolean | null;
  }>;
  currentUser: { name: string | null; email: string | null };
  contributors: ContributorEntry[];
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: {
    shas: string[];
    authorName?: string;
    authorEmail?: string;
    authorDate?: string;
    committerName?: string;
    committerEmail?: string;
    committerDate?: string;
    syncCommitterToAuthor?: boolean;
  }) => Promise<void>;
}) {
  const first = commits[0];
  const isBatch = commits.length > 1;
  const anyPushed = commits.some((c) => c.isPushed);

  const [authorName, setAuthorName] = useState(
    isBatch ? "" : (first?.authorName ?? ""),
  );
  const [authorEmail, setAuthorEmail] = useState(
    isBatch ? "" : (first?.authorEmail ?? ""),
  );
  const [authorDate, setAuthorDate] = useState(
    isBatch || !first
      ? ""
      : formatIsoWithTimezone(
          first.authorTimestamp,
          first.authorTimezone ?? "+0000",
        ),
  );

  const [syncCommitter, setSyncCommitter] = useState(false);
  const [committerName, setCommitterName] = useState(
    isBatch ? "" : (first?.committerName ?? ""),
  );
  const [committerEmail, setCommitterEmail] = useState(
    isBatch ? "" : (first?.committerEmail ?? ""),
  );
  const [committerDate, setCommitterDate] = useState(
    isBatch || !first
      ? ""
      : formatIsoWithTimezone(
          first.committerTimestamp,
          first.committerTimezone ?? "+0000",
        ),
  );

  const applyLocalUser = () => {
    if (currentUser.name) {
      setAuthorName(currentUser.name);
      setCommitterName(currentUser.name);
    }
    if (currentUser.email) {
      setAuthorEmail(currentUser.email);
      setCommitterEmail(currentUser.email);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await onSubmit({
      shas: commits.map((c) => c.sha),
      ...(authorName.trim() ? { authorName: authorName.trim() } : {}),
      ...(authorEmail.trim() ? { authorEmail: authorEmail.trim() } : {}),
      ...(authorDate.trim() ? { authorDate: authorDate.trim() } : {}),
      ...(syncCommitter
        ? { syncCommitterToAuthor: true }
        : {
            ...(committerName.trim()
              ? { committerName: committerName.trim() }
              : {}),
            ...(committerEmail.trim()
              ? { committerEmail: committerEmail.trim() }
              : {}),
            ...(committerDate.trim()
              ? { committerDate: committerDate.trim() }
              : {}),
          }),
    });
  };

  return (
    <div
      style={MODAL_BACKDROP}
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      role="dialog"
      aria-modal="true"
    >
      <form
        style={MODAL_CARD}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "1px solid var(--aura-border-default)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <UserCog size={14} />
            <span style={{ fontWeight: 600, fontSize: "13.5px" }}>
              {isBatch
                ? `Edit Author & Committer (${commits.length} commits)`
                : `Edit Author & Committer (${first?.shortSha ?? ""})`}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              border: "none",
              background: "transparent",
              color: "var(--aura-text-muted)",
              cursor: "pointer",
            }}
          >
            <X size={15} />
          </button>
        </div>

        <div
          style={{
            padding: "14px 16px",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            overflowY: "auto",
          }}
        >
          <PushedWarningBanner isPushed={anyPushed} />
          {isBatch ? (
            <div
              style={{ fontSize: "11.5px", color: "var(--aura-text-muted)" }}
            >
              Leave any field blank to keep each commit&apos;s existing value.
            </div>
          ) : null}

          {error ? (
            <div
              style={{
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

          {/* Presets */}
          <div
            style={{
              display: "flex",
              gap: "6px",
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            {currentUser.name || currentUser.email ? (
              <button
                type="button"
                onClick={applyLocalUser}
                style={{
                  padding: "4px 8px",
                  borderRadius: "6px",
                  border: "1px solid var(--aura-border-control)",
                  background: "var(--aura-surface-sunken)",
                  color: "var(--aura-text-strong)",
                  fontSize: "11px",
                  cursor: "pointer",
                }}
              >
                Use Local Git User ({currentUser.name ?? currentUser.email})
              </button>
            ) : null}
            {contributors.length > 0 ? (
              <select
                aria-label="Pick contributor preset"
                defaultValue=""
                onChange={(e) => {
                  const picked = contributors[Number(e.target.value)];
                  if (picked) {
                    setAuthorName(picked.name);
                    setAuthorEmail(picked.email);
                  }
                }}
                style={{
                  padding: "4px 8px",
                  borderRadius: "6px",
                  border: "1px solid var(--aura-border-control)",
                  background: "var(--aura-surface-base)",
                  color: "var(--aura-text-secondary)",
                  fontSize: "11px",
                }}
              >
                <option value="">Fill from contributor...</option>
                {contributors.slice(0, 30).map((c, idx) => (
                  <option key={`${c.name}-${c.email}`} value={idx}>
                    {c.name} &lt;{c.email}&gt; ({c.commits})
                  </option>
                ))}
              </select>
            ) : null}
          </div>

          {/* Author section */}
          <fieldset
            style={{
              border: "1px solid var(--aura-border-default)",
              borderRadius: "8px",
              padding: "10px 12px",
              margin: 0,
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "8px",
            }}
          >
            <legend
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "0 6px",
                color: "var(--aura-text-strong)",
              }}
            >
              Author
            </legend>
            <div>
              <label htmlFor="id-author-name" style={LABEL_STYLE}>
                Author Name
              </label>
              <input
                id="id-author-name"
                type="text"
                value={authorName}
                onChange={(e) => setAuthorName(e.target.value)}
                placeholder={isBatch ? "(unchanged)" : "Jane Doe"}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <label htmlFor="id-author-email" style={LABEL_STYLE}>
                Author Email
              </label>
              <input
                id="id-author-email"
                type="email"
                value={authorEmail}
                onChange={(e) => setAuthorEmail(e.target.value)}
                placeholder={isBatch ? "(unchanged)" : "jane@example.com"}
                style={INPUT_STYLE}
              />
            </div>
            <div style={{ gridColumn: "1 / -1" }}>
              <label htmlFor="id-author-date" style={LABEL_STYLE}>
                Author Date (ISO-8601 or Unix)
              </label>
              <input
                id="id-author-date"
                type="text"
                value={authorDate}
                onChange={(e) => setAuthorDate(e.target.value)}
                placeholder="2026-12-17T10:30:00+08:00"
                style={{ ...INPUT_STYLE, fontFamily: "var(--aura-font-mono)" }}
              />
            </div>
          </fieldset>

          {/* Sync toggle */}
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              fontSize: "12px",
              color: "var(--aura-text-secondary)",
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={syncCommitter}
              onChange={(e) => setSyncCommitter(e.target.checked)}
            />
            Sync Committer identical to Author (name, email &amp; timestamp)
          </label>

          {/* Committer section */}
          {!syncCommitter ? (
            <fieldset
              style={{
                border: "1px solid var(--aura-border-default)",
                borderRadius: "8px",
                padding: "10px 12px",
                margin: 0,
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "8px",
              }}
            >
              <legend
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "0 6px",
                  color: "var(--aura-text-strong)",
                }}
              >
                Committer
              </legend>
              <div>
                <label htmlFor="id-committer-name" style={LABEL_STYLE}>
                  Committer Name
                </label>
                <input
                  id="id-committer-name"
                  type="text"
                  value={committerName}
                  onChange={(e) => setCommitterName(e.target.value)}
                  placeholder={isBatch ? "(unchanged)" : "Jane Doe"}
                  style={INPUT_STYLE}
                />
              </div>
              <div>
                <label htmlFor="id-committer-email" style={LABEL_STYLE}>
                  Committer Email
                </label>
                <input
                  id="id-committer-email"
                  type="email"
                  value={committerEmail}
                  onChange={(e) => setCommitterEmail(e.target.value)}
                  placeholder={isBatch ? "(unchanged)" : "jane@example.com"}
                  style={INPUT_STYLE}
                />
              </div>
              <div style={{ gridColumn: "1 / -1" }}>
                <label htmlFor="id-committer-date" style={LABEL_STYLE}>
                  Committer Date (ISO-8601 or Unix)
                </label>
                <input
                  id="id-committer-date"
                  type="text"
                  value={committerDate}
                  onChange={(e) => setCommitterDate(e.target.value)}
                  placeholder="2026-12-17T10:30:00+08:00"
                  style={{
                    ...INPUT_STYLE,
                    fontFamily: "var(--aura-font-mono)",
                  }}
                />
              </div>
            </fieldset>
          ) : null}
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "8px",
            padding: "10px 16px",
            borderTop: "1px solid var(--aura-border-default)",
            background: "var(--aura-surface-sunken)",
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "6px 12px",
              borderRadius: "7px",
              border: "1px solid var(--aura-border-control)",
              background: "var(--aura-surface-base)",
              color: "var(--aura-text-secondary)",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            style={{
              padding: "6px 14px",
              borderRadius: "7px",
              border: "1px solid var(--aura-control-dark)",
              background: "var(--aura-control-dark)",
              color: "var(--aura-text-on-dark)",
              fontSize: "12px",
              fontWeight: 500,
              cursor: submitting ? "not-allowed" : "pointer",
            }}
          >
            {submitting ? "Rewriting..." : "Apply Identity"}
          </button>
        </div>
      </form>
    </div>
  );
}

// --- 3. Squash Commits Modal ---

export function SquashCommitsModal({
  commits,
  submitting,
  error,
  onClose,
  onSubmit,
}: {
  commits: GraphCommitRow[];
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (payload: {
    shas: string[];
    message: string;
    authorName?: string;
    authorEmail?: string;
    committerName?: string;
    committerEmail?: string;
  }) => Promise<void>;
}) {
  // Commits arrive newest-first from the graph; display oldest-first for readability.
  const ordered = [...commits].reverse();
  const oldest = ordered[0];
  const newest = ordered[ordered.length - 1];
  const anyPushed = commits.some((c) => c.isPushed);

  const [message, setMessage] = useState(
    ordered.map((c) => c.subject).join("\n\n"),
  );
  const [authorName, setAuthorName] = useState(oldest?.authorName ?? "");
  const [authorEmail, setAuthorEmail] = useState(oldest?.authorEmail ?? "");
  const [committerName, setCommitterName] = useState(
    newest?.committerName ?? "",
  );
  const [committerEmail, setCommitterEmail] = useState(
    newest?.committerEmail ?? "",
  );

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!message.trim()) return;
    await onSubmit({
      shas: ordered.map((c) => c.sha),
      message,
      ...(authorName.trim() ? { authorName: authorName.trim() } : {}),
      ...(authorEmail.trim() ? { authorEmail: authorEmail.trim() } : {}),
      ...(committerName.trim() ? { committerName: committerName.trim() } : {}),
      ...(committerEmail.trim()
        ? { committerEmail: committerEmail.trim() }
        : {}),
    });
  };

  return (
    <div
      style={MODAL_BACKDROP}
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
      role="dialog"
      aria-modal="true"
    >
      <form
        style={MODAL_CARD}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 16px",
            borderBottom: "1px solid var(--aura-border-default)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <GitMerge size={14} />
            <span style={{ fontWeight: 600, fontSize: "13.5px" }}>
              Squash {commits.length} Commits
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              border: "none",
              background: "transparent",
              color: "var(--aura-text-muted)",
              cursor: "pointer",
            }}
          >
            <X size={15} />
          </button>
        </div>

        <div
          style={{
            padding: "14px 16px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            overflowY: "auto",
          }}
        >
          <PushedWarningBanner isPushed={anyPushed} />
          {error ? (
            <div
              style={{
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

          <div
            style={{
              padding: "8px 10px",
              borderRadius: "8px",
              background: "var(--aura-surface-sunken)",
              border: "1px solid var(--aura-border-default)",
              maxHeight: "110px",
              overflowY: "auto",
              fontSize: "11.5px",
            }}
          >
            {ordered.map((c) => (
              <div
                key={c.sha}
                style={{
                  display: "flex",
                  gap: "8px",
                  padding: "2px 0",
                }}
              >
                <code
                  style={{
                    fontFamily: "var(--aura-font-mono)",
                    color: "var(--aura-text-muted)",
                  }}
                >
                  {c.shortSha}
                </code>
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {c.subject}
                </span>
              </div>
            ))}
          </div>

          <div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "4px",
              }}
            >
              <label
                htmlFor="squash-msg-textarea"
                style={{ ...LABEL_STYLE, marginBottom: 0 }}
              >
                Combined Commit Message
              </label>
              <div style={{ display: "flex", gap: "6px" }}>
                <button
                  type="button"
                  onClick={() => oldest && setMessage(oldest.subject)}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--aura-accent-select-fg)",
                    fontSize: "11px",
                    cursor: "pointer",
                  }}
                >
                  Keep oldest
                </button>
                <button
                  type="button"
                  onClick={() => newest && setMessage(newest.subject)}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "var(--aura-accent-select-fg)",
                    fontSize: "11px",
                    cursor: "pointer",
                  }}
                >
                  Keep newest
                </button>
              </div>
            </div>
            <textarea
              id="squash-msg-textarea"
              rows={5}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              required
              style={{
                ...INPUT_STYLE,
                fontFamily: "var(--aura-font-mono)",
                resize: "vertical",
              }}
            />
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "8px",
            }}
          >
            <div>
              <label htmlFor="sq-author-name" style={LABEL_STYLE}>
                Author Name
              </label>
              <input
                id="sq-author-name"
                type="text"
                value={authorName}
                onChange={(e) => setAuthorName(e.target.value)}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <label htmlFor="sq-author-email" style={LABEL_STYLE}>
                Author Email
              </label>
              <input
                id="sq-author-email"
                type="email"
                value={authorEmail}
                onChange={(e) => setAuthorEmail(e.target.value)}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <label htmlFor="sq-committer-name" style={LABEL_STYLE}>
                Committer Name
              </label>
              <input
                id="sq-committer-name"
                type="text"
                value={committerName}
                onChange={(e) => setCommitterName(e.target.value)}
                style={INPUT_STYLE}
              />
            </div>
            <div>
              <label htmlFor="sq-committer-email" style={LABEL_STYLE}>
                Committer Email
              </label>
              <input
                id="sq-committer-email"
                type="email"
                value={committerEmail}
                onChange={(e) => setCommitterEmail(e.target.value)}
                style={INPUT_STYLE}
              />
            </div>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "8px",
            padding: "10px 16px",
            borderTop: "1px solid var(--aura-border-default)",
            background: "var(--aura-surface-sunken)",
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "6px 12px",
              borderRadius: "7px",
              border: "1px solid var(--aura-border-control)",
              background: "var(--aura-surface-base)",
              color: "var(--aura-text-secondary)",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || !message.trim()}
            style={{
              padding: "6px 14px",
              borderRadius: "7px",
              border: "1px solid var(--aura-control-dark)",
              background: "var(--aura-control-dark)",
              color: "var(--aura-text-on-dark)",
              fontSize: "12px",
              fontWeight: 500,
              cursor: submitting ? "not-allowed" : "pointer",
            }}
          >
            {submitting ? "Squashing..." : `Squash ${commits.length} Commits`}
          </button>
        </div>
      </form>
    </div>
  );
}
