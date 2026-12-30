# Aura SourceTrace

Multi-tab Git commit graph, blame & heatmap inspector, diff/compare explorer, and pure-Git history editor (reword, squash, edit author/committer) for any Git repository in your Space.

## Views

- **Aura SourceTrace** (`space-module`) — Multi-tab Git workbench with commit graph, blame/heatmap, history rewriting, staging, branches, stashes, and compare. Opens File Diff and Merge Conflict views dynamically in the Artifact Panel.

## Agent Tools

- `git_discover_repos` — Discover Git repositories (nested repos, submodules, worktrees) inside the Space workspace, or validate a specific relative directory path.
- `git_repo_status` — Inspect Git repository status (branch, HEAD, upstream, ahead/behind, staged/unstaged/untracked/conflicted files, paused operation state).
- `git_log` — Read paginated commit history (with parent SHAs, refs, author/committer metadata, and optional path or branch filters).
- `git_search_commits` — Search commits by message, author, SHA, file path, or diff content pickaxe (-S / -G).
- `git_commit_details` — Inspect full commit details including subject, body, author/committer timestamps, changed files, line stats, signature status, and pushed status.
- `git_diff` — Compute unified diff between two refs, for a single commit, or for staged/unstaged working tree changes.
- `git_blame` — Compute line-by-line Git blame for a file at an optional revision (or prior to a given commit SHA).
- `git_file_history` — List commit history for a specific file or folder with rename following.
- `git_line_history` — Trace historical evolution of a specific line range in a file using git log -L.
- `git_show_file_at_ref` — Read a file's contents or list a directory tree at any Git revision.
- `git_list_refs` — List local/remote branches (with ahead/behind and upstream), tags, remotes (with web URLs), stashes, and worktrees.
- `git_predict_conflicts` — Run a non-destructive dry-run git merge-tree check between two refs to predict conflicting files without modifying the working tree.
- `git_contributors` — List repository contributors with commit counts and email addresses.
- `git_stage_unstage` — Stage or unstage files (or all changes) in the working tree.
- `git_commit` — Create a Git commit (or amend HEAD) with optional co-author trailers.
- `git_edit_commit_message` — Edit the commit message of HEAD or any historical ancestor commit on the current branch using conflict-free pure-Git object rewriting, saving an undo checkpoint.
- `git_edit_commit_identity` — Edit author and/or committer (name, email, date/timezone) on a single commit or multiple commits on the current branch, saving an undo checkpoint.
- `git_squash_commits` — Squash or fixup 2 or more commits on the current branch into a single commit with a chosen message and optional author/committer override, saving an undo checkpoint.
- `git_undo_rewrite` — Undo the last SourceTrace history rewrite (reword, squash, or identity edit) by restoring the saved pre-rewrite HEAD SHA.
- `git_branch_manage` — Create, switch/checkout, rename, or delete a Git branch.
- `git_stash_manage` — Save, apply, pop, rename, or drop a Git stash.
- `git_tag_manage` — Create, delete, or push a Git tag.
- `git_sync` — Fetch, pull, or push changes with a remote.
- `git_history_op` — Run merge, cherry-pick, revert, reset, or continue/skip/abort a paused Git operation.
