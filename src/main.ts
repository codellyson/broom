import { invoke } from "@tauri-apps/api/core";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { open } from "@tauri-apps/plugin-dialog";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

type Worktree = {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  dirty: number | null;
  merge: "merged" | "squashed" | "gone" | null;
  last_commit: number | null;
};
type Repo = { root: string; worktrees: Worktree[] };
type Scan = { repos_scanned: number; repos: Repo[] };
type Session = { id: string; title: string; dir: string; project: string; archived_at: number | null; bytes: number; running: boolean };
type Sessions = { app_open: boolean; archived: Session[]; active_dirs: string[] };
type FileChange = {
  path: string;
  status: string;
  added: number;
  removed: number;
  noise: boolean;
  whitespace_only: boolean;
  binary: boolean;
  diff: string;
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const rootsList = $("roots");
const depthEl = $("depth");
const scanBtn = $<HTMLButtonElement>("scan");
const filterInput = $<HTMLInputElement>("filter");
const sortBtn = $<HTMLButtonElement>("sort-btn");
const sortMenu = $("sort-menu");
const progress = $("progress");
const cleanup = $("cleanup");
const summary = $("summary");
const list = $("list");
const bar = $("bar");
const confirmDlg = $<HTMLDialogElement>("confirm");
const forceBox = $<HTMLInputElement>("force");
const delBranchBox = $<HTMLInputElement>("del-branch");
const goBtn = $<HTMLButtonElement>("confirm-go");
const cancelBtn = $<HTMLButtonElement>("confirm-cancel");
const drawer = $("drawer");
const hideNoise = $<HTMLInputElement>("hide-noise");
const ignoredOk = $<HTMLInputElement>("ignored-ok");
const viewsEl = $("views");
const ageEl = $("age");
const sessionsOk = $<HTMLInputElement>("sessions-ok");

type View = "worktrees" | "sessions";
type SortKey = "safe" | "largest" | "newest" | "oldest";
const SORTS: Record<View, [SortKey, string][]> = {
  worktrees: [
    ["safe", "Safe to delete first"],
    ["largest", "Largest first"],
    ["newest", "Newest commit first"],
    ["oldest", "Oldest commit first"],
  ],
  sessions: [
    ["largest", "Largest first"],
    ["newest", "Recently archived first"],
    ["oldest", "Archived longest ago first"],
  ],
};
const AGES = [
  [0, "Any time"],
  [7, "Over 7 days ago"],
  [30, "Over 30 days ago"],
  [90, "Over 90 days ago"],
] as const;

let view: View = localStorage.view === "sessions" ? "sessions" : "worktrees";
const savedSort = (v: View) => SORTS[v].find(([k]) => k === localStorage[v === "sessions" ? "sessionSort" : "sort"])?.[0] ?? SORTS[v][0][0];
const sortKeys: Record<View, SortKey> = { worktrees: savedSort("worktrees"), sessions: savedSort("sessions") };
let minAge = 0;

let roots: string[] = JSON.parse(localStorage.roots ?? "null") ?? ["~/Desktop/workfolder"];
let depth = Number(localStorage.depth ?? 3);
let last: Scan | null = null;
let scanError = "";
const NO_SESSIONS: Sessions = { app_open: false, archived: [], active_dirs: [] };
let claude: Sessions | null = null;
let claudeError = "";
/** Worktree paths and archived session ids; a path starts with "/", so the two never clash. */
const selected = new Set<string>();
/** Groups the person opened or closed by hand; the rest follow the default for their view. */
const toggled = new Map<string, boolean>();
const sizes = new Map<string, number>();
let drawerFiles: FileChange[] = [];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const spin = (cls = "size-3") =>
  `<svg class="${cls} animate-spin" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-opacity=".25" stroke-width="2"/><path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;
const tick = (cls = "size-3") =>
  `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg>`;
const cross = (cls = "size-3") =>
  `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8"/></svg>`;
const refreshIcon = (cls = "size-3.5") =>
  `<svg class="${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.5 2.5v3h-3"/></svg>`;
const bone = (w: string) => `<span class="inline-block h-2.5 ${w} rounded bg-zinc-200 dark:bg-zinc-800 animate-pulse"></span>`;

function ago(secs: number | null) {
  if (secs == null) return "";
  const d = Date.now() / 1000 - secs;
  if (d < 3600) return `${Math.max(1, Math.round(d / 60))}m ago`;
  if (d < 86400) return `${Math.round(d / 3600)}h ago`;
  return `${Math.round(d / 86400)}d ago`;
}

function fmt(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i > 0 && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

const isMain = (r: Repo, w: Worktree) => w.path === r.root;
const removable = (r: Repo, w: Worktree) => !isMain(r, w) && !w.locked && !w.bare;
const isSafe = (r: Repo, w: Worktree) => removable(r, w) && (w.prunable || (w.dirty === 0 && w.merge != null));
const mergeLabel = { merged: "merged", squashed: "squash-merged", gone: "remote branch deleted" };
const branchDeletable = (w: Worktree) => w.merge === "merged" || w.merge === "squashed";
// Lower sorts first: what can go without loss comes to the top.
const rank = (r: Repo, w: Worktree) =>
  isMain(r, w) ? -1 : w.prunable ? 0 : isSafe(r, w) ? 1 : w.dirty === 0 ? 2 : 3;

/** Bytes on disk, 0 for a folder that is gone, undefined while still measuring. */
const sizeOf = (w: Worktree) => (w.prunable ? 0 : sizes.get(w.path));
function total(ws: Worktree[]) {
  let bytes = 0;
  let pending = false;
  for (const w of ws) {
    const s = sizeOf(w);
    if (s === undefined) pending = true;
    else bytes += s;
  }
  return { bytes, pending };
}
const totalText = (t: { bytes: number; pending: boolean }) =>
  !t.pending
    ? fmt(t.bytes)
    : `<span class="inline-flex items-center gap-1">${t.bytes ? `${fmt(t.bytes)}+` : "measuring"} ${spin()}</span>`;

// Folders that are gone have no date, so they count as oldest.
const when = (w: Worktree) => w.last_commit ?? 0;
const linked = (r: Repo) => r.worktrees.filter((w) => !isMain(r, w));
const linkedTimes = (r: Repo) => {
  const t = linked(r).map(when);
  return t.length ? t : [0];
};
const safeCount = (r: Repo) => r.worktrees.filter((w) => isSafe(r, w)).length;

// The main worktree always stays on top of its repo.
function byWt(r: Repo, a: Worktree, b: Worktree) {
  if (isMain(r, a) || isMain(r, b)) return isMain(r, a) ? -1 : 1;
  if (sortKeys.worktrees === "largest") return (sizeOf(b) ?? -1) - (sizeOf(a) ?? -1);
  if (sortKeys.worktrees === "newest") return when(b) - when(a);
  if (sortKeys.worktrees === "oldest") return when(a) - when(b);
  return rank(r, a) - rank(r, b);
}

function byRepo(a: Repo, b: Repo) {
  if (sortKeys.worktrees === "largest") return total(linked(b)).bytes - total(linked(a)).bytes;
  if (sortKeys.worktrees === "newest") return Math.max(...linkedTimes(b)) - Math.max(...linkedTimes(a));
  if (sortKeys.worktrees === "oldest") return Math.min(...linkedTimes(a)) - Math.min(...linkedTimes(b));
  return safeCount(b) - safeCount(a);
}

function findWt(path: string) {
  for (const r of last?.repos ?? []) for (const w of r.worktrees) if (w.path === path) return { r, w };
  return null;
}

const findSession = (id: string) => claude?.archived.find((s) => s.id === id);

const inside = (dir: string, folder: string) => dir === folder || dir.startsWith(`${folder}/`);
/** Only archived Claude Code sessions worked in this worktree, so nobody is coming back to it. */
const sessionArchived = (w: Worktree) =>
  !!claude?.archived.some((s) => inside(s.dir, w.path)) && !claude.active_dirs.some((d) => inside(d, w.path));

const safeList = () => (last?.repos ?? []).flatMap((r) => r.worktrees.filter((w) => isSafe(r, w)));

/* ---------- views ---------- */

const segment = (on: boolean, wide = false) =>
  `h-6 ${wide ? "px-2.5" : "w-7"} rounded-md text-xs tabular-nums whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 ${
    on ? "bg-white dark:bg-zinc-600 shadow-sm font-medium" : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
  }`;

function renderViews() {
  const tabs: [View, string, number | undefined][] = [
    ["worktrees", "Worktrees", last?.repos.flatMap(linked).length],
    ["sessions", "Claude sessions", claude?.archived.length],
  ];
  const focused = viewsEl.contains(document.activeElement);
  viewsEl.innerHTML = tabs
    .map(
      ([v, label, n]) => `<button role="tab" aria-selected="${v === view}" tabindex="${v === view ? 0 : -1}" data-view="${v}"
        class="${segment(v === view, true)}">${label}${n == null ? "" : ` <span class="opacity-60">${n}</span>`}</button>`,
    )
    .join("");
  if (focused) viewsEl.querySelector<HTMLElement>('[aria-selected="true"]')!.focus();
}

function setView(v: View) {
  if (v === view) return;
  view = localStorage.view = v;
  filterInput.value = "";
  syncView();
  render();
}

function syncView() {
  $("worktree-tools").hidden = view !== "worktrees";
  $("session-tools").hidden = view !== "sessions";
  filterInput.placeholder = view === "worktrees" ? "Filter by repo, branch or path" : "Filter by session title or project";
  renderViews();
  renderSort();
  syncScanBtn();
}

function syncScanBtn() {
  scanBtn.disabled = scanning || (view === "worktrees" && !roots.length);
}

viewsEl.addEventListener("click", (e) => {
  const v = (e.target as HTMLElement).closest<HTMLElement>("[data-view]")?.dataset.view;
  if (v) setView(v as View);
});
viewsEl.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  e.preventDefault();
  setView(view === "worktrees" ? "sessions" : "worktrees");
});

/* ---------- archived age ---------- */

function renderAge() {
  ageEl.innerHTML = AGES.map(
    ([days, label]) => `<button role="radio" aria-checked="${days === minAge}" tabindex="${days === minAge ? 0 : -1}" data-age="${days}"
      class="${segment(days === minAge, true)}">${label}</button>`,
  ).join("");
}

function setAge(days: number) {
  minAge = days;
  // What the age rules out is no longer meant to go.
  const kept = new Set(shownSessions().map((s) => s.id));
  for (const s of claude?.archived ?? []) if (!kept.has(s.id)) selected.delete(s.id);
  renderAge();
  ageEl.querySelector<HTMLElement>('[aria-checked="true"]')!.focus();
  render();
}

ageEl.addEventListener("click", (e) => {
  const days = (e.target as HTMLElement).closest<HTMLElement>("[data-age]")?.dataset.age;
  if (days) setAge(Number(days));
});
ageEl.addEventListener("keydown", (e) => {
  const step = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  const next = AGES[AGES.findIndex(([d]) => d === minAge) + step];
  if (next) setAge(next[0]);
});

/* ---------- roots ---------- */

function renderRoots() {
  rootsList.innerHTML = roots
    .map(
      (p, i) => `
      <li class="flex h-8 items-center gap-1 rounded-full bg-zinc-200 dark:bg-zinc-800 pl-3 pr-1.5 font-mono text-xs" title="${esc(p)}">
        ${esc(home(p))}
        <button data-unroot="${i}" aria-label="Stop scanning ${esc(p)}" class="grid size-5 place-items-center rounded-full leading-none text-zinc-500 hover:bg-zinc-300 hover:text-zinc-900 dark:hover:bg-zinc-700 dark:hover:text-zinc-100">×</button>
      </li>`,
    )
    .join("");
  syncScanBtn();
}

function saveRoots() {
  localStorage.roots = JSON.stringify(roots);
  renderRoots();
}

$("add-root").addEventListener("click", async () => {
  const picked = await open({ directory: true, multiple: true, title: "Choose folders to scan" });
  if (!picked) return;
  for (const p of [picked].flat()) if (!roots.includes(p)) roots.push(p);
  saveRoots();
  scan();
});

rootsList.addEventListener("click", (e) => {
  const i = (e.target as HTMLElement).closest<HTMLElement>("[data-unroot]")?.dataset.unroot;
  if (i == null) return;
  roots.splice(Number(i), 1);
  saveRoots();
  scan();
});

/* ---------- depth: segmented control ---------- */

function renderDepth() {
  depthEl.innerHTML = [1, 2, 3, 4, 5]
    .map(
      (n) => `<button role="radio" aria-checked="${n === depth}" tabindex="${n === depth ? 0 : -1}" data-depth="${n}"
        class="${segment(n === depth)}">${n}</button>`,
    )
    .join("");
}

function setDepth(n: number) {
  if (n < 1 || n > 5 || n === depth) return;
  depth = n;
  localStorage.depth = n;
  renderDepth();
  depthEl.querySelector<HTMLElement>(`[data-depth="${n}"]`)!.focus();
  scan();
}

depthEl.addEventListener("click", (e) => {
  const n = (e.target as HTMLElement).closest<HTMLElement>("[data-depth]")?.dataset.depth;
  if (n) setDepth(Number(n));
});
depthEl.addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === "ArrowUp") setDepth(depth + 1);
  else if (e.key === "ArrowLeft" || e.key === "ArrowDown") setDepth(depth - 1);
  else return;
  e.preventDefault();
});

/* ---------- sort: listbox menu ---------- */

let activeSort = 0;

function renderSort() {
  activeSort = Math.min(activeSort, SORTS[view].length - 1);
  $("sort-label").textContent = SORTS[view].find(([k]) => k === sortKeys[view])![1];
  sortMenu.innerHTML = SORTS[view].map(
    ([k, label], i) => `<li role="option" id="sort-${k}" data-sort="${k}" aria-selected="${k === sortKeys[view]}"
      class="flex items-center gap-2 rounded-md px-2 py-1.5 cursor-pointer ${i === activeSort ? "bg-zinc-100 dark:bg-zinc-800" : ""}">
      <span class="w-3 text-blue-600 dark:text-blue-400">${k === sortKeys[view] ? tick() : ""}</span>${label}</li>`,
  ).join("");
  sortMenu.setAttribute("aria-activedescendant", `sort-${SORTS[view][activeSort][0]}`);
}

function openSort() {
  activeSort = SORTS[view].findIndex(([k]) => k === sortKeys[view]);
  renderSort();
  sortMenu.hidden = false;
  sortBtn.setAttribute("aria-expanded", "true");
  sortMenu.focus();
}

function closeSort(refocus = true) {
  if (sortMenu.hidden) return;
  sortMenu.hidden = true;
  sortBtn.setAttribute("aria-expanded", "false");
  if (refocus) sortBtn.focus();
}

function chooseSort(k: SortKey, refocus: boolean) {
  sortKeys[view] = k;
  localStorage[view === "sessions" ? "sessionSort" : "sort"] = k;
  renderSort();
  closeSort(refocus);
  render();
}

sortBtn.addEventListener("click", () => (sortMenu.hidden ? openSort() : closeSort()));
sortBtn.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    openSort();
  }
});
sortMenu.addEventListener("click", (e) => {
  const k = (e.target as HTMLElement).closest<HTMLElement>("[data-sort]")?.dataset.sort;
  if (k) chooseSort(k as SortKey, false);
});
sortMenu.addEventListener("mousemove", (e) => {
  const k = (e.target as HTMLElement).closest<HTMLElement>("[data-sort]")?.dataset.sort;
  const i = SORTS[view].findIndex(([s]) => s === k);
  if (i >= 0 && i !== activeSort) {
    activeSort = i;
    renderSort();
  }
});
sortMenu.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") activeSort = (activeSort + 1) % SORTS[view].length;
  else if (e.key === "ArrowUp") activeSort = (activeSort - 1 + SORTS[view].length) % SORTS[view].length;
  else if (e.key === "Home") activeSort = 0;
  else if (e.key === "End") activeSort = SORTS[view].length - 1;
  else if (e.key === "Enter" || e.key === " ") return void (e.preventDefault(), chooseSort(SORTS[view][activeSort][0], true));
  else if (e.key === "Escape" || e.key === "Tab") return closeSort(e.key === "Escape");
  else return;
  e.preventDefault();
  renderSort();
});
document.addEventListener("mousedown", (e) => {
  const t = e.target as Node;
  if (!sortMenu.contains(t) && !sortBtn.contains(t)) closeSort(false);
});

/* ---------- list ---------- */

function badge(text: string, cls: string) {
  return `<span class="rounded px-1.5 py-0.5 text-[11px] font-medium ${cls}">${esc(text)}</span>`;
}

const tone = {
  quiet: "bg-zinc-200 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  safe: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300",
  gone: "bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-300",
  locked: "bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-300",
};

// One answer per row to "can this go?". Uncommitted work is shown apart, as its own button.
function stateChip(r: Repo, w: Worktree) {
  if (isMain(r, w)) return badge("Main checkout", tone.quiet);
  if (w.prunable) return badge("Folder deleted", tone.gone);
  if (w.locked) return badge("Locked", tone.locked);
  if (!w.branch) return badge("No branch", tone.quiet);
  if (!w.merge) return badge("Unmerged commits", tone.quiet);
  return isSafe(r, w) ? badge(`Safe · ${mergeLabel[w.merge]}`, tone.safe) : badge(mergeLabel[w.merge], tone.quiet);
}

function sizeCell(r: Repo, w: Worktree) {
  if (isMain(r, w)) return "";
  if (w.prunable) return `<span class="text-zinc-400">—</span>`;
  const s = sizeOf(w);
  if (s === undefined) return bone("w-10");
  return `<span class="${s >= 1024 ** 3 ? "font-semibold" : s >= 100 * 1024 ** 2 ? "font-medium" : "text-zinc-500"}">${fmt(s)}</span>`;
}

function row(r: Repo, w: Worktree) {
  const name = w.branch ?? (w.bare ? "bare" : `detached ${w.head.slice(0, 7)}`);
  const parent = r.root.slice(0, r.root.lastIndexOf("/") + 1);
  const short = w.path.startsWith(parent) ? w.path.slice(parent.length) : w.path;
  const changes = w.dirty
    ? `<button data-changes="${esc(w.path)}" class="rounded-full border border-amber-300 dark:border-amber-700 text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/30 px-2 py-0.5 text-[11px] font-medium">${w.dirty} uncommitted ›</button>`
    : "";
  const canPick = removable(r, w);
  const on = selected.has(w.path);
  return `
    <li class="flex items-center gap-3 px-4 py-2.5 ${on ? "bg-red-50 dark:bg-red-950/30" : ""}">
      <input type="checkbox" data-pick="${esc(w.path)}" ${on ? "checked" : ""} ${canPick ? "" : "disabled"}
        aria-label="Select ${esc(name)}" class="check danger ${canPick ? "" : "invisible"}" />
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="font-medium truncate ${w.branch ? "" : "italic text-zinc-500"}">${esc(name)}</span>${stateChip(r, w)}${!isMain(r, w) && sessionArchived(w) ? badge("Claude session archived", tone.quiet) : ""}${changes}
        </div>
        <div class="font-mono text-[11px] text-zinc-500 truncate" title="${esc(w.path)}">${esc(short)}</div>
      </div>
      <span class="w-16 text-right text-xs tabular-nums">${sizeCell(r, w)}</span>
      <span class="w-14 text-right text-xs text-zinc-500 tabular-nums">${ago(w.last_commit)}</span>
      <span class="w-32 flex justify-end gap-3">
        ${w.prunable ? "" : `<button data-reveal="${esc(w.path)}" class="text-xs text-blue-600 dark:text-blue-400 hover:underline">Reveal</button>`}
        <button data-copy="${esc(w.path)}" class="text-xs text-blue-600 dark:text-blue-400 hover:underline">Copy path</button>
      </span>
    </li>`;
}

const chevron = (open: boolean) =>
  `<svg class="size-3 shrink-0 text-zinc-400 transition-transform ${open ? "rotate-90" : ""}" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4.5 3 7.5 6l-3 3"/></svg>`;

/** A titled block whose rows can be folded away. `lead` sits before the title, `side` at the far end. */
function group(key: string, open: boolean, path: string, side: string, rows: () => string, lead = "") {
  return `
    <section class="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
      <header class="flex items-center gap-3 px-4 bg-zinc-100/60 dark:bg-zinc-800/40 ${open ? "border-b border-zinc-200 dark:border-zinc-800" : ""}">
        ${lead}
        <button data-toggle="${esc(key)}" aria-expanded="${open}" class="flex min-w-0 flex-1 items-center gap-2 py-2 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-500">
          ${chevron(open)}
          <span class="font-semibold whitespace-nowrap">${esc(path.split("/").pop() || path)}</span>
          <span class="font-mono text-[11px] text-zinc-500 truncate flex-1" title="${esc(path)}">${esc(home(path))}</span>
          <span class="text-xs text-zinc-500 tabular-nums whitespace-nowrap">${side}</span>
        </button>
      </header>
      ${open ? `<ul class="divide-y divide-zinc-100 dark:divide-zinc-800">${rows()}</ul>` : ""}
    </section>`;
}

function sessionRow(s: Session) {
  const on = selected.has(s.id);
  const where = s.dir === s.project ? "" : s.dir.startsWith(`${s.project}/`) ? s.dir.slice(s.project.length + 1) : home(s.dir);
  return `
    <li class="flex items-center gap-3 px-4 py-2 ${on ? "bg-red-50 dark:bg-red-950/30" : ""}">
      <input type="checkbox" data-pick="${esc(s.id)}" ${on ? "checked" : ""} ${s.running ? "disabled" : ""}
        aria-label="Select ${esc(s.title)}" class="check danger ${s.running ? "invisible" : ""}" />
      <div class="min-w-0 flex-1">
        <div class="flex items-center gap-2">
          <span class="truncate" title="${esc(s.title)}">${esc(s.title)}</span>${s.running ? badge("Still running", tone.locked) : ""}
        </div>
        ${where ? `<div class="font-mono text-[11px] text-zinc-500 truncate" title="${esc(s.dir)}">${esc(where)}</div>` : ""}
      </div>
      <span class="w-16 text-right text-xs tabular-nums text-zinc-500">${fmt(s.bytes)}</span>
      <span class="w-14 text-right text-xs text-zinc-500 tabular-nums">${ago(s.archived_at)}</span>
    </li>`;
}

const sessionBytes = (ss: Session[]) => ss.reduce((n, s) => n + s.bytes, 0);
const idle = (ss: Session[]) => ss.filter((s) => !s.running);

function shownSessions() {
  const q = filterInput.value.trim().toLowerCase();
  const before = Date.now() / 1000 - minAge * 86400;
  return (claude?.archived ?? []).filter(
    (s) => (!minAge || (s.archived_at != null && s.archived_at <= before)) && `${s.title} ${s.dir} ${s.project}`.toLowerCase().includes(q),
  );
}

function bySession(a: Session, b: Session) {
  if (sortKeys.sessions === "largest") return b.bytes - a.bytes;
  const age = (a.archived_at ?? 0) - (b.archived_at ?? 0);
  return sortKeys.sessions === "oldest" ? age : -age;
}

/** Sessions by project. Rows are sorted first, so a project's first row also places the project. */
function sessionGroups() {
  const byProject = new Map<string, Session[]>();
  for (const s of shownSessions().toSorted(bySession)) byProject.set(s.project, [...(byProject.get(s.project) ?? []), s]);
  const groups = [...byProject];
  return sortKeys.sessions === "largest" ? groups.toSorted((a, b) => sessionBytes(b[1]) - sessionBytes(a[1])) : groups;
}

function renderSessions() {
  if (claudeError) {
    summary.textContent = cleanup.innerHTML = "";
    list.innerHTML = `<p class="text-red-600 text-center py-16">${esc(claudeError)}</p>`;
    return;
  }
  if (!claude) return renderSkeleton();
  const shown = shownSessions();
  const free = idle(shown);
  const allPicked = free.every((s) => selected.has(s.id));
  summary.textContent = `${plural(claude.archived.length, "archived session")} · ${fmt(sessionBytes(claude.archived))}`;
  cleanup.innerHTML = free.length
    ? `<div class="flex items-center gap-5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-3">
        <div class="flex-1">
          <p class="font-semibold">${minAge ? `${plural(free.length, "session")} archived over ${minAge} days ago` : plural(free.length, "archived session")}</p>
          <p class="text-xs text-zinc-500">Removing a session deletes its conversation for good.</p>
        </div>
        <p class="text-lg font-semibold tabular-nums">${fmt(sessionBytes(free))}</p>
        <button data-select-sessions ${allPicked ? "disabled" : ""} class="rounded-md bg-zinc-900 text-white hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300 disabled:opacity-40 px-3 py-1.5 text-xs font-medium">${allPicked ? "All selected" : `Select all ${free.length}`}</button>
      </div>`
    : "";
  const groups = sessionGroups();
  // One line per project keeps a long list short. A single project, or a search, shows its sessions at once.
  const openByDefault = groups.length === 1 || !!filterInput.value.trim();
  list.innerHTML = groups.length
    ? groups
        .map(([project, ss]) => {
          const picked = ss.filter((s) => selected.has(s.id)).length;
          const canPick = idle(ss).length;
          const side = `${picked ? `<span class="text-red-600 dark:text-red-400">${picked} selected</span> · ` : ""}${plural(ss.length, "session")} · ${fmt(sessionBytes(ss))}`;
          const box = `<input type="checkbox" data-pick-project="${esc(project)}" data-part="${picked > 0 && picked < canPick}" ${canPick && picked === canPick ? "checked" : ""} ${canPick ? "" : "disabled"}
            aria-label="Select all sessions in ${esc(project)}" class="check danger ${canPick ? "" : "invisible"}" />`;
          return group(project, toggled.get(project) ?? openByDefault, project, side, () => ss.map(sessionRow).join(""), box);
        })
        .join("")
    : `<p class="text-zinc-500 text-center py-16">${claude.archived.length ? "No archived sessions match." : "No archived sessions. Archive one in the Claude app and it shows up here."}</p>`;
  for (const box of list.querySelectorAll<HTMLInputElement>('[data-part="true"]')) box.indeterminate = true;
}

function renderCleanup() {
  const safe = safeList();
  const allPicked = safe.length > 0 && safe.every((w) => selected.has(w.path));
  const t = total(safe);
  cleanup.innerHTML = safe.length
    ? `<div class="flex items-center gap-5 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3">
        <div class="flex-1">
          <p class="font-semibold text-emerald-900 dark:text-emerald-200">${plural(safe.length, "worktree")} can be removed without losing work</p>
          <p class="text-xs text-emerald-800/80 dark:text-emerald-300/80">No uncommitted changes and their commits are already merged, or the folder is already gone.</p>
        </div>
        <div class="text-right text-emerald-900 dark:text-emerald-200">
          <p class="text-lg font-semibold tabular-nums leading-tight">${totalText(t)}</p>
          <p class="text-[11px] opacity-80">${t.pending ? "measuring disk space" : "disk space to free"}</p>
        </div>
        <button data-select-safe ${allPicked ? "disabled" : ""} class="rounded-md bg-emerald-700 hover:bg-emerald-600 disabled:bg-emerald-700/40 text-white px-3 py-1.5 text-xs font-medium">${allPicked ? "All selected" : `Select all ${safe.length}`}</button>
      </div>`
    : `<div class="rounded-lg border border-zinc-200 dark:border-zinc-800 px-4 py-3">
        <p class="font-semibold">Nothing to clean up safely</p>
        <p class="text-xs text-zinc-500">Every other worktree has uncommitted changes or commits that are not merged. Open its changes to decide.</p>
      </div>`;
}

function renderSkeleton() {
  summary.textContent = "Scanning…";
  cleanup.innerHTML = `<div class="rounded-lg border border-zinc-200 dark:border-zinc-800 px-4 py-4 space-y-2">${bone("w-72")}<br>${bone("w-96")}</div>`;
  const rowBone = (i: number) => `
    <li class="flex items-center gap-3 px-4 py-3">
      ${bone("w-4")}
      <div class="flex-1 space-y-1.5">${bone(["w-48", "w-64", "w-40", "w-56"][i % 4])}<br>${bone("w-32")}</div>
      ${bone("w-10")} ${bone("w-12")}
    </li>`;
  list.innerHTML = [0, 1, 2]
    .map(
      (k) => `
    <section class="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
      <header class="px-4 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-100/60 dark:bg-zinc-800/40">${bone("w-40")}</header>
      <ul class="divide-y divide-zinc-100 dark:divide-zinc-800">${[0, 1, 2, 3].slice(0, 4 - k).map(rowBone).join("")}</ul>
    </section>`,
    )
    .join("");
}

function render() {
  // Redrawing replaces the rows; keep the keyboard where it was.
  const at = document.activeElement as HTMLElement | null;
  const attr = list.contains(at) ? ["data-toggle", "data-pick", "data-pick-project"].find((a) => at!.hasAttribute(a)) : undefined;
  const focus = attr && `[${attr}="${CSS.escape(at!.getAttribute(attr)!)}"]`;
  renderViews();
  if (view === "sessions") renderSessions();
  else renderWorktrees();
  renderBar();
  if (focus) list.querySelector<HTMLElement>(focus)?.focus();
}

function renderWorktrees() {
  if (scanError || !roots.length) {
    summary.textContent = cleanup.innerHTML = "";
    list.innerHTML = scanError
      ? `<p class="text-red-600 text-center py-16">${esc(scanError)}</p>`
      : `<p class="text-zinc-500 text-center py-16">Add a folder to look for worktrees.</p>`;
    return;
  }
  if (!last) return renderSkeleton();
  const q = filterInput.value.trim().toLowerCase();
  const repos = last.repos
    .map((r) => ({
      ...r,
      worktrees: (q && !r.root.toLowerCase().includes(q)
        ? r.worktrees.filter((w) => `${w.branch ?? ""} ${w.path}`.toLowerCase().includes(q))
        : r.worktrees
      ).toSorted((a, b) => byWt(r, a, b)),
    }))
    .filter((r) => r.worktrees.length)
    .toSorted((a, b) => byRepo(a, b) || a.root.localeCompare(b.root));

  const all = last.repos.flatMap(linked);
  summary.innerHTML = `${last.repos_scanned} repos · ${plural(all.length, "worktree")} · ${totalText(total(all))}`;
  renderCleanup();

  list.innerHTML = repos.length
    ? repos
        .map((r) =>
          group(r.root, toggled.get(r.root) ?? true, r.root, `${plural(linked(r).length, "worktree")} · ${totalText(total(linked(r)))}`, () =>
            r.worktrees.map((w) => row(r, w)).join(""),
          ),
        )
        .join("")
    : `<p class="text-zinc-500 text-center py-16">${q ? "Nothing matches that filter." : "No repos with extra worktrees in these folders."}</p>`;
}

let renderTimer = 0;
function renderSoon() {
  if (!renderTimer) renderTimer = window.setTimeout(() => ((renderTimer = 0), render()), 200);
}

/** Only what the open view lists, so nothing goes that is out of sight in the other one. */
const picked = () => [...selected].filter((key) => (view === "sessions" ? findSession(key) : findWt(key)));

function renderBar() {
  const keys = picked();
  bar.hidden = !keys.length;
  const ws = keys.map((p) => findWt(p)?.w).filter((w) => w != null);
  const dirty = ws.filter((w) => w.dirty).length;
  const t = total(ws);
  t.bytes += sessionBytes(keys.map(findSession).filter((s) => s != null));
  $("bar-text").innerHTML = `${keys.length} selected · ${totalText(t)}${dirty ? ` · <span class="text-amber-400 dark:text-amber-700">${dirty} with uncommitted changes</span>` : ""}`;
}

/* ---------- scanning and sizes ---------- */

let sizeRun = 0;
async function loadSizes() {
  const run = ++sizeRun;
  // Safe ones first, so the cleanup card's total settles before the rest.
  const todo = (last?.repos ?? [])
    .flatMap((r) => linked(r).filter((w) => !w.prunable && !sizes.has(w.path)).map((w) => ({ path: w.path, safe: isSafe(r, w) })))
    .toSorted((a, b) => Number(b.safe) - Number(a.safe))
    .map((x) => x.path);
  let next = 0;
  const worker = async () => {
    while (next < todo.length && run === sizeRun) {
      const path = todo[next++];
      sizes.set(path, (await invoke<number | null>("size", { path })) ?? 0);
      renderSoon();
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
}

let scanning = false;
let rescan = false;
let rescanFresh = false;
let lastScan = 0;

async function loadSessions() {
  try {
    claude = await invoke<Sessions>("sessions");
    claudeError = "";
  } catch (e) {
    claude = null;
    claudeError = String(e);
  }
  for (const key of [...selected]) if (!key.startsWith("/") && !findSession(key)) selected.delete(key);
  render(); // the worktree view marks worktrees whose session is archived
}

async function loadWorktrees() {
  if (!roots.length) {
    last = null;
    return render();
  }
  try {
    last = await invoke<Scan>("scan", { roots, depth });
    scanError = "";
    for (const key of [...selected]) if (key.startsWith("/") && !findWt(key)) selected.delete(key);
    loadSizes();
  } catch (e) {
    last = null;
    scanError = String(e);
  }
  render();
}

// quiet: a background refresh (window focus) that shows only the thin progress bar.
async function scan(fresh = false, quiet = false) {
  if (scanning) {
    rescan = true;
    rescanFresh ||= fresh;
    return;
  }
  scanning = true;
  lastScan = Date.now();
  if (fresh) sizes.clear();
  progress.hidden = false;
  if (!quiet) {
    scanBtn.disabled = true;
    scanBtn.innerHTML = `${spin("size-3.5")} Scanning`;
    if (view === "sessions" ? claude : last) list.classList.add("opacity-50");
    else renderSkeleton();
  }
  try {
    await Promise.all([loadWorktrees(), loadSessions()]);
  } finally {
    scanBtn.innerHTML = `${refreshIcon()} Refresh`;
    progress.hidden = true;
    list.classList.remove("opacity-50");
    scanning = false;
    syncScanBtn();
    // A depth or folder change made during the scan asked for another one.
    if (rescan) {
      const again = rescanFresh;
      rescan = rescanFresh = false;
      scan(again);
    }
  }
}

scanBtn.innerHTML = `${refreshIcon()} Refresh`;
scanBtn.addEventListener("click", () => scan(true));
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "r") {
    e.preventDefault(); // the webview would otherwise reload the whole page
    scan(true);
  }
});
// The webview's own menu (Reload, Inspect Element) is not part of the app; text fields keep theirs for paste.
document.addEventListener("contextmenu", (e) => {
  if (!(e.target as HTMLElement).closest("input, textarea")) e.preventDefault();
});
// Worktrees removed in a terminal or another app disappear when you come back.
window.addEventListener("focus", () => {
  if (!scanning && Date.now() - lastScan > 30_000 && !confirmDlg.open) scan(false, true);
});
filterInput.addEventListener("input", render);
cleanup.addEventListener("click", (e) => {
  const el = e.target as HTMLElement;
  if (el.closest("[data-select-safe]")) for (const w of safeList()) selected.add(w.path);
  else if (el.closest("[data-select-sessions]")) for (const s of idle(shownSessions())) selected.add(s.id);
  else return;
  render();
});
$("clear").addEventListener("click", () => {
  for (const key of picked()) selected.delete(key);
  render();
});

list.addEventListener("change", (e) => {
  const box = e.target as HTMLInputElement;
  const { pick, pickProject } = box.dataset;
  const keys = pick ? [pick] : pickProject != null ? idle(shownSessions().filter((s) => s.project === pickProject)).map((s) => s.id) : [];
  for (const key of keys) box.checked ? selected.add(key) : selected.delete(key);
  render();
});

list.addEventListener("click", async (e) => {
  const el = (e.target as HTMLElement).closest("button");
  if (!el) return;
  if (el.dataset.toggle != null) {
    toggled.set(el.dataset.toggle, el.getAttribute("aria-expanded") !== "true");
    render();
  }
  if (el.dataset.reveal) await revealItemInDir(el.dataset.reveal);
  if (el.dataset.changes) openDrawer(el.dataset.changes);
  if (el.dataset.copy) {
    await navigator.clipboard.writeText(el.dataset.copy);
    el.textContent = "Copied";
    setTimeout(() => (el.textContent = "Copy path"), 1200);
  }
});

/* ---------- remove ---------- */

type Phase = "confirm" | "running" | "done";
let phase: Phase = "confirm";
let stopAsked = false;
type Item = { r: Repo; w: Worktree; s?: undefined } | { s: Session; w?: undefined };
let items: Item[] = [];
const itemWts = () => items.flatMap((x) => (x.w ? [x.w] : []));
const itemSessions = () => items.flatMap((x) => (x.s ? [x.s] : []));
const itemBytes = (x: Item) => (x.w ? sizeOf(x.w) : x.s.bytes);
const itemsText = () => (itemSessions().length ? plural(items.length, "archived session") : plural(items.length, "worktree"));

const btnTone = {
  danger: "bg-red-600 hover:bg-red-500 text-white",
  neutral: "bg-zinc-200 hover:bg-zinc-300 text-zinc-900 dark:bg-zinc-700 dark:hover:bg-zinc-600 dark:text-zinc-100",
};
function setGo(text: string, t: keyof typeof btnTone, disabled = false) {
  goBtn.className = `flex items-center gap-1.5 rounded-md disabled:opacity-40 px-3 py-1.5 text-xs font-medium ${btnTone[t]}`;
  goBtn.innerHTML = text;
  goBtn.disabled = disabled;
}

function itemNote({ w }: Item) {
  if (!w) return `<span class="text-amber-600">conversation</span>`;
  if (w.prunable) return `<span class="text-zinc-500">folder already gone</span>`;
  const kept = ignoredBy.get(w.path)?.length;
  if (kept && !w.dirty) return `<span class="text-amber-600">${plural(kept, "ignored file")}</span>`;
  if (w.dirty) return `<span class="text-amber-600">${w.dirty} uncommitted</span>`;
  return `<span class="text-zinc-500">clean</span>`;
}

function setItem(i: number, icon: string, note?: string) {
  const li = $("confirm-list").querySelector<HTMLElement>(`[data-item="${i}"]`)!;
  li.querySelector("[data-icon]")!.innerHTML = icon;
  if (note != null) li.querySelector("[data-note]")!.innerHTML = note;
  li.scrollIntoView({ block: "nearest" });
}

let ignoredBy = new Map<string, string[]>();
let checkingIgnored = false;
let checkRun = 0;

function syncGo() {
  if (phase !== "confirm") return;
  const dirty = itemWts().filter((w) => w.dirty).length;
  const sessions = itemSessions().length > 0;
  const open = sessions && claude?.app_open !== false;
  $("claude-open").hidden = !open;
  const blocked =
    checkingIgnored ||
    (dirty > 0 && !forceBox.checked) ||
    (ignoredBy.size > 0 && !ignoredOk.checked) ||
    (sessions && (open || !sessionsOk.checked));
  setGo(checkingIgnored ? `${spin()} Checking` : `Remove ${items.length}`, "danger", blocked);
}

// `git worktree remove` deletes ignored files without asking, so list the ones nothing can recreate.
async function checkIgnored() {
  const run = ++checkRun;
  ignoredBy = new Map();
  checkingIgnored = true;
  ignoredOk.checked = false;
  $("ignored-box").hidden = true;
  const status = $("ignored-checking");
  status.hidden = !itemWts().length;
  status.innerHTML = `${spin()} Looking for files git ignores, like .env`;
  syncGo();
  const found = await Promise.all(
    itemWts()
      .filter((w) => !w.prunable)
      .map((w) => invoke<string[]>("ignored", { path: w.path }).then((files) => [w.path, files] as const)),
  );
  if (run !== checkRun || phase !== "confirm") return;
  for (const [path, files] of found) if (files.length) ignoredBy.set(path, files);
  checkingIgnored = false;

  if (ignoredBy.size) {
    status.hidden = true;
    const count = [...ignoredBy.values()].reduce((n, f) => n + f.length, 0);
    $("ignored-title").textContent = `${plural(count, "ignored file")} in ${plural(ignoredBy.size, "worktree")} ${count === 1 ? "exists" : "exist"} only there and would be deleted`;
    $("ignored-list").innerHTML = [...ignoredBy]
      .map(([path, files]) => {
        const shown = files.slice(0, 6).map((f) => `<code class="font-mono">${esc(f)}</code>`).join(", ");
        const more = files.length > 6 ? ` and ${files.length - 6}${files.length >= 100 ? "+" : ""} more` : "";
        return `<li><span class="font-mono opacity-70">${esc(path.split("/").pop()!)}:</span> ${shown}${more}</li>`;
      })
      .join("");
    $("ignored-box").hidden = false;
  } else {
    status.innerHTML = `<span class="text-emerald-600">${tick()}</span> No ignored files that need keeping, only build output and dependencies`;
  }
  items.forEach((item, i) => {
    const note = $("confirm-list").querySelector(`[data-item="${i}"] [data-note]`);
    if (note) note.innerHTML = itemNote(item);
  });
  syncGo();
}

$("remove").addEventListener("click", () => {
  phase = "confirm";
  stopAsked = false;
  items = picked().flatMap((key): Item[] => {
    const s = findSession(key);
    return s ? [{ s }] : [findWt(key) ?? []].flat();
  });
  const dirty = itemWts().filter((w) => w.dirty);
  const sessions = itemSessions();
  const t = total(itemWts());
  t.bytes += sessionBytes(sessions);
  $("confirm-title").textContent = `Remove ${itemsText()}?`;
  $("confirm-sub").innerHTML = !t.pending
    ? `Frees ${fmt(t.bytes)} on disk`
    : `<span class="inline-flex items-center gap-1.5">${spin()} ${t.bytes ? `Frees at least ${fmt(t.bytes)}, still measuring` : "Measuring disk space"}</span>`;
  $("confirm-list").innerHTML = items
    .map(
      (item, i) => `<li data-item="${i}" class="px-2 py-1 rounded">
        <div class="flex items-center gap-2">
          <span data-icon class="w-4 grid place-items-center text-zinc-300 dark:text-zinc-600">•</span>
          ${
            item.w
              ? `<span class="font-mono truncate flex-1" title="${esc(item.w.path)}">${esc(home(item.w.path))}</span>`
              : `<span class="truncate flex-1" title="${esc(item.s.dir)}">${esc(item.s.title)}</span>`
          }
          <span class="w-14 text-right text-zinc-500 tabular-nums">${item.w?.prunable ? "—" : itemBytes(item) === undefined ? bone("w-8") : fmt(itemBytes(item)!)}</span>
          <span data-note class="w-28 text-right whitespace-nowrap">${itemNote(item)}</span>
        </div>
        <p data-error hidden class="pl-6 text-red-600 whitespace-pre-wrap"></p>
      </li>`,
    )
    .join("");
  $("confirm-progress").hidden = true;
  $("confirm-options").hidden = false;
  $("force-row").hidden = !dirty.length;
  $("force-text").textContent = `Discard uncommitted changes in ${plural(dirty.length, "worktree")}. They cannot be recovered.`;
  forceBox.checked = false;
  $("del-branch-row").hidden = !itemWts().length;
  $("sessions-row").hidden = !sessions.length;
  $("sessions-text").textContent = `Delete ${plural(sessions.length, "conversation")} for good. ${sessions.length === 1 ? "It" : "They"} cannot be reopened in Claude or recovered.`;
  sessionsOk.checked = false;
  cancelBtn.hidden = false;
  cancelBtn.disabled = false;
  ignoredBy = new Map();
  confirmDlg.showModal();
  checkIgnored();
});

forceBox.addEventListener("change", syncGo);
ignoredOk.addEventListener("change", syncGo);
sessionsOk.addEventListener("change", syncGo);
// Coming back after quitting Claude unblocks the button.
window.addEventListener("focus", async () => {
  if (!confirmDlg.open || phase !== "confirm" || !itemSessions().length) return;
  const open = await invoke<boolean>("claude_open");
  if (claude) claude.app_open = open;
  syncGo();
});
confirmDlg.addEventListener("cancel", (e) => {
  if (phase === "running") e.preventDefault();
});

async function runRemoval() {
  phase = "running";
  $("confirm-options").hidden = true;
  $("confirm-progress").hidden = false;
  cancelBtn.disabled = true;
  setGo("Stop", "neutral");
  let done = 0;
  let failed = 0;
  let freed = 0;
  const fill = $("confirm-progress-fill");
  for (const [i, item] of items.entries()) {
    if (stopAsked) break;
    $("confirm-title").textContent = `Removing ${i + 1} of ${items.length}…`;
    $("confirm-sub").textContent = `Freed ${fmt(freed)} so far`;
    setItem(i, `<span class="text-zinc-500">${spin()}</span>`, `<span class="text-zinc-500">removing</span>`);
    try {
      if (item.w) {
        const { r, w } = item;
        await invoke("remove", {
          repo: r.root,
          path: w.path,
          missing: w.prunable,
          force: forceBox.checked,
          deleteBranch: delBranchBox.checked && branchDeletable(w) ? w.branch : null,
        });
      } else await invoke("remove_session", { id: item.s.id });
      setItem(i, `<span class="text-emerald-600">${tick()}</span>`, `<span class="text-emerald-600">removed</span>`);
      done++;
      freed += itemBytes(item) ?? 0;
      selected.delete(item.w ? item.w.path : item.s.id);
    } catch (err) {
      const msg = String(err);
      const li = $("confirm-list").querySelector<HTMLElement>(`[data-item="${i}"]`)!;
      const errEl = li.querySelector<HTMLElement>("[data-error]")!;
      errEl.hidden = false;
      errEl.textContent = msg;
      if (msg.startsWith("Worktree removed")) {
        // The folder went; only the branch was kept on purpose.
        errEl.className = "pl-6 text-amber-600 whitespace-pre-wrap";
        setItem(i, `<span class="text-emerald-600">${tick()}</span>`, `<span class="text-amber-600">branch kept</span>`);
        done++;
        freed += itemBytes(item) ?? 0;
        selected.delete(item.w ? item.w.path : item.s.id);
      } else {
        setItem(i, `<span class="text-red-600">${cross()}</span>`, `<span class="text-red-600">failed</span>`);
        failed++;
      }
    }
    fill.style.width = `${((i + 1) / items.length) * 100}%`;
  }
  phase = "done";
  const skipped = items.length - done - failed;
  $("confirm-title").textContent = done === items.length ? `Removed ${itemsText()}` : `Removed ${done} of ${items.length}`;
  $("confirm-sub").textContent = [`Freed ${fmt(freed)}`, failed && `${failed} failed`, skipped && `${skipped} not started`]
    .filter(Boolean)
    .join(" · ");
  cancelBtn.hidden = true;
  setGo("Done", "neutral");
  scan();
}

goBtn.addEventListener("click", (e) => {
  e.preventDefault();
  if (phase === "confirm") runRemoval();
  else if (phase === "running") {
    stopAsked = true;
    setGo(`${spin()} Stopping after this one`, "neutral", true);
  } else confirmDlg.close();
});

/* ---------- changes drawer ---------- */

const statusLabel: Record<string, string> = { M: "modified", A: "added", D: "deleted", R: "renamed", "?": "new" };

function diffHtml(diff: string) {
  return diff
    .split("\n")
    .map((l) => {
      const cls =
        l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ")
          ? "text-zinc-400"
          : l.startsWith("+")
            ? "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200"
            : l.startsWith("-")
              ? "bg-red-50 text-red-900 dark:bg-red-950/50 dark:text-red-200"
              : l.startsWith("@@")
                ? "text-blue-600 dark:text-blue-400"
                : "";
      return `<div class="px-4 ${cls}">${esc(l) || " "}</div>`;
    })
    .join("");
}

function renderDrawer() {
  const quiet = (f: FileChange) => f.noise || f.whitespace_only;
  const shown = hideNoise.checked ? drawerFiles.filter((f) => !quiet(f)) : drawerFiles;
  const hidden = drawerFiles.length - shown.length;
  const real = drawerFiles.filter((f) => !quiet(f));
  $("drawer-sub").textContent = drawerFiles.length
    ? `${plural(drawerFiles.length, "file")} · ${real.length} look like real work${hidden ? ` · ${hidden} noise hidden` : ""}`
    : "No uncommitted changes";
  $("drawer-body").innerHTML = shown.length
    ? shown
        .map(
          (f) => `
      <details class="border-b border-zinc-100 dark:border-zinc-800 group">
        <summary class="flex items-center gap-2 px-4 py-2 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/50 list-none">
          <svg class="size-3 text-zinc-400 transition-transform group-open:rotate-90" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4.5 3 7.5 6l-3 3"/></svg>
          <span class="w-16 text-[11px] text-zinc-500">${statusLabel[f.status] ?? f.status}</span>
          <span class="font-mono text-xs truncate flex-1">${esc(f.path)}</span>
          ${f.noise ? badge("noise", tone.quiet) : ""}
          ${f.whitespace_only ? badge("whitespace only", tone.quiet) : ""}
          ${f.binary ? badge("binary", tone.quiet) : ""}
          <span class="text-xs tabular-nums text-emerald-600">+${f.added}</span>
          <span class="text-xs tabular-nums text-red-600">−${f.removed}</span>
        </summary>
        <pre class="text-[11px] leading-5 font-mono overflow-x-auto py-2 bg-zinc-50 dark:bg-zinc-950">${diffHtml(f.diff)}</pre>
      </details>`,
        )
        .join("")
    : `<p class="text-zinc-500 text-center py-16">${hidden ? "Only noise here: lockfiles, build output or whitespace." : "Nothing to show."}</p>`;
}

async function openDrawer(path: string) {
  const hit = findWt(path);
  $("drawer-title").textContent = hit?.w.branch ?? home(path);
  $("drawer-sub").innerHTML = `<span class="inline-flex items-center gap-1.5">${spin()} Reading changes</span>`;
  $("drawer-body").innerHTML = [0, 1, 2, 3, 4]
    .map((i) => `<div class="flex items-center gap-3 px-4 py-2.5 border-b border-zinc-100 dark:border-zinc-800">${bone("w-12")} ${bone(["w-56", "w-40", "w-72", "w-48", "w-60"][i])}<span class="flex-1"></span>${bone("w-12")}</div>`)
    .join("");
  drawer.hidden = false;
  try {
    drawerFiles = await invoke<FileChange[]>("changes", { path });
    renderDrawer();
  } catch (e) {
    $("drawer-sub").textContent = String(e);
    $("drawer-body").innerHTML = "";
  }
}

hideNoise.addEventListener("change", renderDrawer);
$("drawer-close").addEventListener("click", () => (drawer.hidden = true));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !drawer.hidden && !confirmDlg.open && sortMenu.hidden) drawer.hidden = true;
});

/* ---------- updates ---------- */

let update: Update | null = null;
const updateGo = $<HTMLButtonElement>("update-go");

async function checkUpdate() {
  try {
    update = await check();
  } catch {
    return; // offline, or no release feed reachable: stay quiet
  }
  if (!update) return;
  $("update-text").textContent = `Broom ${update.version} is available. You have ${update.currentVersion}.`;
  $("update").hidden = false;
}

$("update-later").addEventListener("click", () => ($("update").hidden = true));
updateGo.addEventListener("click", async () => {
  if (!update) return;
  updateGo.disabled = true;
  $("update-later").hidden = true;
  let got = 0;
  let size = 0;
  try {
    await update.downloadAndInstall((e) => {
      if (e.event === "Started") size = e.data.contentLength ?? 0;
      else if (e.event === "Progress") {
        got += e.data.chunkLength;
        updateGo.innerHTML = `${spin()} Downloading ${size ? `${Math.round((got / size) * 100)}%` : fmt(got)}`;
      } else updateGo.innerHTML = `${spin()} Restarting`;
    });
    await relaunch();
  } catch (err) {
    $("update-text").textContent = `Update failed: ${err}`;
    updateGo.disabled = false;
    updateGo.textContent = "Try again";
  }
});

renderRoots();
renderDepth();
renderAge();
syncView();
scan();
checkUpdate();
