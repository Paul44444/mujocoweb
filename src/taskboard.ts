// Visual overview of all environments (rows) and their tasks (tiles).
// A tile that builds on another task of the same row is a "variant" and says so.
// Clicking a tile loads it into the live simulation panel; the board shows the
// expected loading time (measured last time on this browser, else a default).

export type TileRef = {engine: "isaaclab" | "mujoco"; task: string};

type Tile = TileRef & {
    title: string;
    detail: string;
    basedOn?: string; // title of the task this variant builds on
    estimateSec: number;
    tags?: string[];
};

type Row = {name: string; engine: string; description: string; tiles: Tile[]};

const ROWS: Row[] = [
    {
        name: "Franka · Cube table",
        engine: "NVIDIA Isaac Lab",
        description: "Franka arm lifting a cube on a plain table.",
        tiles: [
            {engine: "isaaclab", task: "state", title: "Cube Lift · State", detail: "PPO policy with exact object state", estimateSec: 45, tags: ["PPO"]},
            {engine: "isaaclab", task: "vision", title: "Cube Lift · Vision", detail: "Stereo RGB pose estimate instead of state", basedOn: "Cube Lift · State", estimateSec: 50, tags: ["Vision"]},
        ],
    },
    {
        name: "Franka · Labware bench",
        engine: "NVIDIA Isaac Lab",
        description: "Test tube and twelve-hole rack on the lab table.",
        tiles: [
            {engine: "isaaclab", task: "labware_lift", title: "Stage 1 · Lift test tube", detail: "Reach, grasp and raise", estimateSec: 45, tags: ["PPO"]},
            {engine: "isaaclab", task: "graspgen", title: "GraspGenX tube pick", detail: "Pretrained grasp generator + IK", basedOn: "Stage 1 · Lift test tube", estimateSec: 60, tags: ["Pretrained"]},
            {engine: "isaaclab", task: "labware", title: "Stage 2 · Place in rack", detail: "Lift and place into the rack", basedOn: "Stage 1 · Lift test tube", estimateSec: 45, tags: ["PPO"]},
            {engine: "isaaclab", task: "rack_insert", title: "Upright tube → rack hole", detail: "Exact rack mesh with real holes", estimateSec: 50, tags: ["IK", "PPO"]},
            {engine: "isaaclab", task: "rack_vision", title: "Vision · Tube → rack", detail: "RGB-D markers, no truth pose", basedOn: "Upright tube → rack hole", estimateSec: 55, tags: ["Vision", "IK"]},
        ],
    },
    {
        name: "Franka · Rack + incubator",
        engine: "NVIDIA Isaac Lab",
        description: "Five-tube rack next to an articulated CO₂ incubator.",
        tiles: [
            {engine: "isaaclab", task: "rack_five", title: "Five tubes + incubator", detail: "Scene preview with physical door", estimateSec: 55, tags: ["Preview"]},
            {engine: "isaaclab", task: "incubator", title: "Rack → incubator", detail: "Tube into the incubator, door closes", basedOn: "Five tubes + incubator", estimateSec: 60, tags: ["IK"]},
        ],
    },
    {
        name: "Cell culture laboratory",
        engine: "NVIDIA Isaac Lab",
        description: "Full laboratory with furniture and equipment.",
        tiles: [
            {engine: "isaaclab", task: "cell_lab", title: "Cube lift in the lab", detail: "Physical-contact IK cube lift", estimateSec: 90, tags: ["IK"]},
            {engine: "isaaclab", task: "cell_lab_incubator", title: "Tube → incubator", detail: "Rack tube into the two-door incubator", basedOn: "Cube lift in the lab", estimateSec: 100, tags: ["IK"]},
        ],
    },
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

const STORAGE_KEY = "mjw-task-load-seconds";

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
}): {refresh: () => void} {
    const {root} = options;
    let loading: {key: string; start: number; estimate: number} | null = null;
    let message: {text: string; kind: "ok" | "error"} | null = null;
    let ticker = 0;

    root.classList.add("task-board");
    root.innerHTML = `
      <header class="task-board-header">
        <div><h3>Environments &amp; tasks</h3><p>One row per environment. Click a tile to load it into the live simulation.</p></div>
        <button type="button" class="task-board-toggle" aria-expanded="true" data-tip="Collapse or expand the overview">▾</button>
      </header>
      <p class="task-board-status" aria-live="polite" hidden></p>
      <div class="task-board-rows"></div>`;
    const rowsEl = root.querySelector<HTMLElement>(".task-board-rows")!;
    const statusEl = root.querySelector<HTMLElement>(".task-board-status")!;
    const toggle = root.querySelector<HTMLButtonElement>(".task-board-toggle")!;
    const collapsed = localStorage.getItem("mjw-task-board-collapsed") === "1";
    const setCollapsed = (value: boolean) => {
        rowsEl.hidden = value;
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
        rowsEl.innerHTML = ROWS.map((row) => `
          <section class="task-row">
            <div class="task-row-head"><strong>${escapeHtml(row.name)}</strong><span>${escapeHtml(row.engine)}</span><small>${escapeHtml(row.description)}</small></div>
            <div class="task-row-tiles">
              ${row.tiles.map((tile) => {
                  const key = keyOf(tile);
                  const isActive = active.engine === tile.engine && active.task === tile.task;
                  const isLoading = loading?.key === key;
                  const known = measured()[key] !== undefined;
                  const cls = ["task-tile", tile.basedOn ? "variant" : "", isActive ? "active" : "", isLoading ? "loading" : ""].join(" ");
                  return `<button type="button" class="${cls}" data-engine="${tile.engine}" data-task="${tile.task}" ${loading && !isLoading ? "disabled" : ""}
                      data-tip="${escapeHtml(isActive ? "Currently loaded" : `Load ${tile.title} · about ${fmt(estimateFor(tile))}${known ? " (measured last time)" : ""}`)}">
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
        const button = (event.target as Element).closest<HTMLButtonElement>(".task-tile");
        if (!button || loading) return;
        const tile = ROWS.flatMap((r) => r.tiles).find((t) => t.engine === button.dataset.engine && t.task === button.dataset.task);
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

    render();
    return {refresh: () => { if (!loading) render(); }};
}
