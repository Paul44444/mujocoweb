// Visual overview of all environments (rows) and their tasks (tiles).
// A tile that builds on another task of the same row is a "variant" and says so.
// Clicking a tile loads it into the live simulation panel; the board shows the
// expected loading time (measured last time on this browser, else a default).

import {passwordNeeded, siteToken} from "./gate";
import {isaacTask, isaacTasks, onIsaacTasks} from "./isaactasks";
import {createSearchField} from "./searchfield";

export type TileRef = {engine: "isaaclab" | "mujoco"; task: string};

type Tile = TileRef & {
    title: string;
    detail: string;
    basedOn?: string; // title of the task this variant builds on
    estimateSec: number;
    tags?: string[];
};

type Row = {name: string; engine: string; description: string; tiles: Tile[]};

/** Isaac rows come from the backend's task catalog; only the MuJoCo row is fixed. */
function boardRows(): Row[] {
    const rows = new Map<string, Row>();
    for (const task of isaacTasks()) {
        const row = rows.get(task.row) ?? {name: task.row, engine: "NVIDIA Isaac Lab", description: "", tiles: []};
        if (task.row_detail) row.description = task.row_detail;
        row.tiles.push({engine: "isaaclab", task: task.id, title: task.title, detail: task.detail, basedOn: task.based_on, estimateSec: task.seconds ?? 8, tags: task.tags});
        rows.set(task.row, row);
    }
    return [...rows.values(), ...MUJOCO_ROWS];
}

const MUJOCO_ROWS: Row[] = [
    {
        name: "Adroit hand",
        engine: "MuJoCo · DAPG",
        description: "24-DoF Shadow-style hand with DAPG policies.",
        tiles: [
            {engine: "mujoco", task: "relocate", title: "Relocate", detail: "Move the ball to the target", estimateSec: 8, tags: ["DAPG", "Editable"]},
            {engine: "mujoco", task: "hammer", title: "Hammer", detail: "Hammer a nail", estimateSec: 8, tags: ["DAPG"]},
            {engine: "mujoco", task: "door", title: "Door", detail: "Open a door by its handle", estimateSec: 8, tags: ["DAPG"]},
            {engine: "mujoco", task: "pen", title: "Pen", detail: "Rotate a pen in hand", estimateSec: 8, tags: ["DAPG"]},
        ],
    },
];

const STORAGE_KEY = "mjw-task-load-seconds-v2"; // v2: warm in-process Isaac switching

// Pictures that come with the website: src/assets/thumbnails/<engine>/<task>.jpg.
// One saved from the live view takes precedence.
const BUILT_IN_THUMBS = import.meta.glob<string>("./assets/thumbnails/*/*.jpg", {eager: true, query: "?url", import: "default"});

// Crop the live frame to 16:9 and shrink it to a small JPEG.
export async function frameToThumbnail(image: HTMLImageElement): Promise<Blob | null> {
    const w = image.naturalWidth, h = image.naturalHeight;
    if (!w || !h) return null;
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 270;
    const target = 16 / 9;
    let sw = w, sh = h, sx = 0, sy = 0;
    if (w / h > target) { sw = h * target; sx = (w - sw) / 2; } else { sh = w / target; sy = (h - sh) / 2; }
    canvas.getContext("2d")!.drawImage(image, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob), "image/jpeg", 0.82));
}

function measured(): Record<string, number> {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}"); } catch { return {}; }
}
function remember(key: string, seconds: number): void {
    const all = measured();
    all[key] = Math.round(seconds);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(all)); } catch { /* private mode */ }
}
const keyOf = (t: TileRef) => `${t.engine}:${t.task}`;
const fmt = (s: number) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 6) / 10} min`);

function escapeHtml(text: string): string {
    return text.replace(/[&<>"]/g, (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]!));
}

export function initTaskBoard(options: {
    root: HTMLElement;
    getActive: () => TileRef;
    isActiveSame: (tile: TileRef) => boolean; // already loaded and connected
    load: (tile: TileRef) => Promise<void>;
    onLoaded?: () => void;
    captureFrame?: () => Promise<Blob | null>; // current live frame, for the thumbnail button
}): {refresh: () => void; needsThumbnail: (tile: TileRef) => boolean; saveThumbnail: (tile: TileRef, jpeg: Blob | null) => Promise<void>} {
    const {root} = options;
    let loading: {key: string; start: number; estimate: number} | null = null;
    let message: {text: string; kind: "ok" | "error"} | null = null;
    let ticker = 0;
    let thumbs: Record<string, number> = {};
    let thumbsLoaded = false;
    const attempted = new Set<string>();

    async function loadThumbs(): Promise<void> {
        try {
            const response = await fetch("/api/thumbnails");
            if (response.ok) thumbs = ((await response.json()) as {thumbs: Record<string, number>}).thumbs ?? {};
            thumbsLoaded = response.ok;
        } catch { /* board works without pictures */ }
        if (!loading) render();
    }

    async function saveThumbnail(tile: TileRef, jpeg: Blob | null): Promise<void> {
        if (!jpeg) throw new Error("The simulation shows no picture yet, so there is nothing to save as thumbnail.");
        attempted.add(keyOf(tile));
        const response = await fetch(`/api/thumbnails?key=${encodeURIComponent(keyOf(tile))}`, {
            method: "POST", headers: {"Content-Type": "image/jpeg", Authorization: `Bearer ${siteToken()}`}, body: jpeg,
        });
        const answer = await response.json().catch(() => ({})) as {uploadedAt?: number; detail?: string};
        if (response.status === 401) passwordNeeded();
        if (!response.ok || !answer.uploadedAt) throw new Error(answer.detail ?? `The thumbnail could not be saved (${response.status}).`);
        thumbs[keyOf(tile)] = answer.uploadedAt;
        if (!loading) render();
    }

    let hits: Set<string> | null = null; // result of the AI search; null = no search

    root.classList.add("task-board");
    root.innerHTML = `
      <header class="task-board-header">
        <div><h3>Environments &amp; tasks</h3><p>One row per environment. Click a tile to load it into the live simulation.</p></div>
        <button type="button" class="task-board-toggle" aria-expanded="true" data-tip="Collapse or expand the overview">▾</button>
      </header>
      <div class="task-board-search"></div>
      <p class="task-board-status" aria-live="polite" hidden></p>
      <div class="task-board-rows"></div>`;
    const rowsEl = root.querySelector<HTMLElement>(".task-board-rows")!;
    const searchEl = root.querySelector<HTMLElement>(".task-board-search")!;
    const statusEl = root.querySelector<HTMLElement>(".task-board-status")!;
    const toggle = root.querySelector<HTMLButtonElement>(".task-board-toggle")!;
    const collapsed = localStorage.getItem("mjw-task-board-collapsed") === "1";
    const setCollapsed = (value: boolean) => {
        rowsEl.hidden = value;
        searchEl.hidden = value;
        toggle.setAttribute("aria-expanded", String(!value));
        toggle.textContent = value ? "▸" : "▾";
        try { localStorage.setItem("mjw-task-board-collapsed", value ? "1" : "0"); } catch { /* ignore */ }
    };
    setCollapsed(collapsed);
    toggle.addEventListener("click", () => setCollapsed(!rowsEl.hidden));

    const estimateFor = (tile: Tile) => measured()[keyOf(tile)] ?? tile.estimateSec;

    function renderStatus(): void {
        if (loading) {
            const elapsed = (Date.now() - loading.start) / 1000;
            const left = loading.estimate - elapsed;
            statusEl.className = "task-board-status busy";
            statusEl.textContent = left > 0
                ? `Loading… ${fmt(elapsed)} elapsed · about ${fmt(left)} left (expected ${fmt(loading.estimate)})`
                : `Loading… ${fmt(elapsed)} elapsed · taking a bit longer than usual`;
            statusEl.hidden = false;
        } else if (message) {
            statusEl.className = `task-board-status ${message.kind}`;
            statusEl.textContent = message.text;
            statusEl.hidden = false;
        } else {
            statusEl.hidden = true;
        }
    }

    function render(): void {
        const active = options.getActive();
        const rows = boardRows()
            .map((row) => ({...row, tiles: row.tiles.filter((tile) => !hits || hits.has(keyOf(tile)))}))
            .filter((row) => row.tiles.length);
        rowsEl.innerHTML = !rows.length ? `<p class="task-board-empty">No task fits this search.</p>` : rows.map((row) => `
          <section class="task-row">
            <div class="task-row-head"><strong>${escapeHtml(row.name)}</strong><span>${escapeHtml(row.engine)}</span><small>${escapeHtml(row.description)}</small></div>
            <div class="task-row-tiles">
              ${row.tiles.map((tile) => {
                  const key = keyOf(tile);
                  const isActive = active.engine === tile.engine && active.task === tile.task;
                  const isLoading = loading?.key === key;
                  const known = measured()[key] !== undefined;
                  const picture = thumbs[key]
                      ? `/api/thumbnails?key=${encodeURIComponent(key)}&v=${thumbs[key]}`
                      : BUILT_IN_THUMBS[`./assets/thumbnails/${tile.engine}/${tile.task}.jpg`];
                  const cls = ["task-tile", tile.basedOn ? "variant" : "", isActive ? "active" : "", isLoading ? "loading" : ""].join(" ");
                  return `<button type="button" class="${cls}" data-engine="${tile.engine}" data-task="${tile.task}" ${loading && !isLoading ? "disabled" : ""}
                      data-tip="${escapeHtml(isActive ? "Currently loaded" : `Load ${tile.title} · about ${fmt(estimateFor(tile))}${known ? " (measured last time)" : ""}`)}">
                    <span class="task-tile-thumb">${picture
                        ? `<img src="${picture}" alt="" loading="lazy" decoding="async" />`
                        : `<span class="task-tile-nothumb">No preview yet</span>`}
                      ${isActive && options.captureFrame ? `<span class="task-tile-snap" role="button" tabindex="0" data-snap="1" data-tip="Save the current live frame as this task's thumbnail">📷</span>` : ""}
                    </span>
                    ${tile.basedOn ? `<span class="task-tile-variant">↳ variant of ${escapeHtml(tile.basedOn)}</span>` : ""}
                    <strong>${escapeHtml(tile.title)}</strong>
                    <span class="task-tile-detail">${escapeHtml(tile.detail)}</span>
                    <span class="task-tile-foot">
                      ${(tile.tags ?? []).map((tag) => `<em>${escapeHtml(tag)}</em>`).join("")}
                      <span class="task-tile-time">${isActive ? "● loaded" : isLoading ? "loading…" : `⏱ ~${fmt(estimateFor(tile))}`}</span>
                    </span>
                  </button>`;
              }).join("")}
            </div>
          </section>`).join("");
        renderStatus();
    }

    rowsEl.addEventListener("click", async (event) => {
        const snap = (event.target as Element).closest<HTMLElement>("[data-snap]");
        if (snap && options.captureFrame) {
            event.stopPropagation();
            const tile = options.getActive();
            const jpeg = await options.captureFrame();
            try {
                await saveThumbnail(tile, jpeg);
                message = {text: "✓ Thumbnail updated from the live frame.", kind: "ok"};
            } catch (error) {
                message = {text: `✗ ${error instanceof Error ? error.message : "The thumbnail could not be saved."}`, kind: "error"};
            }
            render();
            return;
        }
        const button = (event.target as Element).closest<HTMLButtonElement>(".task-tile");
        if (!button || loading) return;
        const tile = boardRows().flatMap((r) => r.tiles).find((t) => t.engine === button.dataset.engine && t.task === button.dataset.task);
        if (!tile) return;
        if (options.isActiveSame(tile)) {
            message = {text: `${tile.title} is already loaded.`, kind: "ok"};
            render();
            document.querySelector(".simulation-card")?.scrollIntoView({behavior: "smooth", block: "start"});
            return;
        }
        loading = {key: keyOf(tile), start: Date.now(), estimate: estimateFor(tile)};
        message = null;
        render();
        ticker = window.setInterval(renderStatus, 1000);
        document.querySelector(".simulation-card")?.scrollIntoView({behavior: "smooth", block: "start"});
        try {
            await options.load(tile);
            const seconds = (Date.now() - loading.start) / 1000;
            remember(keyOf(tile), seconds);
            message = {text: `✓ ${tile.title} loaded in ${fmt(seconds)}.`, kind: "ok"};
        } catch (error) {
            message = {text: `✗ ${error instanceof Error ? error.message : "Loading failed."}`, kind: "error"};
        } finally {
            window.clearInterval(ticker);
            loading = null;
            render();
            options.onLoaded?.();
        }
    });

    const search = createSearchField({
        mode: "tasks",
        store: "mujocoweb-task-searches",
        tip: "AI search: describe in your own words which tasks you want to see, in any language. For example “everything with test tubes” or “tasks I can train that need no camera”.",
        filtered: () => hits !== null,
        clear: () => { hits = null; render(); },
        search: async (_query, context) => {
            // Only lasting facts: a changed record would ask Claude again instead of using the last answer.
            const all = boardRows().flatMap((row) => row.tiles.map((tile) => {
                const info = tile.engine === "isaaclab" ? isaacTask(tile.task) : undefined;
                return {key: keyOf(tile), record: {
                    task: tile.task, title: tile.title, full_name: info?.name, description: tile.detail, environment: row.name, environment_description: row.description || undefined,
                    engine: row.engine, tags: tile.tags, variant_of: tile.basedOn,
                    can_be_trained_here: info ? info.trainable : tile.task === "relocate",
                    loading_seconds: tile.estimateSec}};
            }));
            const result = await context.ask(all.map((item) => item.record));
            if (!context.current()) return [];
            hits = new Set(result.matches.map((n) => all[n].key));
            render();
            return [`${hits.size} of ${all.length} tasks`, result.note];
        },
    });
    searchEl.append(search.form, search.pins, search.status);

    render();
    onIsaacTasks(() => { if (!loading) render(); });
    void loadThumbs();
    return {
        refresh: () => { if (!loading) render(); },
        // True when this task has no picture yet (asked once per page visit).
        needsThumbnail: (tile) => thumbsLoaded && !!siteToken() && !thumbs[keyOf(tile)] && !BUILT_IN_THUMBS[`./assets/thumbnails/${tile.engine}/${tile.task}.jpg`] && !attempted.has(keyOf(tile))
            && boardRows().some((row) => row.tiles.some((t) => keyOf(t) === keyOf(tile))),
        saveThumbnail,
    };
}
