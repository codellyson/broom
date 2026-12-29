mod claude;

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

const SKIP: &[&str] = &["node_modules", "target", "dist", "build", "vendor", "Library"];
const NOISE_NAMES: &[&str] = &[
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "Cargo.lock",
    "Gemfile.lock", "poetry.lock", "composer.lock", ".DS_Store",
];
const NOISE_DIRS: &[&str] = &["dist/", "build/", ".next/", ".nuxt/", ".output/", "gen/", "coverage/", "node_modules/"];
/// Ignored folders a package manager or build recreates, so losing them costs nothing.
const REGENERABLE_DIRS: &[&str] = &[
    "node_modules", "dist", "build", "out", ".next", ".nuxt", ".output", ".svelte-kit", "target", "gen",
    "coverage", ".turbo", ".cache", ".parcel-cache", ".vercel", "__pycache__", ".venv", "venv", ".gradle",
    ".pnpm-store", ".pytest_cache", "logs", "tmp",
];
const REGENERABLE_ENDINGS: &[&str] = &[".log", ".DS_Store", ".tsbuildinfo", ".pyc"];
const MAX_IGNORED: usize = 100;
const MAX_DIFF_LINES: usize = 1500;
const MAX_UNTRACKED_BYTES: u64 = 200_000;

#[derive(Serialize, Default, Debug, PartialEq)]
struct Worktree {
    path: String,
    head: String,
    branch: Option<String>,
    detached: bool,
    bare: bool,
    locked: bool,
    prunable: bool,
    dirty: Option<u32>,
    /// "merged", "squashed" or "gone" (remote branch deleted); None when the branch has work found nowhere else.
    merge: Option<&'static str>,
    last_commit: Option<i64>,
}

#[derive(Serialize)]
struct Repo {
    root: String,
    worktrees: Vec<Worktree>,
}

#[derive(Serialize)]
struct Scan {
    repos_scanned: usize,
    repos: Vec<Repo>,
}

#[derive(Serialize, Debug, PartialEq)]
struct FileChange {
    path: String,
    status: char,
    added: u32,
    removed: u32,
    noise: bool,
    whitespace_only: bool,
    binary: bool,
    diff: String,
}

fn parse_porcelain(out: &str) -> Vec<Worktree> {
    let mut list = Vec::new();
    for block in out.split("\n\n") {
        let mut wt = Worktree::default();
        for line in block.lines() {
            let (key, val) = line.split_once(' ').unwrap_or((line, ""));
            match key {
                "worktree" => wt.path = val.to_string(),
                "HEAD" => wt.head = val.to_string(),
                "branch" => wt.branch = Some(val.trim_start_matches("refs/heads/").to_string()),
                "detached" => wt.detached = true,
                "bare" => wt.bare = true,
                "locked" => wt.locked = true,
                "prunable" => wt.prunable = true,
                _ => {}
            }
        }
        if !wt.path.is_empty() {
            list.push(wt);
        }
    }
    list
}

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Runs a git command that changes the repo, at macOS background priority: deleting a large worktree
/// is heavy disk work, and the system throttles it so other apps stay responsive.
fn git_result(dir: &Path, args: &[&str]) -> Result<(), String> {
    let out = Command::new("taskpolicy")
        .args(["-b", "git", "-C"])
        .arg(dir)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn find_repos(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    if dir.join(".git").exists() {
        out.push(dir.to_path_buf());
        return;
    }
    if depth == 0 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name();
        let name = name.to_string_lossy();
        // file_type() does not follow symlinks, so linked folders are not walked twice.
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false)
            && !name.starts_with('.')
            && !SKIP.contains(&name.as_ref())
        {
            find_repos(&e.path(), depth - 1, out);
        }
    }
}

fn expand(root: &str) -> PathBuf {
    match root.trim().strip_prefix("~") {
        Some(rest) => PathBuf::from(std::env::var("HOME").unwrap_or_default() + rest),
        None => PathBuf::from(root.trim()),
    }
}

fn scan_blocking(roots: Vec<String>, depth: u32) -> Result<Scan, String> {
    let mut found = Vec::new();
    for root in &roots {
        let base = expand(root);
        if !base.is_dir() {
            return Err(format!("Not a folder: {}", base.display()));
        }
        find_repos(&base, depth, &mut found);
    }

    let mut seen = HashSet::new();
    let mut repos = Vec::new();
    for dir in &found {
        let Some(out) = git(dir, &["worktree", "list", "--porcelain"]) else { continue };
        let mut worktrees = parse_porcelain(&out);
        // The first entry is always the main worktree; linked worktrees found on disk dedupe to it.
        let Some(main) = worktrees.first().map(|w| w.path.clone()) else { continue };
        if !seen.insert(main.clone()) || worktrees.len() < 2 {
            continue;
        }
        let root = Path::new(&main);
        let bases = merge_bases(root);
        for wt in worktrees.iter_mut().skip(1) {
            wt.merge = wt.branch.as_deref().and_then(|b| merge_state(root, b, &bases));
        }
        for wt in &mut worktrees {
            let p = Path::new(&wt.path);
            if wt.bare || !p.is_dir() {
                continue;
            }
            wt.dirty = git(p, &["status", "--porcelain"]).map(|s| s.lines().count() as u32);
            wt.last_commit = git(p, &["log", "-1", "--format=%ct"]).and_then(|s| s.trim().parse().ok());
        }
        repos.push(Repo { root: main, worktrees });
    }
    repos.sort_by(|a, b| a.root.cmp(&b.root));
    Ok(Scan { repos_scanned: seen.len(), repos })
}

/// Refs a branch can be merged into: the remote default branch, then the main worktree's checkout.
fn merge_bases(repo: &Path) -> Vec<String> {
    let mut bases: Vec<String> = git(repo, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
        .map(|s| s.trim().to_string())
        .into_iter()
        .collect();
    bases.push("HEAD".into());
    bases
}

/// Where a branch's commits already live, if anywhere.
fn merge_state(repo: &Path, branch: &str, bases: &[String]) -> Option<&'static str> {
    let ok = |args: &[&str]| Command::new("git").arg("-C").arg(repo).args(args).output().is_ok_and(|o| o.status.success());
    if bases.iter().any(|b| ok(&["merge-base", "--is-ancestor", branch, b])) {
        return Some("merged");
    }
    // Squash merge: one commit with the branch's whole change, already applied to the base.
    let base = &bases[0];
    let squashed = (|| {
        let mb = git(repo, &["merge-base", base, branch])?;
        let tree = format!("{branch}^{{tree}}");
        let ident = ["-c", "user.name=broom", "-c", "user.email=broom@localhost"];
        let tmp = git(repo, &[&ident[..], &["commit-tree", &tree, "-p", mb.trim(), "-m", "squash check"]].concat())?;
        Some(git(repo, &["cherry", base, tmp.trim()])?.starts_with('-'))
    })();
    if squashed == Some(true) {
        return Some("squashed");
    }
    let track = git(repo, &["for-each-ref", "--format=%(upstream:track)", &format!("refs/heads/{branch}")])?;
    track.contains("[gone]").then_some("gone")
}

fn is_noise(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    NOISE_NAMES.contains(&name)
        || name.ends_with(".min.js")
        || name.ends_with(".map")
        || NOISE_DIRS.iter().any(|d| path.starts_with(d) || path.contains(&format!("/{d}")))
}

fn cap(diff: &str) -> String {
    let lines: Vec<&str> = diff.lines().collect();
    if lines.len() <= MAX_DIFF_LINES {
        return diff.to_string();
    }
    format!("{}\n… {} more lines not shown", lines[..MAX_DIFF_LINES].join("\n"), lines.len() - MAX_DIFF_LINES)
}

/// Split `git diff` output into one FileChange per file.
fn parse_diff(out: &str) -> Vec<FileChange> {
    let mut files = Vec::new();
    for chunk in out.split("\ndiff --git ").filter(|c| !c.trim().is_empty()) {
        let chunk = chunk.strip_prefix("diff --git ").unwrap_or(chunk);
        let header = chunk.lines().next().unwrap_or("");
        // shortcut: paths git quotes (spaces, unicode) come through with their quotes.
        let path = header.rsplit_once(" b/").map(|(_, p)| p).unwrap_or(header).to_string();
        let mut f = FileChange {
            status: 'M',
            added: 0,
            removed: 0,
            noise: is_noise(&path),
            whitespace_only: false,
            binary: false,
            diff: String::new(),
            path,
        };
        let mut in_hunks = false;
        for line in chunk.lines().skip(1) {
            if line.starts_with("@@") {
                in_hunks = true;
            } else if !in_hunks {
                if line.starts_with("new file") {
                    f.status = 'A';
                } else if line.starts_with("deleted file") {
                    f.status = 'D';
                } else if line.starts_with("rename from") {
                    f.status = 'R';
                } else if line.starts_with("Binary files") {
                    f.binary = true;
                }
            } else if line.starts_with('+') {
                f.added += 1;
            } else if line.starts_with('-') {
                f.removed += 1;
            }
        }
        f.diff = cap(&format!("diff --git {chunk}"));
        files.push(f);
    }
    files
}

fn changes_blocking(path: String) -> Result<Vec<FileChange>, String> {
    let dir = Path::new(&path);
    let diff = git(dir, &["diff", "HEAD", "--no-color", "--no-ext-diff", "-M"]).unwrap_or_default();
    let mut files = parse_diff(&diff);

    // With -w, numstat drops files whose only changes are whitespace.
    let ws = git(dir, &["diff", "HEAD", "-w", "--numstat"]).unwrap_or_default();
    let real: HashSet<&str> = ws.lines().filter_map(|l| l.splitn(3, '\t').nth(2)).collect();
    for f in &mut files {
        f.whitespace_only = f.status == 'M' && !f.binary && !real.contains(f.path.as_str());
    }

    let untracked = git(dir, &["ls-files", "--others", "--exclude-standard", "-z"]).unwrap_or_default();
    for p in untracked.split('\0').filter(|p| !p.is_empty()) {
        let full = dir.join(p);
        let size = std::fs::metadata(&full).map(|m| m.len()).unwrap_or(0);
        let text = (size <= MAX_UNTRACKED_BYTES).then(|| std::fs::read(&full).ok()).flatten();
        let text = text.and_then(|b| (!b.contains(&0)).then(|| String::from_utf8_lossy(&b).into_owned()));
        let (diff, added, binary) = match &text {
            Some(t) => (cap(&t.lines().map(|l| format!("+{l}")).collect::<Vec<_>>().join("\n")), t.lines().count() as u32, false),
            None => (format!("New file, {size} bytes, not shown"), 0, true),
        };
        files.push(FileChange {
            path: p.to_string(),
            status: '?',
            added,
            removed: 0,
            noise: is_noise(p),
            whitespace_only: false,
            binary,
            diff,
        });
    }
    Ok(files)
}

/// Disk usage of a folder in bytes, as `du` counts it.
fn dir_size(path: &str) -> Option<u64> {
    // du still prints a total when some files are unreadable, so its exit status is ignored.
    // Background priority: measuring many worktrees reads a lot of disk.
    let out = Command::new("taskpolicy").args(["-b", "du", "-sk", path]).output().ok()?;
    let kb: u64 = String::from_utf8_lossy(&out.stdout).split_whitespace().next()?.parse().ok()?;
    Some(kb * 1024)
}

#[tauri::command]
async fn size(path: String) -> Option<u64> {
    tauri::async_runtime::spawn_blocking(move || dir_size(&path)).await.ok().flatten()
}

/// Ignored files that `git worktree remove` would delete and nothing can recreate (`.env`, local databases).
fn kept_ignored(path: &str) -> Vec<String> {
    let out = git(Path::new(path), &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"])
        .unwrap_or_default();
    let entries: Vec<&str> = out.split('\0').filter(|e| !e.is_empty()).collect();
    entries
        .iter()
        // --directory also prints the parent folders of ignored files; only the deepest entries are ignored.
        .filter(|e| !(e.ends_with('/') && entries.iter().any(|o| o != *e && o.starts_with(*e))))
        // Whole path parts, so a symlinked `node_modules` (no trailing slash) matches too.
        .filter(|e| !e.split('/').any(|part| REGENERABLE_DIRS.contains(&part)))
        .filter(|e| !REGENERABLE_ENDINGS.iter().any(|end| e.ends_with(end)))
        .take(MAX_IGNORED)
        .map(|e| e.to_string())
        .collect()
}

#[tauri::command]
async fn ignored(path: String) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || kept_ignored(&path)).await.unwrap_or_default()
}

#[tauri::command]
async fn scan(roots: Vec<String>, depth: u32) -> Result<Scan, String> {
    tauri::async_runtime::spawn_blocking(move || scan_blocking(roots, depth))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn changes(path: String) -> Result<Vec<FileChange>, String> {
    tauri::async_runtime::spawn_blocking(move || changes_blocking(path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn remove(repo: String, path: String, missing: bool, force: bool, delete_branch: Option<String>) -> Result<(), String> {
    // Off the main thread, so the window keeps responding while a big folder is deleted.
    tauri::async_runtime::spawn_blocking(move || remove_blocking(repo, path, missing, force, delete_branch))
        .await
        .map_err(|e| e.to_string())?
}

/// Removes one linked worktree. Missing folders are cleaned with prune instead.
/// `delete_branch` is only honoured when the branch is merged or squash-merged; otherwise it is kept.
fn remove_blocking(repo: String, path: String, missing: bool, force: bool, delete_branch: Option<String>) -> Result<(), String> {
    let repo = Path::new(&repo);
    if Path::new(&path) == repo {
        return Err("The main worktree cannot be removed".into());
    }
    if missing {
        git_result(repo, &["worktree", "prune"])?;
    } else {
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&path);
        git_result(repo, &args)?;
    }
    if let Some(branch) = delete_branch {
        // -D because squash merges and merges into origin's branch are not ancestors of HEAD, so -d refuses them.
        match merge_state(repo, &branch, &merge_bases(repo)) {
            Some("merged" | "squashed") => git_result(repo, &["branch", "-D", &branch])
                .map_err(|e| format!("Worktree removed, branch kept: {e}"))?,
            _ => return Err(format!("Worktree removed, branch {branch} kept: its commits are not merged")),
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            scan, changes, remove, size, ignored, claude::sessions, claude::claude_open, claude::remove_session
        ])
        .run(tauri::generate_context!())
        .expect("error while running broom");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_blocks() {
        let out = "worktree /a\nHEAD 111\nbranch refs/heads/main\n\n\
                   worktree /a/.claude/worktrees/x\nHEAD 222\ndetached\nlocked\n\n\
                   worktree /gone\nHEAD 333\nbranch refs/heads/feat/y\nprunable gitdir file points to non-existent location\n\n";
        let w = parse_porcelain(out);
        assert_eq!(w.len(), 3);
        assert_eq!(w[0].branch.as_deref(), Some("main"));
        assert!(w[1].detached && w[1].locked && w[1].branch.is_none());
        assert_eq!(w[2].branch.as_deref(), Some("feat/y"));
        assert!(w[2].prunable);
    }

    #[test]
    fn measures_folder_size() {
        let tmp = std::env::temp_dir().join(format!("broom-du-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("blob"), vec![1u8; 300_000]).unwrap();
        let bytes = dir_size(tmp.to_str().unwrap()).unwrap();
        std::fs::remove_dir_all(&tmp).ok();
        assert!(bytes >= 300_000, "got {bytes}");
        assert!(dir_size("/definitely/not/here").is_none());
    }

    #[test]
    fn lists_only_ignored_files_worth_keeping() {
        let tmp = std::env::temp_dir().join(format!("broom-ign-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        assert!(Command::new("git").arg("-C").arg(&tmp).args(["init", "-q"]).status().unwrap().success());
        std::fs::write(tmp.join(".gitignore"), "node_modules/\n.env*\n*.log\n.wrangler/\n").unwrap();
        for d in ["node_modules/a", "apps/web/node_modules/b", ".wrangler/state", "logs"] {
            std::fs::create_dir_all(tmp.join(d)).unwrap();
        }
        for f in ["node_modules/a/x", "apps/web/node_modules/b/y", ".wrangler/state/db", ".env", ".env.local", "debug.log", "apps/web/.env", "logs/app.txt"] {
            std::fs::write(tmp.join(f), "x").unwrap();
        }
        std::fs::write(tmp.join(".gitignore"), "node_modules\n.env*\n*.log\n.wrangler/\nlogs/\nlinked\n").unwrap();
        std::os::unix::fs::symlink(tmp.join("node_modules"), tmp.join("apps/node_modules")).unwrap();
        let mut got = kept_ignored(tmp.to_str().unwrap());
        std::fs::remove_dir_all(&tmp).ok();
        got.sort();
        assert_eq!(got, [".env", ".env.local", ".wrangler/", "apps/web/.env"]);
    }

    #[test]
    fn flags_noise_paths() {
        assert!(is_noise("pnpm-lock.yaml"));
        assert!(is_noise("apps/web/dist/index.js"));
        assert!(is_noise("src-tauri/gen/schemas/x.json"));
        assert!(!is_noise("src/main.ts"));
        assert!(!is_noise("src/distance.ts"));
    }

    #[test]
    fn scans_changes_and_removes_worktree() {
        let tmp = std::env::temp_dir().join(format!("broom-{}", std::process::id()));
        let repo = tmp.join("proj");
        std::fs::create_dir_all(&repo).unwrap();
        let run = |dir: &Path, args: &[&str]| {
            let ok = Command::new("git")
                .arg("-C").arg(dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(args)
                .status().unwrap().success();
            assert!(ok, "git {args:?}");
        };
        std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
        run(&repo, &["init", "-q", "-b", "main"]);
        run(&repo, &["add", "."]);
        run(&repo, &["commit", "-q", "-m", "init"]);
        run(&repo, &["worktree", "add", "-q", "-b", "side", "../proj-side"]);
        run(&repo, &["worktree", "add", "-q", "-b", "done", "../proj-done"]);
        let side = tmp.join("proj-side");
        std::fs::write(side.join("a.txt"), "one\ntwo  \nthree\n").unwrap();
        std::fs::write(side.join("new.txt"), "x\n").unwrap();
        std::fs::write(side.join("pnpm-lock.yaml"), "lock\n").unwrap();

        let scan = scan_blocking(vec![tmp.display().to_string()], 2).unwrap();
        assert_eq!(scan.repos_scanned, 1, "linked worktrees must dedupe to their main repo");
        let wts = &scan.repos[0].worktrees;
        assert_eq!(wts.len(), 3);
        let side_wt = wts.iter().find(|w| w.branch.as_deref() == Some("side")).unwrap();
        assert_eq!(side_wt.dirty, Some(3));
        assert_eq!(side_wt.merge, Some("merged"), "no new commits, so merged into main");
        assert!(wts[0].last_commit.is_some());

        let files = changes_blocking(side.display().to_string()).unwrap();
        let a = files.iter().find(|f| f.path == "a.txt").unwrap();
        assert_eq!((a.status, a.added, a.removed), ('M', 2, 1));
        assert!(!a.whitespace_only, "a line was added, not only whitespace");
        let lock = files.iter().find(|f| f.path == "pnpm-lock.yaml").unwrap();
        assert!(lock.noise && lock.status == '?');
        assert!(files.iter().any(|f| f.path == "new.txt" && f.added == 1));

        // Dirty worktree is refused without force, clean one goes with its merged branch.
        let done = tmp.join("proj-done").display().to_string();
        let root = repo.display().to_string();
        assert!(remove_blocking(root.clone(), side.display().to_string(), false, false, None).is_err());
        remove_blocking(root.clone(), done.clone(), false, false, Some("done".into())).unwrap();
        assert!(!Path::new(&done).exists());
        assert!(git(&repo, &["branch", "--list", "done"]).unwrap().is_empty());
        assert!(remove_blocking(root.clone(), root.clone(), false, true, None).is_err());

        std::fs::remove_dir_all(&tmp).ok();
    }

    #[test]
    fn whitespace_only_change_is_flagged() {
        let tmp = std::env::temp_dir().join(format!("broom-ws-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let run = |args: &[&str]| {
            assert!(Command::new("git").arg("-C").arg(&tmp)
                .args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args)
                .status().unwrap().success());
        };
        std::fs::write(tmp.join("a.txt"), "one\ntwo\n").unwrap();
        run(&["init", "-q"]);
        run(&["add", "."]);
        run(&["commit", "-q", "-m", "init"]);
        std::fs::write(tmp.join("a.txt"), "one\n  two\n").unwrap();
        let files = changes_blocking(tmp.display().to_string()).unwrap();
        std::fs::remove_dir_all(&tmp).ok();
        assert!(files[0].whitespace_only);
    }

    #[test]
    fn squash_merged_branch_is_safe_and_unmerged_branch_is_kept() {
        let tmp = std::env::temp_dir().join(format!("broom-sq-{}", std::process::id()));
        let repo = tmp.join("proj");
        std::fs::create_dir_all(&repo).unwrap();
        let run = |dir: &Path, args: &[&str]| {
            let ok = Command::new("git").arg("-C").arg(dir)
                .args(["-c", "user.name=t", "-c", "user.email=t@t"]).args(args)
                .status().unwrap().success();
            assert!(ok, "git {args:?}");
        };
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        run(&repo, &["init", "-q", "-b", "main"]);
        run(&repo, &["add", "."]);
        run(&repo, &["commit", "-q", "-m", "init"]);
        for b in ["feat", "wip"] {
            let wt = tmp.join(b);
            run(&repo, &["worktree", "add", "-q", "-b", b, wt.to_str().unwrap()]);
            std::fs::write(wt.join(format!("{b}.txt")), "x\n").unwrap();
            run(&wt, &["add", "."]);
            run(&wt, &["commit", "-q", "-m", b]);
        }
        run(&repo, &["merge", "--squash", "-q", "feat"]);
        run(&repo, &["commit", "-q", "-m", "squash feat"]);

        let scan = scan_blocking(vec![tmp.display().to_string()], 2).unwrap();
        let state = |b: &str| scan.repos[0].worktrees.iter().find(|w| w.branch.as_deref() == Some(b)).unwrap().merge;
        assert_eq!(state("feat"), Some("squashed"));
        assert_eq!(state("wip"), None);

        let root = repo.display().to_string();
        remove_blocking(root.clone(), tmp.join("feat").display().to_string(), false, false, Some("feat".into())).unwrap();
        assert!(git(&repo, &["branch", "--list", "feat"]).unwrap().is_empty());
        let kept = remove_blocking(root.clone(), tmp.join("wip").display().to_string(), false, false, Some("wip".into()));
        assert!(kept.unwrap_err().contains("kept"));
        assert!(!tmp.join("wip").exists(), "worktree still removed");
        assert!(!git(&repo, &["branch", "--list", "wip"]).unwrap().is_empty(), "unmerged branch kept");
        std::fs::remove_dir_all(&tmp).ok();
    }
}
