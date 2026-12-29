# Broom

Worktree and storage clutter sweeper. A small macOS app that finds the git worktrees piling up across your projects, shows how much disk they take, and helps you remove the ones you no longer need without losing work.

![app icon](app-icon.svg)

## Download

Get the `.dmg` from [Releases](https://github.com/codellyson/broom/releases/latest). It runs on Apple silicon and Intel Macs. The app is not signed with an Apple Developer ID yet, so right-click it in Applications and choose **Open** the first time.

## What it does

- Scans the folders you choose for repos that have linked worktrees.
- Marks each worktree with one status: folder deleted, safe (clean and merged, squash-merged, or its remote branch is gone), unmerged commits, locked, or main checkout.
- Shows how much disk space each worktree, repo and selection takes.
- Opens uncommitted changes as per-file diffs, with lockfiles, build output and whitespace-only edits marked as noise.
- Lists the Claude Code sessions you archived in the Claude desktop app, in their own tab: grouped by project, with sizes and a filter for how long ago they were archived. Worktrees whose session is archived are marked.
- Removes worktrees in bulk with `git worktree remove`, one at a time, with progress and a stop button.

## Safety

- The main checkout and locked worktrees cannot be selected.
- Worktrees with uncommitted changes need an explicit "discard" tick before removal.
- Branches are deleted only when the backend confirms they are merged or squash-merged. Others are kept.
- Ignored files that nothing can recreate, such as `.env` or local database state, are listed before removal and must be confirmed.
- Archived sessions are removed only after you confirm that the conversation is gone for good, and only while the Claude app is closed, because the app would write them back. Active sessions, running sessions, project memory and settings are never touched.
- Files are deleted, not moved to the Trash.

## Develop

Needs Rust, Node 22 and pnpm.

```bash
pnpm install
pnpm tauri dev
```

Run the backend tests:

```bash
cd src-tauri && cargo test
```

Build the app:

```bash
pnpm tauri build
```

Built with Tauri 2, Vite, TypeScript and Tailwind CSS 4.
