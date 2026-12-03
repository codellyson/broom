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

const SORTS = [
  ["safe", "Safe to delete first"],
  ["largest", "Largest first"],
  ["newest", "Newest commit first"],
  ["oldest", "Oldest commit first"],
] as const;
type SortKey = (typeof SORTS)[number][0];

let roots: string[] = JSON.parse(localStorage.roots ?? "null") ?? ["~/Desktop/workfolder"];
let depth = Number(localStorage.depth ?? 3);
let sortKey: SortKey = SORTS.some(([k]) => k === localStorage.sort) ? localStorage.sort : "safe";
let last: Scan | null = null;
const selected = new Set<string>();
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
  if (sortKey === "largest") return (sizeOf(b) ?? -1) - (sizeOf(a) ?? -1);
  if (sortKey === "newest") return when(b) - when(a);
  if (sortKey === "oldest") return when(a) - when(b);
  return rank(r, a) - rank(r, b);
}

function byRepo(a: Repo, b: Repo) {
  if (sortKey === "largest") return total(linked(b)).bytes - total(linked(a)).bytes;
  if (sortKey === "newest") return Math.max(...linkedTimes(b)) - Math.max(...linkedTimes(a));
  if (sortKey === "oldest") return Math.min(...linkedTimes(a)) - Math.min(...linkedTimes(b));
  return safeCount(b) - safeCount(a);
}

function findWt(path: string) {
  for (const r of last?.repos ?? []) for (const w of r.worktrees) if (w.path === path) return { r, w };
  return null;
}

const safeList = () => (last?.repos ?? []).flatMap((r) => r.worktrees.filter((w) => isSafe(r, w)));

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
  scanBtn.disabled = !roots.length;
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
  if (roots.length) scan();
});

/* ---------- depth: segmented control ---------- */

function renderDepth() {
  depthEl.innerHTML = [1, 2, 3, 4, 5]
    .map(
      (n) => `<button role="radio" aria-checked="${n === depth}" tabindex="${n === depth ? 0 : -1}" data-depth="${n}"
        class="h-6 w-7 rounded-md text-xs tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 ${
          n === depth
            ? "bg-white dark:bg-zinc-600 shadow-sm font-medium"
            : "text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
        }">${n}</button>`,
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
  $("sort-label").textContent = SORTS.find(([k]) => k === sortKey)![1];
  sortMenu.innerHTML = SORTS.map(
    ([k, label], i) => `<li role="option" id="sort-${k}" data-sort="${k}" aria-selected="${k === sortKey}"
      class="flex items-center gap-2 rounded-md px-2 py-1.5 cursor-pointer ${i === activeSort ? "bg-zinc-100 dark:bg-zinc-800" : ""}">
      <span class="w-3 text-blue-600 dark:text-blue-400">${k === sortKey ? tick() : ""}</span>${label}</li>`,
  ).join("");
  sortMenu.setAttribute("aria-activedescendant", `sort-${SORTS[activeSort][0]}`);
}

function openSort() {
  activeSort = SORTS.findIndex(([k]) => k === sortKey);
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
  sortKey = k;
  localStorage.sort = k;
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
  const i = SORTS.findIndex(([s]) => s === k);
  if (i >= 0 && i !== activeSort) {
    activeSort = i;
    renderSort();
  }
});
sortMenu.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") activeSort = (activeSort + 1) % SORTS.length;
  else if (e.key === "ArrowUp") activeSort = (activeSort - 1 + SORTS.length) % SORTS.length;
  else if (e.key === "Home") activeSort = 0;
  else if (e.key === "End") activeSort = SORTS.length - 1;
  else if (e.key === "Enter" || e.key === " ") return void (e.preventDefault(), chooseSort(SORTS[activeSort][0], true));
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
          <span class="font-medium truncate ${w.branch ? "" : "italic text-zinc-500"}">${esc(name)}</span>${stateChip(r, w)}${changes}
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
  if (!last) return;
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
        .map(
          (r) => `
      <section class="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
        <header class="flex items-center gap-2 px-4 py-2 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-100/60 dark:bg-zinc-800/40">
          <h2 class="font-semibold">${esc(r.root.split("/").pop()!)}</h2>
          <span class="font-mono text-[11px] text-zinc-500 truncate flex-1">${esc(home(r.root))}</span>
          <span class="text-xs text-zinc-500 tabular-nums">${plural(linked(r).length, "worktree")} · ${totalText(total(linked(r)))}</span>
        </header>
        <ul class="divide-y divide-zinc-100 dark:divide-zinc-800">${r.worktrees.map((w) => row(r, w)).join("")}</ul>
      </section>`,
        )
        .join("")
    : `<p class="text-zinc-500 text-center py-16">${q ? "Nothing matches that filter." : "No repos with extra worktrees in these folders."}</p>`;
  renderBar();
}

let renderTimer = 0;
function renderSoon() {
  if (!renderTimer) renderTimer = window.setTimeout(() => ((renderTimer = 0), render()), 200);
}

function renderBar() {
  bar.hidden = !selected.size;
  const ws = [...selected].map((p) => findWt(p)?.w).filter((w) => w != null);
  const dirty = ws.filter((w) => w.dirty).length;
  $("bar-text").innerHTML = `${selected.size} selected · ${totalText(total(ws))}${dirty ? ` · <span class="text-amber-400 dark:text-amber-700">${dirty} with uncommitted changes</span>` : ""}`;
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

// quiet: a background refresh (window focus) that shows only the thin progress bar.
async function scan(fresh = false, quiet = false) {
  if (!roots.length) return;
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
    if (last) list.classList.add("opacity-50");
    else renderSkeleton();
  }
  try {
    last = await invoke<Scan>("scan", { roots, depth });
    for (const p of [...selected]) if (!findWt(p)) selected.delete(p);
    render();
    loadSizes();
  } catch (e) {
    last = null;
    summary.textContent = "";
    cleanup.innerHTML = "";
    list.innerHTML = `<p class="text-red-600 text-center py-16">${esc(String(e))}</p>`;
  } finally {
    scanBtn.innerHTML = `${refreshIcon()} Refresh`;
    scanBtn.disabled = !roots.length;
    progress.hidden = true;
    list.classList.remove("opacity-50");
    scanning = false;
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
  if (!(e.target as HTMLElement).closest("[data-select-safe]")) return;
  for (const w of safeList()) selected.add(w.path);
  render();
});
$("clear").addEventListener("click", () => {
  selected.clear();
  render();
});

list.addEventListener("change", (e) => {
  const box = e.target as HTMLInputElement;
  if (!box.dataset.pick) return;
  box.checked ? selected.add(box.dataset.pick) : selected.delete(box.dataset.pick);
  box.closest("li")!.classList.toggle("bg-red-50", box.checked);
  box.closest("li")!.classList.toggle("dark:bg-red-950/30", box.checked);
  renderBar();
  renderCleanup();
});

list.addEventListener("click", async (e) => {
  const el = (e.target as HTMLElement).closest("button");
  if (!el) return;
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
let items: { r: Repo; w: Worktree }[] = [];

const btnTone = {
  danger: "bg-red-600 hover:bg-red-500 text-white",
  neutral: "bg-zinc-200 hover:bg-zinc-300 text-zinc-900 dark:bg-zinc-700 dark:hover:bg-zinc-600 dark:text-zinc-100",
};
function setGo(text: string, t: keyof typeof btnTone, disabled = false) {
  goBtn.className = `flex items-center gap-1.5 rounded-md disabled:opacity-40 px-3 py-1.5 text-xs font-medium ${btnTone[t]}`;
  goBtn.innerHTML = text;
  goBtn.disabled = disabled;
}

function itemNote(w: Worktree) {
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
  const dirty = items.filter(({ w }) => w.dirty).length;
  const blocked = checkingIgnored || (dirty > 0 && !forceBox.checked) || (ignoredBy.size > 0 && !ignoredOk.checked);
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
  status.hidden = false;
  status.innerHTML = `${spin()} Looking for files git ignores, like .env`;
  syncGo();
  const found = await Promise.all(
    items
      .filter(({ w }) => !w.prunable)
      .map(({ w }) => invoke<string[]>("ignored", { path: w.path }).then((files) => [w.path, files] as const)),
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
  items.forEach(({ w }, i) => {
    const note = $("confirm-list").querySelector(`[data-item="${i}"] [data-note]`);
    if (note) note.innerHTML = itemNote(w);
  });
  syncGo();
}

$("remove").addEventListener("click", () => {
  phase = "confirm";
  stopAsked = false;
  items = [...selected].map(findWt).filter((x) => x != null);
  const dirty = items.filter(({ w }) => w.dirty);
  const t = total(items.map(({ w }) => w));
  $("confirm-title").textContent = `Remove ${plural(items.length, "worktree")}?`;
  $("confirm-sub").innerHTML = !t.pending
    ? `Frees ${fmt(t.bytes)} on disk`
    : `<span class="inline-flex items-center gap-1.5">${spin()} ${t.bytes ? `Frees at least ${fmt(t.bytes)}, still measuring` : "Measuring disk space"}</span>`;
  $("confirm-list").innerHTML = items
    .map(
      ({ w }, i) => `<li data-item="${i}" class="px-2 py-1 rounded">
        <div class="flex items-center gap-2">
          <span data-icon class="w-4 grid place-items-center text-zinc-300 dark:text-zinc-600">•</span>
          <span class="font-mono truncate flex-1" title="${esc(w.path)}">${esc(home(w.path))}</span>
          <span class="w-14 text-right text-zinc-500 tabular-nums">${w.prunable ? "—" : sizeOf(w) === undefined ? bone("w-8") : fmt(sizeOf(w)!)}</span>
          <span data-note class="w-28 text-right whitespace-nowrap">${itemNote(w)}</span>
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
  cancelBtn.hidden = false;
  cancelBtn.disabled = false;
  ignoredBy = new Map();
  confirmDlg.showModal();
  checkIgnored();
});

forceBox.addEventListener("change", syncGo);
ignoredOk.addEventListener("change", syncGo);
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
  for (const [i, { r, w }] of items.entries()) {
    if (stopAsked) break;
    $("confirm-title").textContent = `Removing ${i + 1} of ${items.length}…`;
    $("confirm-sub").textContent = `Freed ${fmt(freed)} so far`;
    setItem(i, `<span class="text-zinc-500">${spin()}</span>`, `<span class="text-zinc-500">removing</span>`);
    try {
      await invoke("remove", {
        repo: r.root,
        path: w.path,
        missing: w.prunable,
        force: forceBox.checked,
        deleteBranch: delBranchBox.checked && branchDeletable(w) ? w.branch : null,
      });
      setItem(i, `<span class="text-emerald-600">${tick()}</span>`, `<span class="text-emerald-600">removed</span>`);
      done++;
      freed += sizeOf(w) ?? 0;
      selected.delete(w.path);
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
        freed += sizeOf(w) ?? 0;
        selected.delete(w.path);
      } else {
        setItem(i, `<span class="text-red-600">${cross()}</span>`, `<span class="text-red-600">failed</span>`);
        failed++;
      }
    }
    fill.style.width = `${((i + 1) / items.length) * 100}%`;
  }
  phase = "done";
  const skipped = items.length - done - failed;
  $("confirm-title").textContent = `Removed ${done} of ${plural(items.length, "worktree")}`;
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
renderSort();
scan();
checkUpdate();
