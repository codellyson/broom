//! Archived Claude Code sessions: the app's record of each one, and the transcript and side files it leaves in ~/.claude.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// Folders in ~/.claude that hold one subfolder per session.
const SESSION_DIRS: &[&str] = &["file-history", "session-env", "uploads", "tasks", "image-cache"];
/// Folders in ~/.claude that hold one file per session, with the file's ending.
const SESSION_FILES: &[(&str, &str)] = &[
    ("debug", ".txt"),
    ("debug", ".1.txt"),
    ("usage-data/facets", ".json"),
    ("usage-data/session-meta", ".json"),
    ("startup-perf", ".txt"),
    ("startup-perf", ".json"),
];
/// Files next to a transcript that belong to the same session.
const TRANSCRIPT_ENDINGS: &[&str] = &[".ccr-tip.json", ".precompact.json", ".jsonl"];
/// Record fields naming the transcripts a session is made of.
const TRANSCRIPT_KEYS: &[&str] = &["cliSessionId", "priorCliSessionIds", "overflowCliSessionIds", "historyOnlyCliSessionId"];

#[derive(Serialize, Debug)]
pub struct Session {
    id: String,
    title: String,
    dir: String,
    /// The folder the session was started from; for a worktree session, its main checkout.
    project: String,
    /// Seconds since 1970, like a worktree's last commit.
    archived_at: Option<i64>,
    bytes: u64,
    /// A Claude Code process still has this conversation open.
    running: bool,
}

#[derive(Serialize, Debug)]
pub struct Sessions {
    app_open: bool,
    archived: Vec<Session>,
    /// Folders that sessions still in use work in.
    active_dirs: Vec<String>,
}

struct Record {
    id: String,
    files: Vec<PathBuf>,
    json: Value,
}

struct Store {
    records: PathBuf,
    config: PathBuf,
}

impl Store {
    fn new(home: &Path) -> Self {
        Store {
            records: home.join("Library/Application Support/Claude/claude-code-sessions"),
            config: home.join(".claude"),
        }
    }

    /// Splits records into archived and active. A session with several copies is archived only if every copy says so.
    /// An unreadable record is an error: it may name a transcript that must be kept.
    fn load(&self) -> Result<(Vec<Record>, Vec<Record>), String> {
        let mut archived: Vec<Record> = Vec::new();
        let mut active: Vec<Record> = Vec::new();
        for file in subdirs(&self.records).iter().flat_map(|d| subdirs(d)).flat_map(|d| entries(&d)) {
            let name = file.file_name().unwrap_or_default().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json").filter(|n| is_session_id(n)) else { continue };
            let fail = |e: String| format!("Could not read a Claude session record, so nothing was listed: {} ({e})", file.display());
            let text = std::fs::read_to_string(&file).map_err(|e| fail(e.to_string()))?;
            let json: Value = serde_json::from_str(&text).map_err(|e| fail(e.to_string()))?;
            let list = if json["isArchived"] == true { &mut archived } else { &mut active };
            match list.iter_mut().find(|r| r.id == id) {
                Some(r) => r.files.push(file),
                None => list.push(Record { id: id.to_string(), files: vec![file], json }),
            }
        }
        archived.retain(|r| !active.iter().any(|a| a.id == r.id));
        Ok((archived, active))
    }

    /// Everything on disk that belongs only to this session. The app's record comes last, so a removal
    /// that fails halfway is still listed and can be tried again.
    fn paths(&self, record: &Record, kept: &HashSet<String>) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut add = |parent: &Path, name: String, dir: bool| {
            // Only plain folders and files are taken, so a symlink never leads the removal somewhere else.
            let kind = |p: &Path| std::fs::symlink_metadata(p).map(|m| m.file_type()).ok();
            let path = parent.join(name);
            if kind(parent).is_some_and(|t| t.is_dir()) && kind(&path).is_some_and(|t| if dir { t.is_dir() } else { t.is_file() }) {
                out.push(path);
            }
        };
        let projects = subdirs(&self.config.join("projects"));
        for id in transcript_ids(&record.json).difference(kept) {
            for project in &projects {
                add(project, id.clone(), true);
                TRANSCRIPT_ENDINGS.iter().for_each(|end| add(project, format!("{id}{end}"), false));
            }
            SESSION_DIRS.iter().for_each(|d| add(&self.config.join(d), id.clone(), true));
            SESSION_FILES.iter().for_each(|(d, end)| add(&self.config.join(d), format!("{id}{end}"), false));
        }
        out.extend(record.files.iter().cloned());
        out
    }

    /// Transcripts open in a Claude Code process right now, in the app or a terminal.
    fn running(&self) -> HashSet<String> {
        entries(&self.config.join("sessions"))
            .iter()
            .filter(|p| p.extension().is_some_and(|e| e == "json"))
            .filter_map(|p| serde_json::from_str::<Value>(&std::fs::read_to_string(p).ok()?).ok())
            .filter(|v| v["pid"].as_u64().is_some_and(process_exists))
            .filter_map(|v| v["sessionId"].as_str().map(String::from))
            .collect()
    }

    fn scan(&self, app_open: bool) -> Result<Sessions, String> {
        let (archived, active) = self.load()?;
        let kept = named_by(&active);
        let running = self.running();
        let archived = archived
            .iter()
            .map(|r| Session {
                project: text(&r.json, "originCwd").or_else(|| text(&r.json, "cwd")).unwrap_or_default(),
                id: r.id.clone(),
                title: text(&r.json, "title").unwrap_or_else(|| "Untitled session".into()),
                dir: text(&r.json, "worktreePath").or_else(|| text(&r.json, "cwd")).unwrap_or_default(),
                archived_at: ["archiveSetAtMs", "lastActivityAt"].iter().find_map(|k| r.json[*k].as_i64()).map(|ms| ms / 1000),
                bytes: self.paths(r, &kept).iter().map(|p| disk_bytes(p)).sum(),
                running: !running.is_disjoint(&transcript_ids(&r.json)),
            })
            .collect();
        let active_dirs = active.iter().flat_map(|r| ["worktreePath", "cwd"].map(|k| text(&r.json, k))).flatten().collect();
        Ok(Sessions { app_open, archived, active_dirs })
    }

    fn remove(&self, id: &str, app_open: bool) -> Result<(), String> {
        // The app keeps records in memory and would write a deleted one back.
        if app_open {
            return Err("Quit Claude first, then try again".into());
        }
        // Read again: the session may have been unarchived or picked up since the list was drawn.
        let (archived, active) = self.load()?;
        let record = archived.iter().find(|r| r.id == id).ok_or("This session is no longer archived")?;
        if !self.running().is_disjoint(&transcript_ids(&record.json)) {
            return Err("Claude Code is still running this session".into());
        }
        for path in self.paths(record, &named_by(&active)) {
            let gone = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
            gone.map_err(|e| format!("{}: {e}", path.display()))?;
        }
        Ok(())
    }
}

fn entries(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir).map(|d| d.flatten().map(|e| e.path()).collect()).unwrap_or_default()
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    entries(dir).into_iter().filter(|p| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())).collect()
}

fn text(json: &Value, key: &str) -> Option<String> {
    json[key].as_str().filter(|s| !s.is_empty()).map(String::from)
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36 && s.char_indices().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == '-' } else { c.is_ascii_hexdigit() })
}

fn is_session_id(s: &str) -> bool {
    s.strip_prefix("local_").is_some_and(is_uuid)
}

/// A field's session ids, whether it holds one id or a list. Anything that is not a plain id is dropped,
/// so a record can never point the removal at another path.
fn ids(value: &Value) -> Vec<String> {
    let list = value.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(value));
    list.iter().filter_map(Value::as_str).filter(|s| is_uuid(s)).map(String::from).collect()
}

fn transcript_ids(json: &Value) -> HashSet<String> {
    TRANSCRIPT_KEYS.iter().flat_map(|k| ids(&json[*k])).collect()
}

/// Every transcript these records name in any session id field, including forks and rewinds.
fn named_by(records: &[Record]) -> HashSet<String> {
    records
        .iter()
        .filter_map(|r| r.json.as_object())
        .flatten()
        .filter(|(key, _)| key.to_lowercase().contains("clisessionid"))
        .flat_map(|(_, value)| ids(value))
        .collect()
}

fn disk_bytes(path: &Path) -> u64 {
    let Ok(meta) = std::fs::symlink_metadata(path) else { return 0 };
    let inside: u64 = if meta.is_dir() { entries(path).iter().map(|p| disk_bytes(p)).sum() } else { 0 };
    meta.blocks() * 512 + inside
}

fn process_exists(pid: u64) -> bool {
    Command::new("ps").args(["-p", &pid.to_string()]).output().is_ok_and(|o| o.status.success())
}

/// Whether a process list names the desktop app. The terminal version is `claude`, in lower case.
fn lists_app(ps: &str) -> bool {
    ps.lines().any(|l| l.trim_end().ends_with("/MacOS/Claude"))
}

/// Treats a failed check as open, so nothing is deleted on a guess.
fn app_open() -> bool {
    // Not pgrep: it leaves out its own parents, so it misses Claude when Broom was started from there.
    match Command::new("ps").args(["-axo", "comm="]).output() {
        Ok(o) if o.status.success() => lists_app(&String::from_utf8_lossy(&o.stdout)),
        _ => true,
    }
}

fn store() -> Result<Store, String> {
    std::env::var("HOME").map(|h| Store::new(Path::new(&h))).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn sessions() -> Result<Sessions, String> {
    tauri::async_runtime::spawn_blocking(|| store()?.scan(app_open())).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_open() -> bool {
    tauri::async_runtime::spawn_blocking(app_open).await.unwrap_or(true)
}

#[tauri::command]
pub async fn remove_session(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || store()?.remove(&id, app_open())).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn uuid(n: u32) -> String {
        format!("{n:08x}-0000-4000-8000-000000000000")
    }

    struct Home(PathBuf);
    impl Drop for Home {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }
    impl Home {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("broom-claude-{name}-{}", std::process::id()));
            std::fs::remove_dir_all(&dir).ok();
            Home(dir)
        }
        fn write(&self, path: &str, body: &str) -> PathBuf {
            let p = self.0.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, body).unwrap();
            p
        }
        fn record(&self, org: &str, n: u32, json: Value) -> PathBuf {
            self.write(&format!("Library/Application Support/Claude/claude-code-sessions/acct/{org}/local_{}.json", uuid(n)), &json.to_string())
        }
        fn transcript(&self, n: u32) -> PathBuf {
            self.write(&format!(".claude/projects/-p/{}.jsonl", uuid(n)), "{}\n")
        }
        fn store(&self) -> Store {
            Store::new(&self.0)
        }
    }

    #[test]
    fn removes_an_archived_session_and_nothing_else() {
        let h = Home::new("remove");
        let rec = h.record("org", 1, json!({"isArchived": true, "cliSessionId": uuid(11), "title": "Old", "cwd": "/w", "originCwd": "/repo", "archiveSetAtMs": 5000}));
        let other_rec = h.record("org", 2, json!({"isArchived": false, "cliSessionId": uuid(12), "cwd": "/x"}));
        let mine = [
            rec,
            h.transcript(11),
            h.write(&format!(".claude/projects/-p/{}/subagents/a.jsonl", uuid(11)), "x"),
            h.write(&format!(".claude/projects/-p/{}.precompact.json", uuid(11)), "x"),
            h.write(&format!(".claude/file-history/{}/f", uuid(11)), "x"),
            h.write(&format!(".claude/debug/{}.txt", uuid(11)), "x"),
        ];
        let others = [
            other_rec,
            h.transcript(12),
            h.transcript(13),
            h.write(".claude/projects/-p/memory/MEMORY.md", "keep"),
            h.write(".claude/settings.json", "{}"),
        ];
        let s = h.store().scan(false).unwrap();
        assert_eq!(s.archived.len(), 1);
        let a = &s.archived[0];
        assert_eq!((a.title.as_str(), a.dir.as_str(), a.project.as_str(), a.archived_at, a.running), ("Old", "/w", "/repo", Some(5), false));
        assert!(a.bytes > 0);
        assert_eq!(s.active_dirs, ["/x"]);

        let id = format!("local_{}", uuid(1));
        assert!(h.store().remove(&id, true).is_err(), "refused while the app is open");
        assert!(mine.iter().all(|p| p.exists()));
        h.store().remove(&id, false).unwrap();
        assert!(mine.iter().all(|p| !p.exists()));
        assert!(others.iter().all(|p| p.exists()));
        assert!(h.store().remove(&format!("local_{}", uuid(2)), false).is_err(), "active session refused");
        assert!(others.iter().all(|p| p.exists()));
    }

    #[test]
    fn keeps_a_transcript_an_active_session_still_names() {
        let h = Home::new("shared");
        h.record("org", 1, json!({"isArchived": true, "cliSessionId": uuid(11), "priorCliSessionIds": [uuid(12)]}));
        h.record("org", 2, json!({"isArchived": false, "cliSessionId": uuid(13), "priorCliSessionIds": [uuid(12)]}));
        let (own, shared) = (h.transcript(11), h.transcript(12));
        h.store().remove(&format!("local_{}", uuid(1)), false).unwrap();
        assert!(!own.exists() && shared.exists());
    }

    #[test]
    fn a_session_active_in_another_copy_is_not_archived() {
        let h = Home::new("copies");
        h.record("a", 1, json!({"isArchived": true, "cliSessionId": uuid(11)}));
        h.record("b", 1, json!({"isArchived": false, "cliSessionId": uuid(11)}));
        assert!(h.store().scan(false).unwrap().archived.is_empty());
    }

    #[test]
    fn a_running_session_is_refused() {
        let h = Home::new("running");
        h.record("org", 1, json!({"isArchived": true, "cliSessionId": uuid(11)}));
        let t = h.transcript(11);
        h.write(".claude/sessions/1.json", &json!({"pid": std::process::id(), "sessionId": uuid(11)}).to_string());
        assert!(h.store().scan(false).unwrap().archived[0].running);
        assert!(h.store().remove(&format!("local_{}", uuid(1)), false).is_err());
        assert!(t.exists());
    }

    #[test]
    fn ignores_ids_that_are_paths_and_symlinked_folders() {
        let h = Home::new("escape");
        h.record("org", 1, json!({"isArchived": true, "cliSessionId": "../../outside", "priorCliSessionIds": [uuid(11)]}));
        let outside = h.write("outside.jsonl", "keep");
        let target = h.write("elsewhere/f", "keep");
        h.transcript(12);
        std::os::unix::fs::symlink(h.0.join("elsewhere"), h.0.join(".claude/projects/-p").join(uuid(11))).unwrap();
        h.store().remove(&format!("local_{}", uuid(1)), false).unwrap();
        assert!(outside.exists() && target.exists());
    }

    #[test]
    fn an_unreadable_record_stops_everything() {
        let h = Home::new("corrupt");
        h.record("org", 1, json!({"isArchived": true, "cliSessionId": uuid(11)}));
        h.write(&format!("Library/Application Support/Claude/claude-code-sessions/acct/org/local_{}.json", uuid(2)), "{oops");
        assert!(h.store().scan(false).is_err());
        assert!(h.store().remove(&format!("local_{}", uuid(1)), false).is_err());
    }

    #[test]
    fn tells_the_app_from_its_helpers_and_the_terminal_version() {
        assert!(lists_app("/sbin/launchd\n/Applications/Claude.app/Contents/MacOS/Claude\n"));
        assert!(!lists_app("/x/claude.app/Contents/MacOS/claude\nclaude\n/Applications/Claude.app/Contents/Helpers/chrome-native-host\n"));
    }

    #[test]
    fn no_claude_on_this_mac_lists_nothing() {
        assert!(Home::new("none").store().scan(false).unwrap().archived.is_empty());
    }

    /// Reads this Mac's real sessions without changing them: cargo test real_sessions -- --ignored --nocapture
    #[test]
    #[ignore]
    fn real_sessions() {
        let s = store().unwrap();
        let found = s.scan(app_open()).unwrap();
        println!("app open: {}, active dirs: {}", found.app_open, found.active_dirs.len());
        let (archived, active) = s.load().unwrap();
        let kept = named_by(&active);
        for (a, r) in found.archived.iter().zip(&archived) {
            println!("{a:?}\n{:#?}", s.paths(r, &kept));
        }
    }
}
