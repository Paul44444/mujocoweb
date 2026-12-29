// Training progress: one chart for local runs (this PC) and RunPod cloud jobs.
// Reward (or value loss) per iteration, up to four runs overlaid for comparison,
// checkpoints drawn on the curve. A local checkpoint plays in the live simulation
// with one click.

import { captureEvent } from "./analytics";
import { familyOf, initCheckpointTree, rootOf, type TreeCheckpoint, type TreeRun } from "./checkpointtree";
import { icon } from "./icons";
import { isaacTasks, onIsaacTasks } from "./isaactasks";
import type { Ahead, CloudAdapter, CloudJob, CloudSession, Imitation } from "./cloud";
import { expected, learnDuration, waitMeter, type Wait } from "./waitmeter";

type Metric = { iteration: number; reward_mean: number; vf_error_after?: number };
type CloudLive = { status?: { error?: string; phase?: string; bc_epoch?: number; bc_epochs?: number; bc_loss?: number }; metrics: Metric[]; checkpoints: string[]; phase?: string; started_at?: number; now?: number; manual_checkpoints?: string[] };
type CloudDetail = { live: CloudLive | null; ahead?: Ahead | null; saved?: { name: string; kept?: boolean }[]; metrics?: Metric[]; imitation?: Imitation | null };
type Range = { from: number; to: number };

type LocalRun = Imitation & {
    id: string;
    status: { status?: string; iteration?: number; started_at?: number; error?: string | null; phase?: string; bc_epoch?: number; bc_epochs?: number; bc_loss?: number };
    config: {
        name?: string; engine?: string; isaac_task?: string; iterations?: number; num_envs?: number; seed?: number;
        trajectories?: number; horizon?: number; resume_checkpoint?: string | null; demo_ids?: string[]; bc_epochs?: number;
    };
    metrics: { iteration: number; reward_mean: number; vf_error_after?: number }[];
    checkpoints: string[];
    manual_checkpoints?: string[];
};

/** Short record of any run on the home PC, also of those too old for the run list. */
type IndexedRun = {
    id: string; name: string; task: string; status: string; started_at: number | null; finished_at: number | null;
    iteration: number; iterations: number | null; num_envs: number | null; reward: number | null; best_reward: number | null;
    value_loss: number | null; checkpoints: number; resumed: boolean; demonstrations: number | null;
};

type DemoRecord = { id: string; name: string; steps: number; duration: number; task?: string };
/** A run whose checkpoints can be trained further. */
type ResumeRun = { value: string; name: string; checkpoints: string[]; demonstrations: number; startedAt: number };

export type TrainingProgressDeps = {
    user(): string;
    demos(): Promise<DemoRecord[]>;
    request<T>(path: string, init?: RequestInit): Promise<T>;
    cloudJob(id: string, range?: Range): Promise<CloudDetail>;
    currentTask(): string;
    taskName(task: string): string;
    playingCheckpoint(): string | null;
    play(task: string, checkpointId: string): Promise<void>;
    isVisible(): boolean;
};

type Point = { x: number; reward: number; loss: number | null };
type Checkpoint = { x: number; name: string; id: string; manual: boolean };
/** How a run was started and what it reports besides its curve. */
type Info = {
    envs?: number; seed?: number | null; trajectories?: number; horizon?: number; resume?: string | null; demos: number; bcEpochs: number;
    error?: string | null; imitating?: { epoch: number; epochs: number } | null; imitation?: Imitation | null;
};
type Series = {
    key: string; source: "local" | "cloud"; id: string; name: string; task: string;
    status: string; live: boolean; createdAt: number; totalIterations: number | null;
    points: Point[]; checkpoints: Checkpoint[];
    where: string; canStop: boolean; info: Info;
};

// Categorical slots 1–4, dark steps (validated on the panel surface #121216).
const COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05"];
const MAX_COMPARE = COLORS.length;
const PINS_KEY = "mujocoweb-run-searches";
const LIVE = new Set(["starting", "training", "paused", "booting", "isaac", "behavior_cloning"]);
const trainableTasks = () => isaacTasks().filter((task) => task.trainable);
// The one task outside Isaac Lab: fine-tuning a copy of the reference hand policy. It runs on the home PC only.
const MUJOCO = { id: "mujoco", name: "MuJoCo · Relocate (DAPG hand)", iterations: 10, envs: 256 };
const startableTasks = () => [...trainableTasks(), MUJOCO];
const BC_CHECKPOINT = "model_bc.pt";
const ENV_CHOICES = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096];
const SVG_NS = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
}
function checkpointNumber(name: string): number | null {
    const match = /(\d+)\.(?:pt|pickle)$/.exec(name);
    return match ? Number(match[1]) : null;
}
function niceTicks(min: number, max: number, count = 5): number[] {
    if (max - min < 1e-9) return [min];
    const raw = (max - min) / count;
    const magnitude = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((factor) => factor * magnitude).find((candidate) => candidate >= raw) ?? raw;
    const ticks: number[] = [];
    for (let value = Math.ceil(min / step) * step; value <= max + step * 1e-6; value += step) ticks.push(Number(value.toFixed(6)));
    return ticks;
}
function formatValue(value: number): string {
    const magnitude = Math.abs(value);
    return magnitude >= 100 ? value.toFixed(0) : magnitude >= 10 ? value.toFixed(1) : magnitude >= 0.1 || !magnitude ? value.toFixed(2) : value.toFixed(4);
}

export function initTrainingProgress(deps: TrainingProgressDeps): { element: HTMLElement; setCloud(adapter: CloudAdapter): void; refresh(): void; setTask(engine: string, task: string): void; open(run: string): Promise<string>; openTree(run: string): void } {
    const root = el("section", "tp");
    root.setAttribute("aria-label", "Training progress");

    const head = el("div", "tp-head");
    const titleBox = el("div");
    titleBox.append(el("strong", "", "Training progress"),
        el("p", "tp-sub", "Reward per training iteration. Tick runs to compare them; the dots are saved checkpoints — click one to play it in the live simulation. Drag across the chart to zoom in."));
    const controls = el("div", "tp-controls");
    const taskFilter = el("select", "tp-select");
    taskFilter.setAttribute("aria-label", "Show runs of task");
    const metricSwitch = el("div", "tp-segment");
    metricSwitch.setAttribute("role", "group");
    metricSwitch.setAttribute("aria-label", "Metric");
    const rewardButton = el("button", "active", "Reward");
    const lossButton = el("button", "", "Value loss");
    const imitationButton = el("button", "", "Imitation loss");
    imitationButton.hidden = true;
    imitationButton.dataset.tip = "How well the policy copies the demonstrations before reinforcement learning starts, per epoch (logarithmic scale)";
    for (const button of [rewardButton, lossButton, imitationButton]) button.type = "button";
    metricSwitch.append(rewardButton, lossButton, imitationButton);
    controls.append(taskFilter, metricSwitch);
    head.append(titleBox, controls);

    // Start a run on the home GPU (the quick cart-pole learns in about a minute).
    const start = el("form", "tp-start");
    const startTask = el("select", "tp-select");
    startTask.setAttribute("aria-label", "Task to train");
    function fillTasks(): void {
        const keep = startTask.value;
        startTask.replaceChildren(...startableTasks().map((task) => new Option(task.name, task.id)));
        if (keep && startableTasks().some((task) => task.id === keep)) startTask.value = keep;
    }
    fillTasks();
    const startIterations = el("input", "tp-number");
    startIterations.type = "number";
    startIterations.min = "1";
    startIterations.setAttribute("aria-label", "Iterations");
    const startEnvs = el("select", "tp-select");
    startEnvs.setAttribute("aria-label", "Parallel environments");
    // "Where" is a custom menu, not a native <select>: an open native list
    // swallows page scrolling, and the RunPod part needs notes and a fold.
    const startTarget = el("div", "tp-picker");
    const targetButton = el("button", "tp-select tp-picker-button");
    targetButton.type = "button";
    targetButton.setAttribute("aria-haspopup", "listbox");
    targetButton.setAttribute("aria-expanded", "false");
    targetButton.setAttribute("aria-label", "Where to train");
    const targetList = el("div", "tp-picker-list");
    targetList.setAttribute("role", "listbox");
    targetList.hidden = true;
    startTarget.append(targetButton, targetList);
    let targetValue = "local";
    let showBusy = false;
    const startMinutes = el("input", "tp-number");
    startMinutes.type = "number";
    startMinutes.min = "3";
    startMinutes.value = "15";
    startMinutes.setAttribute("aria-label", "Time limit in minutes");
    const startButton = el("button", "apply-button", "Start training");
    startButton.type = "submit";
    const startHint = el("span", "tp-hint");
    const label = (text: string, input: HTMLElement) => { const wrapper = el("label", "", text); wrapper.append(input); return wrapper; };
    const minutesLabel = label("Time limit (min)", startMinutes);
    const whereBox = el("div", "tp-field");
    whereBox.append(el("span", "", "Where"), startTarget);
    const iterationsLabel = label("Iterations", startIterations);
    const envsLabel = label("Parallel envs", startEnvs);
    // Continue an earlier run: first the run, then one of its checkpoints.
    const resumeSelect = el("select", "tp-select tp-resume-run");
    resumeSelect.setAttribute("aria-label", "Start from an earlier run");
    const resumeCheckpoint = el("select", "tp-select");
    resumeCheckpoint.setAttribute("aria-label", "Checkpoint to continue");
    const resumeLabel = label("Start from", resumeSelect);
    const checkpointLabel = label("Checkpoint", resumeCheckpoint);
    checkpointLabel.hidden = true;
    const numberField = (value: string, min: number, name: string) => {
        const input = el("input", "tp-number");
        input.type = "number";
        input.min = String(min);
        input.step = "1";
        input.value = value;
        input.setAttribute("aria-label", name);
        return input;
    };
    const startTrajectories = numberField("3", 1, "Trajectories per iteration");
    const startHorizon = numberField("200", 20, "Steps per trajectory");
    const trajectoriesLabel = label("Trajectories", startTrajectories);
    const horizonLabel = label("Horizon", startHorizon);
    const more = el("details", "tp-more");
    more.append(el("summary", "", "More options: name, seed, demonstrations"));
    const startName = el("input", "tp-text");
    startName.type = "text";
    startName.maxLength = 48;
    startName.placeholder = "Automatic name";
    const startSeed = numberField("", 0, "Seed");
    startSeed.placeholder = "Random";
    startSeed.dataset.tip = "The same seed repeats the same random numbers, which makes runs comparable. Empty: a new one each time.";
    const startBcEpochs = numberField("200", 1, "Imitation epochs");
    startBcEpochs.max = "2000";
    const bcLabel = label("Imitation epochs", startBcEpochs);
    const demoBox = el("fieldset", "tp-demos");
    const moreRow = el("div", "tp-more-row");
    moreRow.append(label("Name", startName), label("Seed", startSeed), demoBox, bcLabel);
    more.append(moreRow);
    start.append(label("Task", startTask), resumeLabel, checkpointLabel, whereBox, iterationsLabel, envsLabel, trajectoriesLabel, horizonLabel, minutesLabel, startButton, startHint, more);

    const body = el("div", "tp-body");
    const runList = el("div", "tp-runs");
    runList.setAttribute("role", "group");
    runList.setAttribute("aria-label", "Training runs");
    // AI search: Claude picks the runs that fit a request in plain words.
    const searchForm = el("form", "tp-search");
    searchForm.setAttribute("role", "search");
    const searchButton = el("button", "tp-search-go");
    searchButton.type = "submit";
    searchButton.innerHTML = icon("search");
    searchButton.dataset.tip = "AI search: describe in your own words which runs you want to see, in any language. For example “only cart-pole runs from today and yesterday” or “the three best runs on RunPod”.";
    searchButton.setAttribute("aria-label", "Search runs with AI");
    const searchInput = el("input");
    searchInput.type = "text";
    searchInput.maxLength = 1000;
    searchInput.placeholder = "AI search …";
    searchInput.setAttribute("aria-label", "AI search: describe which runs to show");
    const searchClear = el("button", "tp-search-clear", "✕");
    searchClear.type = "button";
    searchClear.hidden = true;
    searchClear.dataset.tip = "Show all runs again";
    searchClear.setAttribute("aria-label", "Clear the search");
    const searchPin = el("button", "tp-search-pin");
    searchPin.type = "button";
    searchPin.innerHTML = icon("pin");
    searchForm.append(searchButton, searchInput, searchPin, searchClear);
    // Searches kept as buttons (in this browser), so they need not be typed again.
    const pinBar = el("div", "tp-pins");
    pinBar.setAttribute("role", "group");
    pinBar.setAttribute("aria-label", "Saved searches");
    const searchStatus = el("div", "tp-search-status");
    searchStatus.setAttribute("aria-live", "polite");
    const runColumn = el("div", "tp-side");
    runColumn.append(searchForm, searchStatus, runList);
    const chartWrap = el("div", "tp-chart");
    const chart = svg("svg", { viewBox: "0 0 760 292", role: "img" });
    let chartWidth = 760;
    new ResizeObserver(() => {
        const width = Math.max(420, Math.round(chartWrap.clientWidth));
        if (Math.abs(width - chartWidth) > 8) { chartWidth = width; renderChart(allSeries()); }
    }).observe(chartWrap);
    const tooltip = el("div", "tp-tooltip");
    tooltip.hidden = true;
    const legend = el("div", "tp-legend");
    const empty = el("p", "tp-empty");
    // Zoom: drag across the chart, or use these buttons. null = the whole run.
    let view: Range | null = null;
    let fullRange: Range = { from: 0, to: 2 };
    let dragging = false;
    let detailTimer: number | null = null;
    const zoomBar = el("div", "tp-zoom");
    const zoomText = el("span", "tp-zoom-range");
    const zoomButton = (text: string, name: string, action: () => void) => {
        const button = el("button", "", text);
        button.type = "button";
        button.dataset.tip = name;
        button.setAttribute("aria-label", name);
        button.addEventListener("click", action);
        return button;
    };
    const zoomBy = (factor: number, shift = 0) => {
        const now = view ?? fullRange;
        const size = now.to - now.from, middle = (now.from + now.to) / 2 + shift * size;
        setView({ from: middle - (size * factor) / 2, to: middle + (size * factor) / 2 });
    };
    const earlier = zoomButton("◀", "Earlier iterations", () => zoomBy(1, -0.5));
    const later = zoomButton("▶", "Later iterations", () => zoomBy(1, 0.5));
    const zoomOut = zoomButton("−", "Zoom out", () => zoomBy(2));
    const wholeRun = zoomButton("Whole run", "Show the whole run (or double-click the chart)", () => setView(null));
    zoomBar.append(zoomText, earlier, later, zoomOut, zoomButton("+", "Zoom in", () => zoomBy(0.5)), wholeRun);
    function setView(next: Range | null): void {
        if (next) {
            const size = Math.min(Math.max(4, next.to - next.from), fullRange.to - fullRange.from);
            const from = Math.round(Math.min(Math.max(fullRange.from, next.from), fullRange.to - size));
            next = size >= fullRange.to - fullRange.from ? null : { from, to: Math.round(from + size) };
        }
        view = next;
        renderChart(allSeries());
        if (detailTimer !== null) window.clearTimeout(detailTimer);
        if (view) detailTimer = window.setTimeout(() => void loadDetail(), 250);
    }
    const facts = el("div", "tp-facts");
    chartWrap.append(zoomBar, chart, tooltip, empty, legend, facts);
    body.append(runColumn, pinBar, chartWrap);

    const tableBox = el("details", "tp-table");
    tableBox.append(el("summary", "", "Checkpoints as a table"));
    const table = el("table");
    tableBox.append(table);
    const message = el("p", "tp-message");
    message.setAttribute("aria-live", "polite");

    // Rented RunPod GPUs ("units"): how far each one is, what it does, what it costs, and a way to give it back.
    const units = el("div", "tp-units");
    units.setAttribute("aria-label", "Rented RunPod GPUs");
    units.hidden = true;
    // Everything that is being waited for right now, with reason, estimate and a running clock.
    const waits = el("div", "tp-waits");
    waits.hidden = true;
    root.append(head, start, units, waits, message, body, tableBox);

    const taskName = (task: string) => (task === MUJOCO.id ? MUJOCO.name : deps.taskName(task));
    let local: Series[] = [];
    let cloudJobs: CloudJob[] = [];
    let cloud: CloudAdapter | null = null;
    const cloudDetails = new Map<string, { series: Series; fetchedAt: number; live?: CloudLive | null; ahead?: Ahead | null; imitation?: Imitation | null }>();
    // Long runs arrive thinned out; what was loaded for a zoomed part is kept here and merged in.
    const extraPoints = new Map<string, Point[]>();
    const toPoints = (metrics: Metric[]): Point[] => metrics.map((item) => ({ x: item.iteration, reward: item.reward_mean, loss: item.vf_error_after ?? null }));
    function merge(...lists: Point[][]): Point[] {
        const all = new Map<number, Point>();
        for (const list of lists) for (const point of list) all.set(point.x, point);
        return [...all.values()].sort((a, b) => a.x - b.x);
    }
    /** Every iteration of the zoomed part, where the curve so far has gaps. */
    async function loadDetail(): Promise<void> {
        if (!view) return;
        const range = view;
        await Promise.all(allSeries().filter((item) => checked.has(item.key)).map(async (item) => {
            const last = Math.min(range.to, item.points.at(-1)?.x ?? 0), first = Math.max(range.from, 1);
            const have = item.points.filter((point) => point.x >= first && point.x <= last).length;
            if (last <= first || have >= Math.min(1000, last - first + 1)) return;
            try {
                const metrics = item.source === "local"
                    ? (await deps.request<{ metrics: Metric[] }>(`/runs/${encodeURIComponent(item.id)}/curve?from=${range.from}&to=${range.to}`)).metrics
                    : item.live ? (await deps.cloudJob(item.id, range)).live?.metrics ?? [] : [];
                extraPoints.set(item.key, merge(extraPoints.get(item.key) ?? [], toPoints(metrics)));
            } catch { /* the thinned curve stays */ }
        }));
        renderChart(allSeries());
    }
    const checked = new Map<string, number>(); // series key -> color slot (follows the run, never its rank)
    let metric: "reward" | "loss" | "imitation" = "reward";
    let filter = "";
    let hits: Set<string> | null = null; // result of the AI search; null = no search
    let searchRound = 0;
    let activeQuery = ""; // the search that is running or shown
    let pinned: string[] = [];
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(PINS_KEY) ?? "[]");
        if (Array.isArray(stored)) pinned = stored.filter((item): item is string => typeof item === "string");
    } catch { /* no saved searches */ }
    // The same search over unchanged runs is answered at once, so switching between buttons is free.
    const answers = new Map<string, { at: number; runs: string; matches: number[]; note?: string }>();
    const found = new Map<string, Series>(); // older local runs a search brought up
    let initialised = false;
    let lastActiveKey: string | null = null;
    let timer: number | null = null;
    let busyPlay = false;

    function allSeries(): Series[] {
        const remote = cloudJobs.map((job) => {
            const cached = cloudDetails.get(job.id)?.series;
            return cached ? { ...cloudStub(job), points: cached.points, checkpoints: cached.checkpoints } : cloudStub(job);
        });
        const listed = new Set(local.map((item) => item.key));
        return [...local, ...[...found.values()].filter((item) => !listed.has(item.key)), ...remote]
            .map((item) => (extraPoints.has(item.key) ? { ...item, points: merge(item.points, extraPoints.get(item.key)!) } : item))
            .sort((a, b) => b.createdAt - a.createdAt);
    }
    function imitatingOf(status?: { phase?: string; bc_epoch?: number; bc_epochs?: number }): Info["imitating"] {
        return status?.phase === "behavior_cloning" ? { epoch: status.bc_epoch ?? 0, epochs: status.bc_epochs ?? 0 } : null;
    }
    function cloudStub(job: CloudJob): Series {
        return { key: `cloud:${job.id}`, source: "cloud", id: job.id, name: job.name, task: job.task, status: job.phase === "queued" ? "waiting for the GPU" : job.phase,
            live: !job.endedAt, createdAt: job.createdAt, totalIterations: job.iterations, points: [], checkpoints: [],
            info: { envs: job.numEnvs, seed: job.seed, resume: job.resume, demos: job.demoIds?.length ?? 0, bcEpochs: job.bcEpochs ?? 0,
                error: job.note, imitation: cloudDetails.get(job.id)?.imitation, imitating: imitatingOf(cloudDetails.get(job.id)?.live?.status) },
            where: `RunPod · ${job.gpu} · ${job.cost < 0.01 ? "<0.01" : job.cost.toFixed(2)} $`, canStop: !job.endedAt };
    }
    function localSeries(run: LocalRun): Series {
        const numbers = run.checkpoints.map(checkpointNumber).filter((value): value is number => value !== null);
        // A continued run counts its checkpoints on from the one it started with.
        const offset = (run.config.resume_checkpoint && checkpointNumber(run.config.resume_checkpoint)) || (numbers.length ? Math.min(...numbers) : 0);
        const points = toPoints(run.metrics);
        const maxX = points.at(-1)?.x ?? 0;
        const checkpoints = run.checkpoints
            .map((name) => ({ name, n: checkpointNumber(name) }))
            .filter((item): item is { name: string; n: number } => item.n !== null)
            .map((item) => ({ x: Math.min(Math.max(1, item.n - offset + 1), Math.max(1, maxX)), name: item.name, id: `${run.id}/${item.name}`, manual: run.manual_checkpoints?.includes(item.name) ?? false }))
            .sort((a, b) => a.x - b.x);
        // The policy right after imitating the demonstrations, before the first iteration.
        if (run.checkpoints.includes(BC_CHECKPOINT)) checkpoints.unshift({ x: 0, name: BC_CHECKPOINT, id: `${run.id}/${BC_CHECKPOINT}`, manual: false });
        const stamp = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(run.id);
        const createdAt = run.status.started_at ? run.status.started_at * 1000
            : stamp ? new Date(+stamp[1], +stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5], +stamp[6]).getTime() : 0;
        const status = run.status.status ?? "unknown";
        return { key: `local:${run.id}`, source: "local", id: run.id, name: run.config.name || run.id, task: (run.config.engine ?? "mujoco") === "mujoco" ? MUJOCO.id : run.config.isaac_task || "state",
            status, live: LIVE.has(status), createdAt, totalIterations: run.config.iterations ?? null, points, checkpoints,
            info: { envs: run.config.num_envs, seed: run.config.seed, trajectories: run.config.trajectories, horizon: run.config.horizon, resume: run.config.resume_checkpoint,
                demos: run.config.demo_ids?.length ?? 0, bcEpochs: run.config.bc_epochs ?? 0, error: run.status.error,
                imitating: imitatingOf(run.status), imitation: { bc_metrics: run.bc_metrics, bc_validation: run.bc_validation, demo_ppo: run.demo_ppo } },
            where: "This PC", canStop: LIVE.has(status) };
    }

    async function refreshLocal(): Promise<void> {
        try {
            const result = await deps.request<{ runs: LocalRun[] }>("/runs");
            local = result.runs.map(localSeries);
            const active = local.find((series) => series.live);
            if (active && active.key !== lastActiveKey) {
                // A new run started (here or elsewhere): show it and its task.
                lastActiveKey = active.key;
                showRun(active.key, active.task);
                check(active.key);
            }
            if (!initialised) {
                initialised = true;
                const current = deps.currentTask();
                const candidates = allSeries();
                if (!filter) filter = candidates.some((series) => series.task === current) ? current : "";
                const first = candidates.find((series) => !filter || series.task === filter);
                if (first && !checked.size) check(first.key);
            }
            render();
        } catch (error) {
            message.textContent = error instanceof Error ? `Local runs unavailable: ${error.message}` : "Local runs unavailable.";
        } finally {
            schedule();
        }
    }
    function schedule(): void {
        if (timer !== null) window.clearTimeout(timer);
        const live = allSeries().some((series) => series.live && checked.has(series.key));
        timer = window.setTimeout(() => {
            if (deps.isVisible() && document.visibilityState === "visible") void refreshLocal().then(refreshCloudChecked);
            else schedule();
        }, making.size ? 1000 : live ? 2500 : 15000);
    }
    async function refreshCloudChecked(): Promise<void> {
        const now = Date.now();
        for (const job of cloudJobs) {
            if (!checked.has(`cloud:${job.id}`)) continue;
            const cached = cloudDetails.get(job.id);
            if (cached && (cached.fetchedAt === Number.POSITIVE_INFINITY || now - cached.fetchedAt < (making.has(`cloud:${job.id}`) ? 900 : cached.series.points.length ? 9000 : 4000))) continue;
            try {
                const detail = await deps.cloudJob(job.id);
                // Merged with what is already there: GPUs rented before today only send the newest 300 iterations.
                const points = merge(cached?.series.points ?? [], toPoints(detail.metrics ?? detail.live?.metrics ?? []));
                const names = new Set([...(detail.live?.checkpoints ?? []), ...(detail.saved ?? []).map((item) => item.name)]);
                const maxX = points.at(-1)?.x ?? 1;
                // Requested ones count once they are stored on the website.
                const manual = new Set((detail.saved ?? []).filter((item) => item.kept).map((item) => item.name));
                // A continued run counts its checkpoints on from the one it started with.
                const begin = (job.resume && checkpointNumber(job.resume)) || 0;
                const checkpoints = [...names]
                    .map((name) => ({ name, n: checkpointNumber(name) }))
                    .filter((item): item is { name: string; n: number } => item.n !== null)
                    .map((item) => ({ x: Math.min(Math.max(1, item.n - begin + 1), maxX), name: item.name, id: `cloud-${job.id}/${item.name}`, manual: manual.has(item.name) }))
                    .sort((a, b) => a.x - b.x);
                if (names.has(BC_CHECKPOINT)) checkpoints.unshift({ x: 0, name: BC_CHECKPOINT, id: `cloud-${job.id}/${BC_CHECKPOINT}`, manual: false });
                cloudDetails.set(job.id, { fetchedAt: now, live: detail.live, ahead: detail.ahead, imitation: detail.imitation ?? cached?.imitation, series: { ...cloudStub(job), points, checkpoints } });
                if (job.endedAt) cloudDetails.get(job.id)!.fetchedAt = Number.POSITIVE_INFINITY;
            } catch { /* keep the stub; the cloud panel shows the error */ }
        }
        render();
    }

    const making = new Map<string, { since: number; before: Set<string> }>(); // runs asked for a checkpoint
    const stopping = new Map<string, number>(); // runs asked to stop, since when
    let playingWait: Wait | null = null;
    const imitationSeen = new Map<string, { at: number; first: number; passed: number; since: number }>();
    let preparingWait: Wait | null = null; // a checkpoint is being fetched to be trained further
    const watched = new Map<string, { wait: Wait; seen: number }>();
    /** A time of the server or the rented GPU on this browser's clock. */
    const onThisClock = (time: number, serverNow: number) => Date.now() - Math.max(0, serverNow - time);

    function setupWait(session: CloudSession): Wait | null {
        if (session.endedAt || session.readyAt || !["booting", "setup", "warming"].includes(session.phase)) return null;
        const times = cloud?.setupSeconds ?? {};
        return {
            title: `Preparing the rented ${session.gpu}`,
            reason: session.phase === "warming" ? "Last step: Isaac Sim starts for the first time on this machine and builds its caches."
                : session.container ? "The machine is on; it is loading the training code."
                : "RunPod is starting the machine and downloading Isaac Sim, which is the longest part.",
            since: session.createdAt + (clockSkew ?? 0),
            seconds: times[session.gpu] ?? times[""] ?? 270,
        };
    }
    function waitOf(item: Series): Wait | null {
        if (!item.live) return null;
        const since = stopping.get(item.key);
        if (since !== undefined) {
            return { title: `Stopping “${item.name}”`, reason: "Isaac Sim is shutting down; the checkpoints so far are kept.", since,
                seconds: expected(`stop:${item.source}`, item.source === "cloud" ? 35 : 8), learn: `stop:${item.source}` };
        }
        if (item.points.length || item.status === "paused") return null;
        const imitating = item.info.imitating;
        if (imitating?.epochs) {
            // The epochs take seconds; the time goes into six test runs in the simulation:
            // after each fifth of the epochs (four times) and two at the end.
            const { epoch, epochs } = imitating, fifth = Math.max(1, Math.floor(epochs / 5)), now = Date.now();
            const passed = Math.min(4, Math.max(0, Math.ceil(epoch / fifth) - 1)), testing = epoch % fifth === 0 || epoch === epochs;
            const seen = imitationSeen.get(item.key) ?? { at: now, first: passed, passed, since: now };
            const pace = `imitate:${item.source}:${item.task}`;
            if (passed > seen.passed) {
                Object.assign(seen, { passed, since: now });
                learnDuration(pace, (now - seen.at) / 1000 / (passed - seen.first));
            }
            imitationSeen.set(item.key, seen);
            return { title: `“${item.name}” is imitating the demonstrations`, since: seen.at,
                reason: `Epoch ${epoch} of ${epochs}${testing ? ", now testing in the simulation how well the policy repeats the movement" : ""}. Six such tests take most of the time (${passed} done); then reinforcement learning starts by itself.`,
                seconds: Math.max((now - seen.at) / 1000 + 2, (seen.since - seen.at) / 1000 + (6 - passed) * expected(pace, 35)) };
        }
        const learn = `start:${item.source}:${item.task}`;
        const startup = expected(learn, 30);
        const starting = (from: number): Wait => ({ title: `Starting “${item.name}”`,
            reason: item.task === MUJOCO.id ? "The trainer loads the reference policy and simulates the first trajectories; the curve begins with the first iteration."
                : "Isaac Sim is starting and building the scene; the curve begins with the first iteration.", since: from, seconds: startup, learn });
        if (item.source === "local") return starting(Math.min(Date.now(), item.createdAt));
        const job = cloudJobs.find((candidate) => candidate.id === item.id);
        const detail = cloudDetails.get(item.id);
        const session = cloud?.sessions.find((candidate) => candidate.id === job?.session);
        const setup = session && setupWait(session);
        if (setup) return { ...setup, title: `“${item.name}” waits for the rented ${session.gpu}` };
        const live = detail?.live, ahead = detail?.ahead;
        if (live?.phase === "training" && live.started_at && live.now) return starting(detail!.fetchedAt - Math.max(0, live.now - live.started_at) * 1000);
        const fetched = detail?.fetchedAt ?? Date.now();
        const queuedAt = live?.started_at && live.now ? fetched - Math.max(0, live.now - live.started_at) * 1000
            : onThisClock(item.createdAt, Date.now() - (clockSkew ?? 0));
        if (ahead) {
            const others = ahead.runsBetween ? ` ${ahead.runsBetween} more ${ahead.runsBetween === 1 ? "run is" : "runs are"} in between, which adds to this.` : "";
            if (ahead.finishedAt) {
                return { title: `“${item.name}” starts next`,
                    reason: `The GPU is still saving the checkpoints of “${ahead.name}” (${ahead.uploadsLeft} left).${others}`,
                    since: Math.max(queuedAt, fetched - (ahead.now - ahead.finishedAt) * 1000),
                    seconds: Math.max(1, (fetched - Math.max(queuedAt, fetched - (ahead.now - ahead.finishedAt) * 1000)) / 1000 + ahead.uploadsLeft * 0.7 + 2) };
            }
            const ran = ahead.now - ahead.startedAt;
            const byPace = ahead.iteration > 0 ? (ran / ahead.iteration) * (ahead.iterations - ahead.iteration) : Number.POSITIVE_INFINITY;
            const byLimit = ahead.deadline ? Math.max(0, ahead.deadline - ahead.now) : Number.POSITIVE_INFINITY;
            const left = Math.min(byPace, byLimit);
            if (Number.isFinite(left)) {
                return { title: `“${item.name}” waits in the queue`,
                    reason: `The GPU is still training “${ahead.name}” (iteration ${ahead.iteration} of ${ahead.iterations}${byLimit < byPace ? "; its time limit ends it first" : ""}).${others}`,
                    since: queuedAt, seconds: (fetched - queuedAt) / 1000 + left };
            }
        }
        return { title: `Handing “${item.name}” to the ${job?.gpu ?? "GPU"}`, reason: "The website is passing the training to the rented GPU.", since: queuedAt, seconds: 10 };
    }
    async function makeCheckpoint(item: Series): Promise<void> {
        if (making.has(item.key)) return;
        message.textContent = "";
        making.set(item.key, { since: Date.now(), before: new Set(item.checkpoints.filter((entry) => entry.manual).map((entry) => entry.name)) });
        check(item.key);
        render();
        try {
            if (item.source === "cloud") await cloud!.checkpoint(item.id);
            else await deps.request(`/runs/${encodeURIComponent(item.id)}/checkpoint`, { method: "POST" });
            schedule();
        } catch (error) {
            making.delete(item.key);
            message.textContent = error instanceof Error ? error.message : "Could not make a checkpoint.";
            render();
        }
    }
    /** Is the requested checkpoint there? Returns what to show while it is not. */
    function checkpointWait(item: Series): Wait | null {
        const request = making.get(item.key);
        if (!request) return null;
        const learn = `checkpoint:${item.source}:${item.task}`;
        const fresh = item.checkpoints.find((entry) => entry.manual && !request.before.has(entry.name));
        const seconds = (Date.now() - request.since) / 1000;
        // Some tasks need most of a minute for one iteration, so the pace so far sets the first estimate.
        const pace = Math.min(120, (request.since - item.createdAt) / 1000 / Math.max(1, item.points.at(-1)?.x ?? 1));
        const limit = Math.max(90, pace * 4);
        if (fresh || !item.live || seconds > limit) {
            making.delete(item.key);
            if (fresh) learnDuration(learn, seconds);
            message.textContent = fresh ? `Checkpoint ${fresh.name} of “${item.name}” is saved (iteration ${fresh.x}, the diamond on the curve).`
                : !item.live ? `“${item.name}” ended before the extra checkpoint; its last state is saved anyway.`
                : `No checkpoint has arrived from “${item.name}” after ${Math.round(limit)} s. Try again.`;
            return null;
        }
        return { title: `Making a checkpoint of “${item.name}”`,
            reason: item.source === "cloud" ? "Saved at the end of the current iteration, then copied from the GPU to the website." : "Saved at the end of the current iteration.",
            since: request.since, seconds: expected(learn, Math.max(item.source === "cloud" ? 8 : 4, pace)) };
    }
    function renderWaits(series: Series[]): void {
        const now = Date.now();
        const current: Wait[] = [playingWait, preparingWait].filter((wait): wait is Wait => wait !== null);
        for (const item of series) {
            const checkpoint = checkpointWait(item);
            if (checkpoint) current.push(checkpoint);
            if (!item.live) stopping.delete(item.key);
            const before = watched.get(item.key);
            const wait = checked.has(item.key) || stopping.has(item.key) ? waitOf(item) : null;
            // Over: remember how long it really took, unless nobody was looking or it never got there.
            const reached = before?.wait.learn?.startsWith("stop:") ? !item.live : item.points.length > 0;
            if (before?.wait.learn && before.wait.learn !== wait?.learn) {
                if (reached && now - before.seen < 20000) learnDuration(before.wait.learn, (now - before.wait.since) / 1000);
                watched.delete(item.key);
            }
            if (!wait) continue;
            if (wait.learn) watched.set(item.key, { wait, seen: now });
            current.push(wait);
        }
        waits.hidden = !current.length;
        waits.replaceChildren(...current.map(waitMeter));
    }

    function check(key: string): void {
        if (checked.has(key)) return;
        const used = new Set(checked.values());
        const slot = [0, 1, 2, 3].find((index) => !used.has(index));
        if (slot === undefined) {
            message.textContent = `At most ${MAX_COMPARE} runs can be compared at once — untick one first.`;
            return;
        }
        checked.set(key, slot);
        if (key.startsWith("cloud:")) void refreshCloudChecked();
    }

    function renderFilter(series: Series[]): void {
        // The chosen task is listed even without runs, so the menu always says what is shown.
        const tasks = [...new Set([...series.map((item) => item.task), ...(filter ? [filter] : [])])];
        taskFilter.replaceChildren(new Option("All tasks", ""), ...tasks.map((task) => new Option(taskName(task), task)));
        taskFilter.value = filter;
    }

    function renderRuns(series: Series[]): void {
        runList.replaceChildren();
        const inTask = series.filter((item) => !filter || item.task === filter);
        const visible = hits ? inTask.filter((item) => hits!.has(item.key)) : inTask.filter((item, index) => index < 30 || checked.has(item.key));
        if (!visible.length) runList.append(el("p", "tp-empty", hits ? "No run fits this search." : filter ? `No training runs of ${taskName(filter)} yet. Choose “All tasks” above to see the others.` : "No training runs yet."));
        // Runs from before the search stay in the chart, so they must stay untickable.
        const others = hits ? series.filter((item) => checked.has(item.key) && !visible.includes(item)) : [];
        for (const item of [...visible, ...others]) {
            if (item === others[0]) runList.append(el("p", "tp-runs-heading", "Also in the chart"));
            const row = el("label", "tp-run");
            const box = el("input");
            box.type = "checkbox";
            box.checked = checked.has(item.key);
            box.addEventListener("change", () => {
                if (box.checked) check(item.key); else checked.delete(item.key);
                message.textContent = "";
                render();
            });
            const key = el("span", "tp-key");
            const slot = checked.get(item.key);
            if (slot !== undefined) key.style.background = COLORS[slot];
            const text = el("span", "tp-run-text");
            const name = el("span", "tp-run-name", item.name);
            const last = item.points.at(-1);
            const where = item.where;
            const progress = item.live
                ? `● ${item.status} · it ${last?.x ?? 0}${item.totalIterations ? `/${item.totalIterations}` : ""}`
                : `${item.status}${last ? ` · ${last.x} it · reward ${formatValue(last.reward)}` : ""}`;
            text.append(name, el("span", `tp-run-meta${item.live ? " live" : ""}`, `${where} · ${filter ? "" : `${taskName(item.task)} · `}${progress}`));
            row.append(box, key, text);
            const actions = el("span", "tp-run-actions");
            if (item.canStop && !stopping.has(item.key) && item.points.length && item.status !== "paused" && item.task !== MUJOCO.id) {
                const save = el("button", "tp-make");
                save.type = "button";
                save.innerHTML = icon("checkpoint");
                save.append(el("span", "", "Make checkpoint"));
                save.disabled = making.has(item.key);
                save.dataset.tip = "Saves the policy as it is right now, without waiting for the next automatic checkpoint. Training simply continues. Checkpoints you make yourself are always kept and appear as a diamond on the curve.";
                save.addEventListener("click", (event) => { event.preventDefault(); void makeCheckpoint(item); });
                actions.append(save);
            }
            if (item.canStop && item.source === "local" && !stopping.has(item.key)) {
                const paused = item.status === "paused";
                const pause = el("button", "tp-make", paused ? "Continue" : "Pause");
                pause.type = "button";
                pause.disabled = switching.has(item.key);
                pause.dataset.tip = paused ? "Continue exactly where the training was paused" : "Freeze the training as it is; it keeps its GPU memory. Continue picks it up exactly there.";
                pause.addEventListener("click", (event) => { event.preventDefault(); void pauseOrContinue(item, paused); });
                actions.append(pause);
            }
            if (!item.live && item.task !== MUJOCO.id && trainableTasks().some((task) => task.id === item.task) && (item.source === "cloud" || item.checkpoints.length)) {
                const further = el("button", "tp-make", "Train further");
                further.type = "button";
                further.dataset.tip = "Fills in the form above so that a new run continues with this run's newest checkpoint";
                further.addEventListener("click", (event) => { event.preventDefault(); void trainFurther(item); });
                actions.append(further);
            }
            if (item.source === "cloud" ? item.points.length || item.info.resume || !item.live : item.checkpoints.length) actions.append(treeButton("tp-make tp-tree", item, item.checkpoints.at(-1)?.name));
            if (item.canStop && !stopping.has(item.key)) {
                const stop = el("button", "tp-stop", "Stop");
                stop.type = "button";
                stop.dataset.tip = "Cancel this training run (checkpoints so far are kept)";
                stop.addEventListener("click", (event) => {
                    event.preventDefault();
                    if (!confirm(`Stop training "${item.name}"? Checkpoints saved so far are kept${item.source === "cloud" ? "; the RunPod GPU is released afterwards" : ""}.`)) return;
                    stopping.set(item.key, Date.now());
                    render();
                    const request = item.source === "cloud"
                        ? cloud!.cancel(item.id)
                        : deps.request(`/runs/${encodeURIComponent(item.id)}/cancel`, { method: "POST" }).then(() => undefined);
                    void request
                        .then(() => refreshLocal())
                        .catch((error: unknown) => {
                            stopping.delete(item.key);
                            message.textContent = error instanceof Error ? error.message : "Could not cancel.";
                            render();
                        });
                });
                actions.append(stop);
            }
            if (actions.childElementCount) text.append(actions);
            runList.append(row);
        }
    }

    const switching = new Set<string>(); // runs being paused or continued
    async function pauseOrContinue(item: Series, paused: boolean): Promise<void> {
        switching.add(item.key);
        message.textContent = "";
        render();
        try {
            await deps.request(`/runs/${encodeURIComponent(item.id)}/${paused ? "continue" : "stop"}`, { method: "POST" });
            message.textContent = paused ? `“${item.name}” continues.` : `“${item.name}” is paused. Continue picks it up exactly there; Stop ends it and keeps its checkpoints.`;
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : `Could not ${paused ? "continue" : "pause"} the training.`;
        } finally {
            switching.delete(item.key);
            await refreshLocal();
        }
    }

    /** Make sure a run that just started is in the list, whatever is filtered. */
    function showRun(key: string, task: string): void {
        if (hits) { hits.add(key); if (filter && filter !== task) filter = ""; } else filter = task;
    }
    function setPinned(query: string, keep: boolean): void {
        pinned = keep ? [...pinned.filter((item) => item !== query), query] : pinned.filter((item) => item !== query);
        try { localStorage.setItem(PINS_KEY, JSON.stringify(pinned)); } catch { /* kept until the page is closed */ }
        renderPins();
    }
    function renderPins(): void {
        const typed = searchInput.value.trim();
        const isPinned = pinned.includes(typed);
        searchPin.hidden = !typed;
        searchPin.classList.toggle("active", isPinned);
        searchPin.setAttribute("aria-pressed", String(isPinned));
        searchPin.dataset.tip = isPinned ? "Remove the button for this search" : "Keep this search as a button";
        searchPin.setAttribute("aria-label", searchPin.dataset.tip);
        searchClear.hidden = !typed && !activeQuery;
        pinBar.hidden = !pinned.length;
        body.classList.toggle("with-pins", pinned.length > 0);
        pinBar.replaceChildren(el("div", "tp-pins-title", "Saved searches"), ...pinned.map((query) => {
            const chip = el("div", `tp-pin${query === activeQuery ? " active" : ""}`);
            const run = el("button", "tp-pin-run");
            run.type = "button";
            run.innerHTML = icon("pin");
            run.append(el("span", "", query));
            run.setAttribute("aria-pressed", String(query === activeQuery));
            // The tooltip would cover the next button, so it only appears when the text is cut off.
            const showCut = () => {
                const text = run.lastElementChild!;
                if (text.scrollHeight > text.clientHeight + 1) run.dataset.tip = query; else delete run.dataset.tip;
            };
            run.addEventListener("pointerover", showCut);
            run.addEventListener("focusin", showCut);
            run.addEventListener("click", () => {
                if (query === activeQuery) { clearSearch(); return; }
                searchInput.value = query;
                void searchRuns(query);
            });
            const remove = el("button", "tp-pin-remove", "✕");
            remove.type = "button";
            remove.dataset.tip = "Remove this button";
            remove.setAttribute("aria-label", `Remove the saved search “${query}”`);
            remove.addEventListener("click", () => setPinned(query, false));
            chip.append(run, remove);
            return chip;
        }));
    }
    function clearSearch(): void {
        searchRound += 1;
        activeQuery = "";
        hits = null;
        searchInput.value = "";
        searchStatus.replaceChildren();
        renderPins();
        for (const key of found.keys()) if (!checked.has(key)) found.delete(key);
        render();
    }
    async function searchRuns(query: string): Promise<void> {
        const round = ++searchRound;
        const since = Date.now();
        activeQuery = query;
        renderPins();
        const wait = (count: number | null) => searchStatus.replaceChildren(waitMeter({ title: "AI search",
            reason: count === null ? "Collecting all runs, including the older ones." : `Claude Opus is going through ${count} runs.`,
            since, seconds: expected("search:runs", 6) }));
        wait(null);
        try {
            let offline = false;
            const index = await deps.request<{ runs: IndexedRun[] }>("/runs/index").then((result) => result.runs, () => { offline = true; return null; });
            if (round !== searchRound) return;
            const time = (ms: number | null) => ms ? new Date(ms).toLocaleString("en-GB", { weekday: "short", year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : undefined;
            const minutes = (from: number | null, to: number | null) => from && to ? Math.round((to - from) / 6000) / 10 : undefined;
            const newestFirst = [
                ...(index ?? []).map((run) => {
                    const startedAt = run.started_at ? run.started_at * 1000 : null;
                    return { key: `local:${run.id}`, at: startedAt ?? 0, record: {
                        name: run.name, task: run.task, task_name: taskName(run.task), where: "this PC", status: run.status, started: time(startedAt),
                        minutes: minutes(startedAt, run.finished_at ? run.finished_at * 1000 : null), iterations_done: run.iteration, iterations_planned: run.iterations ?? undefined,
                        parallel_envs: run.num_envs ?? undefined, last_reward: run.reward ?? undefined, best_reward: run.best_reward ?? undefined, value_loss: run.value_loss ?? undefined,
                        checkpoints: run.checkpoints, continued_from_checkpoint: run.resumed || undefined, demonstrations: run.demonstrations || undefined } };
                }),
                ...cloudJobs.map((job) => ({ key: `cloud:${job.id}`, at: job.createdAt, record: {
                    name: job.name, task: job.task, task_name: taskName(job.task), where: `RunPod ${job.gpu}`, status: job.phase, started: time(job.createdAt),
                    minutes: minutes(job.createdAt, job.endedAt), iterations_done: job.iteration, iterations_planned: job.iterations,
                    parallel_envs: job.numEnvs, last_reward: job.reward ?? undefined, cost_dollars: Math.round(job.cost * 1000) / 1000 } })),
            ].sort((a, b) => b.at - a.at);
            if (!newestFirst.length) throw new Error(offline ? "The home PC cannot be reached and there are no RunPod runs to search." : "There are no runs to search yet.");
            const records = newestFirst.map((item) => item.record), runs = JSON.stringify(records);
            let result = answers.get(query);
            const fresh = !result || result.runs !== runs || Date.now() - result.at > 10 * 60 * 1000 || new Date(result.at).getDate() !== new Date().getDate();
            if (!result || fresh) {
                wait(newestFirst.length);
                const response = await fetch("/api/assistant/chat", { method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ mode: "runs", query, now: time(Date.now()), runs: records }) });
                const answer = await response.json().catch(() => ({})) as { matches?: number[]; note?: string; detail?: string };
                if (!response.ok || !answer.matches) throw new Error(answer.detail ?? `The AI search failed (${response.status}).`);
                result = { at: Date.now(), runs, matches: answer.matches, note: answer.note };
                answers.set(query, result);
            }
            if (round !== searchRound) return;
            const keys = result.matches.map((n) => newestFirst[n].key);
            // Runs too old for the normal list are fetched with their curves.
            const have = new Set(allSeries().map((item) => item.key));
            await Promise.allSettled(keys.filter((key) => !have.has(key)).map(async (key) => {
                found.set(key, localSeries(await deps.request<LocalRun>(`/runs/${encodeURIComponent(key.slice("local:".length))}`)));
            }));
            if (round !== searchRound) return;
            if (fresh) learnDuration("search:runs", (Date.now() - since) / 1000);
            hits = new Set(keys);
            filter = "";
            searchStatus.replaceChildren(el("strong", "", `${keys.length} of ${newestFirst.length} runs`), el("span", "", result.note ?? ""));
            if (offline) searchStatus.append(el("span", "", "The home PC cannot be reached, so only RunPod runs were searched."));
            render();
        } catch (error) {
            if (round !== searchRound) return;
            // The list still shows what it showed before; the button can be clicked again.
            activeQuery = "";
            renderPins();
            searchStatus.replaceChildren(el("span", "tp-search-error", error instanceof Error ? error.message : "The AI search failed."));
        }
    }
    searchForm.addEventListener("submit", (event) => {
        event.preventDefault();
        const query = searchInput.value.trim();
        if (query) void searchRuns(query); else if (hits) clearSearch(); else searchInput.focus();
    });
    searchInput.addEventListener("input", renderPins);
    searchPin.addEventListener("click", () => {
        const query = searchInput.value.trim();
        if (query) setPinned(query, !pinned.includes(query));
    });
    renderPins();
    searchClear.addEventListener("click", () => { clearSearch(); searchInput.focus(); });
    searchInput.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); clearSearch(); } });

    function valueOf(point: Point): number | null {
        return metric === "loss" ? point.loss : point.reward;
    }
    /** Imitation loss falls over several powers of ten, so it is drawn (and passed around here) as its logarithm. */
    const show = (value: number) => (metric === "imitation" ? String(Number((10 ** value).toPrecision(2))) : formatValue(value));
    const METRIC_NAME = { reward: "Reward", loss: "Value loss", imitation: "Imitation loss" };
    function forMetric(item: Series): Series {
        if (metric !== "imitation") return item;
        return { ...item, checkpoints: [], totalIterations: item.info.bcEpochs || null, live: item.live && !!item.info.imitating,
            points: (item.info.imitation?.bc_metrics ?? []).map((entry) => ({ x: entry.epoch, reward: Math.log10(Math.max(entry.loss, 1e-12)), loss: null })) };
    }
    function valueAt(item: Series, x: number): number | null {
        let best: Point | null = null;
        for (const point of item.points) if (point.x <= x) best = point; else break;
        return best ? valueOf(best) : null;
    }

    function renderChart(series: Series[]): void {
        if (dragging) return; // never redraw under the pointer
        chart.replaceChildren();
        tooltip.hidden = true;
        const imitated = series.some((item) => checked.has(item.key) && item.info.imitation?.bc_metrics?.length);
        imitationButton.hidden = !imitated;
        if (metric === "imitation" && !imitated) setMetric("reward");
        const step = metric === "imitation" ? "epoch" : "iteration";
        const shown = series.filter((item) => checked.has(item.key)).map(forMetric);
        // A live curve gets a little room to grow instead of the whole planned length.
        const lastX = Math.max(2, ...shown.map((item) => item.points.at(-1)?.x ?? 1));
        const planned = Math.max(lastX, ...shown.map((item) => (item.live && item.totalIterations) || 0));
        fullRange = { from: 0, to: Math.min(planned, Math.max(10, Math.ceil(lastX * 1.1))) };
        if (view && view.from >= fullRange.to) view = null;
        const minX = view?.from ?? fullRange.from, maxX = view?.to ?? fullRange.to;
        const inView = (point: { x: number }) => point.x >= minX && point.x <= maxX;
        const values = shown.flatMap((item) => (item.points.some(inView) ? item.points.filter(inView) : item.points).map(valueOf).filter((value): value is number => value !== null && Number.isFinite(value)));
        chart.setAttribute("aria-label", `${METRIC_NAME[metric]} per ${step} for ${shown.map((item) => item.name).join(", ") || "no run"}`);
        if (!shown.length || !values.length) {
            empty.hidden = false;
            empty.textContent = !shown.length ? "Tick a run on the left to see its curve."
                : shown.some((item) => item.live) ? "The curve appears here with the first iteration; what it is waiting for is shown above."
                : "No iterations recorded.";
            zoomBar.hidden = true;
            legend.replaceChildren();
            return;
        }
        empty.hidden = true;
        // Real pixel width: text and marks keep their size on wide screens.
        const W = chartWidth, H = 292, left = 52, right = 18, top = 14, bottom = 44;
        chart.setAttribute("viewBox", `0 0 ${W} ${H}`);
        const width = W - left - right, height = H - top - bottom;
        zoomBar.hidden = false;
        zoomBar.classList.toggle("zoomed", view !== null);
        for (const button of [earlier, later, zoomOut, wholeRun]) button.disabled = view === null;
        earlier.disabled ||= minX <= fullRange.from;
        later.disabled ||= maxX >= fullRange.to;
        zoomText.textContent = view ? `${step === "epoch" ? "Epochs" : "Iterations"} ${minX}–${maxX}` : "Drag across the chart to zoom";
        let minY = Math.min(...values), maxY = Math.max(...values);
        const pad = (maxY - minY || Math.abs(maxY) || 1) * 0.08;
        minY -= pad; maxY += pad;
        const sx = (x: number) => left + ((x - minX) / (maxX - minX)) * width;
        const toX = (px: number) => minX + ((px - left) / width) * (maxX - minX);
        const sy = (y: number) => top + (1 - (y - minY) / (maxY - minY)) * height;

        const grid = svg("g", { class: "tp-grid" });
        for (const tick of niceTicks(minY, maxY)) {
            grid.append(svg("line", { x1: left, x2: left + width, y1: sy(tick), y2: sy(tick) }));
            const text = svg("text", { x: left - 8, y: sy(tick) + 4, "text-anchor": "end" });
            text.textContent = show(tick);
            grid.append(text);
        }
        for (const tick of niceTicks(minX, maxX, Math.min(10, Math.max(4, Math.round(width / 120)))).filter((value) => Number.isInteger(value))) {
            const text = svg("text", { x: sx(tick), y: top + height + 18, "text-anchor": "middle" });
            text.textContent = String(tick);
            grid.append(text);
        }
        const axisLabel = svg("text", { x: left + width / 2, y: H - 6, "text-anchor": "middle", class: "tp-axis-label" });
        axisLabel.textContent = metric === "imitation" ? "epoch · logarithmic scale" : "iteration";
        grid.append(axisLabel);
        if (minY < 0 && maxY > 0 && metric !== "imitation") grid.append(svg("line", { x1: left, x2: left + width, y1: sy(0), y2: sy(0), class: "tp-zero" }));
        chart.append(grid);

        // Crosshair layer below the marks, so checkpoint dots stay clickable.
        const hair = svg("line", { y1: top, y2: top + height, class: "tp-hair", visibility: "hidden" });
        const hit = svg("rect", { x: left, y: top, width, height, fill: "transparent", class: "tp-hit" });
        const selection = svg("rect", { y: top, height, class: "tp-selection", visibility: "hidden" });
        const clip = svg("clipPath", { id: "tp-clip" });
        clip.append(svg("rect", { x: left - 6, y: 0, width: width + 12, height: H }));
        chart.append(clip, hit, hair);

        for (const item of shown) {
            const color = COLORS[checked.get(item.key)!];
            const points = item.points.filter((point) => valueOf(point) !== null);
            if (points.length) {
                const path = points.map((point, index) => `${index ? "L" : "M"}${sx(point.x).toFixed(1)},${sy(valueOf(point)!).toFixed(1)}`).join("");
                chart.append(svg("path", { d: path, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round", "clip-path": "url(#tp-clip)" }));
                if (item.live && inView(points.at(-1)!)) {
                    const end = points.at(-1)!;
                    chart.append(svg("circle", { cx: sx(end.x), cy: sy(valueOf(end)!), r: 4, fill: color, class: "tp-pulse" }));
                }
            }
            // Dots that would overlap are left out; zooming in brings them back.
            const visible = item.checkpoints.filter(inView);
            let previousX = Number.NEGATIVE_INFINITY;
            for (const checkpoint of visible) {
                const value = valueAt(item, checkpoint.x);
                if (value === null) continue;
                const playing = deps.playingCheckpoint() === checkpoint.id;
                const newest = checkpoint === visible.at(-1);
                const room = sx(checkpoint.x) - previousX >= 14 && (newest || sx(visible.at(-1)!.x) - sx(checkpoint.x) >= 14);
                if (!room && !playing && !newest && !checkpoint.manual) continue;
                previousX = sx(checkpoint.x);
                const group = svg("g", { class: `tp-ckpt playable${playing ? " playing" : ""}` });
                const cx = sx(checkpoint.x), cy = sy(value);
                group.append(svg("circle", { cx, cy, r: 12, fill: "transparent" }));
                const mark = { fill: color, stroke: playing ? "#f4f4f5" : "#121216", "stroke-width": 2 };
                if (checkpoint.manual) {
                    const r = playing ? 9 : 7.5;
                    group.append(svg("path", { d: `M${cx} ${cy - r}L${cx + r} ${cy}L${cx} ${cy + r}L${cx - r} ${cy}Z`, ...mark, "stroke-linejoin": "round" }));
                } else group.append(svg("circle", { cx, cy, r: playing ? 6.5 : 4.5, ...mark }));
                if (playing) {
                    const tag = svg("text", { x: cx, y: cy - 12, "text-anchor": "middle", class: "tp-playing" });
                    tag.textContent = "▶ playing";
                    group.append(tag);
                }
                const describe = `${item.name} · ${ownName(checkpoint.id)}${checkpoint.name}${checkpoint.manual ? " (made by you)" : ""} · iteration ${checkpoint.x} · ${metric} ${formatValue(value)}`;
                const tipText = `${describe}\nClick to play it in the live simulation`;
                group.setAttribute("aria-label", tipText.replace("\n", " — "));
                group.addEventListener("pointerenter", () => showTip(cx, cy, [{ color, value, name: `${ownName(checkpoint.id)}${checkpoint.name} (iteration ${checkpoint.x}${checkpoint.manual ? ", made by you" : ""})` }], item.source === "cloud" ? "Click to fetch it from RunPod and play it in the simulation" : item.task === MUJOCO.id ? "Stored on the home PC" : "Click to play in the simulation"));
                group.addEventListener("pointerleave", () => { tooltip.hidden = true; });
                group.setAttribute("tabindex", "0");
                group.setAttribute("role", "button");
                group.addEventListener("click", () => void play(item, checkpoint));
                group.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void play(item, checkpoint); } });
                chart.append(group);
            }
        }

        chart.append(selection);
        const pointerPx = (event: PointerEvent) => {
            const box = chart.getBoundingClientRect();
            return Math.min(left + width, Math.max(left, ((event.clientX - box.left) / box.width) * W));
        };
        let dragFrom: number | null = null;
        hit.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            dragFrom = pointerPx(event);
            dragging = true;
            hit.setPointerCapture(event.pointerId);
        });
        const endDrag = (event: PointerEvent, apply: boolean) => {
            if (dragFrom === null) return;
            const [from, to] = [dragFrom, pointerPx(event)].sort((one, two) => one - two);
            dragFrom = null;
            dragging = false;
            selection.setAttribute("visibility", "hidden");
            if (apply && to - from > 8) setView({ from: toX(from), to: toX(to) });
        };
        hit.addEventListener("pointerup", (event) => endDrag(event, true));
        hit.addEventListener("pointercancel", (event) => endDrag(event, false));
        hit.addEventListener("dblclick", () => setView(null));
        hit.addEventListener("pointermove", (event) => {
            const px = pointerPx(event);
            const x = Math.max(1, Math.min(maxX, Math.round(toX(px))));
            hair.setAttribute("x1", String(sx(x)));
            hair.setAttribute("x2", String(sx(x)));
            hair.setAttribute("visibility", "visible");
            let caption = `${step} ${x}`;
            if (dragFrom !== null) {
                selection.setAttribute("x", String(Math.min(dragFrom, px)));
                selection.setAttribute("width", String(Math.abs(px - dragFrom)));
                selection.setAttribute("visibility", "visible");
                caption = `${step}s ${Math.round(toX(Math.min(dragFrom, px)))}–${Math.round(toX(Math.max(dragFrom, px)))}`;
            }
            showTip(sx(x), top + 8, shown.map((item) => ({ color: COLORS[checked.get(item.key)!], value: valueAt(item, x), name: item.name })), caption);
        });
        hit.addEventListener("pointerleave", () => { hair.setAttribute("visibility", "hidden"); tooltip.hidden = true; });

        legend.replaceChildren();
        if (shown.length >= 2) {
            for (const item of shown) {
                const entry = el("span", "tp-legend-item");
                const key = el("span", "tp-line-key");
                key.style.background = COLORS[checked.get(item.key)!];
                entry.append(key, document.createTextNode(item.name));
                legend.append(entry);
            }
        }

        function showTip(x: number, y: number, rows: { color: string; value: number | null; name: string }[], caption: string): void {
            tooltip.replaceChildren();
            for (const row of rows) {
                const line = el("div", "tp-tip-row");
                const key = el("span", "tp-line-key");
                key.style.background = row.color;
                line.append(key, el("strong", "", row.value === null ? "–" : show(row.value)), el("span", "", row.name));
                tooltip.append(line);
            }
            tooltip.append(el("div", "tp-tip-caption", caption));
            tooltip.hidden = false;
            const box = chart.getBoundingClientRect();
            const scale = box.width / W;
            const tipWidth = tooltip.offsetWidth;
            let leftPx = x * scale + 12;
            if (leftPx + tipWidth > box.width) leftPx = x * scale - tipWidth - 12;
            tooltip.style.left = `${Math.max(0, leftPx)}px`;
            tooltip.style.top = `${Math.max(0, y * scale - 6)}px`;
        }
    }

    function renderTable(series: Series[]): void {
        table.replaceChildren();
        const shown = series.filter((item) => checked.has(item.key) && item.checkpoints.length);
        const header = el("tr");
        for (const text of ["Run", "Checkpoint", "Iteration", metric === "loss" ? "Value loss" : "Reward", ""]) header.append(el("th", "", text));
        table.append(header);
        for (const item of shown) {
            for (const checkpoint of item.checkpoints) {
                const row = el("tr");
                const point = item.points.filter((entry) => entry.x <= checkpoint.x).at(-1);
                const value = point ? (metric === "loss" ? point.loss : point.reward) : null;
                row.append(el("td", "", item.name), el("td", "", `${checkpoint.manual ? "◆ " : ""}${ownName(checkpoint.id)}${checkpoint.name}${checkpoint.name === BC_CHECKPOINT ? " (imitation only)" : ""}`), el("td", "", String(checkpoint.x)), el("td", "", value === null ? "–" : formatValue(value)));
                const cell = el("td");
                const button = el("button", "secondary-button", deps.playingCheckpoint() === checkpoint.id ? "Playing" : "Play");
                button.type = "button";
                button.addEventListener("click", () => void play(item, checkpoint));
                if (item.task !== MUJOCO.id) cell.append(button);
                if (trainableTasks().some((task) => task.id === item.task)) {
                    const further = el("button", "secondary-button", "Train further");
                    further.type = "button";
                    further.addEventListener("click", () => void trainFurther(item, checkpoint.name));
                    cell.append(further);
                }
                cell.append(treeButton("secondary-button tp-tree", item, checkpoint.name));
                row.append(cell);
                row.dataset.checkpoint = checkpoint.id;
                if (checkpoint.id === foundCheckpoint) row.classList.add("tp-found");
                table.append(row);
            }
        }
    }

    function render(): void {
        const series = allSeries();
        renderFilter(series);
        renderWaits(series); // first: it notices runs that just ended
        renderRuns(series);
        renderChart(series);
        renderTable(series);
        renderFacts(series);
    }
    /** For every run in the chart: numbers, settings, what it began with, and what went wrong. */
    function renderFacts(series: Series[]): void {
        facts.replaceChildren(...series.filter((item) => checked.has(item.key)).map((item) => {
            const last = item.points.at(-1), info = item.info;
            const box = el("div", "tp-fact");
            const title = el("div", "tp-fact-title");
            const key = el("span", "tp-line-key");
            key.style.background = COLORS[checked.get(item.key)!];
            title.append(key, el("strong", "", item.name), el("span", "", info.imitating ? "imitating demonstrations" : item.status));
            const numbers = [`iteration ${last?.x ?? 0}${item.totalIterations ? ` of ${item.totalIterations}` : ""}`,
                last && `reward ${formatValue(last.reward)}`, last?.loss != null && `value loss ${formatValue(last.loss)}`,
                info.envs && `${info.envs} envs`, info.trajectories && `${info.trajectories} trajectories of ${info.horizon} steps`, info.seed != null && `seed ${info.seed}`];
            box.append(title, el("div", "", numbers.filter(Boolean).join(" · ")));
            if (info.resume) box.append(el("div", "", `Continues ${resumeText(info.resume, series)}. The policy keeps what it learned; the curve still starts low because only short episodes have finished at first.`));
            if (info.demos) box.append(el("div", "", `Began by imitating ${info.demos} demonstration${info.demos === 1 ? "" : "s"}${info.bcEpochs ? ` for ${info.bcEpochs} epochs` : ""}`));
            const test = info.imitation?.bc_validation, guided = info.imitation?.demo_ppo;
            if (test?.ee_rmse_m != null) box.append(el("div", "", `Imitation tested in the simulation: gripper ${(test.ee_rmse_m * 100).toFixed(2)} cm off the demonstration, lift ${test.lifted ? "successful" : "not yet successful"} (${test.steps} of ${test.demo_steps} steps)`));
            if (guided?.variation_cm != null) box.append(el("div", "", `Guided by the demonstrations during PPO: ${guided.critic_warmup ? "value function warms up, policy still fixed" : "imitation stays active"} · object start varies by ±${guided.variation_cm.toFixed(2)} cm${guided.bc_loss != null ? ` · imitation loss ${guided.bc_loss.toFixed(5)}` : ""}`));
            if (info.error) box.append(el("div", "tp-fact-error", info.error));
            return box;
        }));
    }
    function resumeText(id: string, series: Series[]): string {
        const [run, name] = id.split("/");
        const from = series.find((item) => item.id === run || `cloud-${item.id}` === run);
        return `${ownName(id)}${name ?? "a checkpoint"} of “${from?.name ?? run.replace(/^\d{8}-\d{6}-|-[0-9a-f]{6}$/g, "")}”`;
    }

    // Names people gave to checkpoints in the tree, shown wherever a checkpoint is listed.
    let ownNames: Record<string, string> = {};
    let foundCheckpoint = ""; // marked in the table after "Show in the list"
    function ownName(id: string): string {
        return ownNames[id] ? `${ownNames[id]} · ` : "";
    }
    function setOwnNames(names: Record<string, string>): void {
        if (JSON.stringify(names) === JSON.stringify(ownNames)) return;
        ownNames = names;
        render();
        if (resumeSelect.value) void loadResumeCheckpoints();
    }
    function treeButton(className: string, item: Series, name?: string): HTMLButtonElement {
        const open = el("button", className);
        open.type = "button";
        open.innerHTML = icon("tree");
        open.dataset.tip = "Checkpoint tree: where this checkpoint comes from and which runs continued it";
        open.setAttribute("aria-label", `Show the checkpoint tree of ${name ?? "the newest checkpoint"} of ${item.name}`);
        open.addEventListener("click", (event) => { event.preventDefault(); tree.open(`${item.source === "cloud" ? "cloud-" : ""}${item.id}/${name ?? ""}`); });
        return open;
    }
    type StoredRun = { id: string; name: string; task: string; status: string; started_at: number | null; resume: string | null; demonstrations: number; checkpoints: TreeCheckpoint[] };
    type Lineage = { runs: StoredRun[]; names: Record<string, string>; moved: Record<string, [number, number]> };
    /** A run of the tree as the run list knows it; older ones are fetched first. */
    async function seriesOf(run: TreeRun): Promise<Series> {
        const key = run.id.startsWith("cloud-") ? `cloud:${run.id.slice("cloud-".length)}` : `local:${run.id}`;
        if (key.startsWith("local:") && !allSeries().some((item) => item.key === key)) {
            found.set(key, localSeries(await deps.request<LocalRun>(`/runs/${encodeURIComponent(run.id)}`)));
        }
        const item = allSeries().find((series) => series.key === key);
        if (!item) throw new Error(`“${run.name}” is no longer in the run list.`);
        return item;
    }
    const fromTree = (action: (item: Series, name: string) => void | Promise<void>) => (run: TreeRun, name: string): void => {
        message.textContent = "";
        void seriesOf(run).then((item) => action(item, name)).catch((error: unknown) => {
            message.textContent = error instanceof Error ? error.message : "This run could not be opened.";
        });
    };
    const tree = initCheckpointTree({
        async load(id) {
            let offline = false;
            const stored = await deps.request<Lineage>("/lineage").catch((): Lineage => { offline = true; return { runs: [], names: ownNames, moved: {} }; });
            const trainable = new Set(trainableTasks().map((task) => task.id));
            const jobs = new Map(cloudJobs.map((job) => [`cloud-${job.id}`, job]));
            const runs = stored.runs.filter((run) => !jobs.has(run.id)).map((run): TreeRun => {
                const cloudCopy = run.id.startsWith("cloud-");
                return { id: run.id, name: run.name, task: run.task, where: cloudCopy ? "RunPod" : "This PC", status: run.status, live: LIVE.has(run.status), startedAt: (run.started_at ?? 0) * 1000,
                    parent: run.resume, demonstrations: run.demonstrations, checkpoints: run.checkpoints, listed: !cloudCopy, playable: run.task !== MUJOCO.id, trainable: trainable.has(run.task) };
            });
            for (const [key, job] of jobs) {
                const stub = cloudStub(job);
                runs.push({ id: key, name: job.name, task: job.task, where: stub.where, status: stub.status, live: stub.live, startedAt: job.createdAt, parent: job.resume ?? null,
                    demonstrations: stub.info.demos, checkpoints: [], listed: true, playable: true, trainable: trainable.has(job.task) });
            }
            const family = familyOf(runs, id);
            const byId = new Map(runs.map((run) => [run.id, run])), groups = new Map<string, TreeRun[]>();
            for (const run of runs) { const root = rootOf(byId, run.id); groups.set(root, [...(groups.get(root) ?? []), run]); }
            const shownRoot = rootOf(byId, id);
            const trees = [...groups].filter(([root, members]) => members.length > 1 || root === shownRoot)
                .map(([root, members]) => ({ root, newest: Math.max(...members.map((run) => run.startedAt)), first: byId.get(root) ?? members[0], count: members.length }))
                .sort((a, b) => b.newest - a.newest)
                .map(({ root, first, count }) => ({ root, label: `${first.name} · ${taskName(first.task)} · ${count} run${count === 1 ? "" : "s"}` }));
            // What a RunPod run has saved is only known to the website; ask for the runs in this tree.
            await Promise.all(family.filter((run) => jobs.has(run.id)).map(async (run) => {
                const job = jobs.get(run.id)!;
                const detail = await deps.cloudJob(job.id).catch(() => null);
                if (!detail) return;
                const points = toPoints(detail.metrics ?? detail.live?.metrics ?? []);
                const manual = new Set((detail.saved ?? []).filter((item) => item.kept).map((item) => item.name));
                const begin = (job.resume && checkpointNumber(job.resume)) || 0;
                run.checkpoints = [...new Set([...(detail.saved ?? []).map((item) => item.name), ...(detail.live?.checkpoints ?? [])])].map((name) => {
                    const number = checkpointNumber(name), x = number === null ? 0 : Math.min(Math.max(1, number - begin + 1), points.at(-1)?.x ?? 1);
                    return { name, x, reward: points.filter((point) => point.x <= x).at(-1)?.reward ?? null, manual: manual.has(name) };
                });
            }));
            setOwnNames(stored.names);
            return { trees, runs: family, names: { ...stored.names }, moved: stored.moved, note: offline ? "The home PC cannot be reached, so only RunPod runs are shown and changes cannot be saved." : undefined };
        },
        async save(change) {
            const saved = await deps.request<{ names: Record<string, string> }>("/checkpoint-notes", { method: "POST", body: JSON.stringify(change) });
            setOwnNames(saved.names);
        },
        play: fromTree((item, name) => {
            const checkpoint = item.checkpoints.find((entry) => entry.name === name) ?? { name, x: checkpointNumber(name) ?? 0, id: `${item.source === "cloud" ? "cloud-" : ""}${item.id}/${name}`, manual: false };
            return play(item, checkpoint);
        }),
        trainFurther: fromTree((item, name) => trainFurther(item, name)),
        showInList: fromTree(async (item, name) => {
            showRun(item.key, item.task);
            view = null;
            if (!checked.has(item.key) && checked.size >= MAX_COMPARE) checked.delete(checked.keys().next().value!);
            check(item.key);
            if (item.source === "cloud") await refreshCloudChecked();
            foundCheckpoint = `${item.source === "cloud" ? "cloud-" : ""}${item.id}/${name}`;
            render();
            tableBox.open = true;
            const row = table.querySelector<HTMLElement>(".tp-found");
            (row ?? body).scrollIntoView({ behavior: "smooth", block: "center" });
        }),
        format: formatValue,
    });
    void deps.request<{ names: Record<string, string> }>("/checkpoint-notes").then((notes) => setOwnNames(notes.names)).catch(() => { /* home PC off: file names are shown */ });

    async function play(item: Series, checkpoint: Checkpoint): Promise<void> {
        if (busyPlay) return;
        if (item.task === MUJOCO.id) { message.textContent = `${checkpoint.name} is stored on the home PC. The live simulation cannot play MuJoCo checkpoints; it shows the reference policy.`; return; }
        busyPlay = true;
        message.textContent = "";
        const learn = deps.currentTask() === item.task ? "play:same" : "play:switch";
        const loading = expected(learn, learn === "play:same" ? 8 : 25);
        const cloudRun = item.source === "cloud";
        const title = `Loading ${checkpoint.name} of “${item.name}”`;
        try {
            if (cloudRun) {
                const fetching = { since: Date.now(), learn: "play:fetch" };
                const seconds = expected(fetching.learn, 8);
                playingWait = { title, since: fetching.since, seconds: seconds + loading,
                    reason: "Step 1 of 2: the home PC is fetching the checkpoint from RunPod and checking that it contains only a policy." };
                render();
                try {
                    const result = await deps.request<{ fetched: boolean }>("/cloud-checkpoints", { method: "POST", body: JSON.stringify({ job: item.id, name: checkpoint.name }) });
                    if (result.fetched) learnDuration(fetching.learn, (Date.now() - fetching.since) / 1000);
                } catch (error) {
                    throw error instanceof TypeError ? new Error("The home PC, which runs the live simulation, cannot be reached right now.") : error;
                }
            }
            const started = Date.now();
            playingWait = { title, since: cloudRun ? playingWait!.since : started,
                seconds: loading + (cloudRun ? (started - playingWait!.since) / 1000 : 0),
                reason: (cloudRun ? "Step 2 of 2: " : "") + (learn === "play:same" ? "the live simulation is switching to this policy." : "the live simulation changes to this run's task first, then loads the policy.") };
            if (!cloudRun) playingWait.reason = playingWait.reason[0].toUpperCase() + playingWait.reason.slice(1);
            render();
            await deps.play(item.task, checkpoint.id);
            if (deps.playingCheckpoint() === checkpoint.id) learnDuration(learn, (Date.now() - started) / 1000);
            message.textContent = deps.playingCheckpoint() === checkpoint.id
                ? `Playing ${checkpoint.name} (iteration ${checkpoint.x}) of "${item.name}" in the live simulation.`
                : `Could not start ${checkpoint.name} — see the simulation status above.`;
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not play this checkpoint.";
        } finally {
            busyPlay = false;
            playingWait = null;
            render();
        }
    }

    let untrainable: string | null = null; // the selected task cannot be trained here (reason)
    function renderTargets(force = false): void {
        if (!force && targetList.contains(document.activeElement)) return; // never rebuild under the keyboard
        type Item = { value: string; text: string; free: boolean };
        const gpus: Item[] = [];
        for (const child of cloud?.gpuOptions() ?? []) {
            for (const option of child instanceof HTMLOptGroupElement ? [...child.querySelectorAll("option")] : [child as HTMLOptionElement]) {
                gpus.push({ value: `runpod:${option.value}`, text: option.textContent ?? option.value, free: !option.disabled });
            }
        }
        const mine = (cloud?.sessions ?? []).filter((item) => !item.endedAt);
        if (!targetValue.startsWith("session:") || !mine.some((item) => `session:${item.id}` === targetValue)) targetValue = "local";
        const items: HTMLElement[] = [];
        const heading = (text: string) => items.push(el("div", "tp-picker-heading", text));
        const note = (text: string) => items.push(el("div", "tp-picker-note", text));
        const option = (value: string, text: string, enabled: boolean, extra = "") => {
            const button = el("button", `tp-picker-option ${extra}`.trim(), text);
            button.type = "button";
            button.setAttribute("role", "option");
            button.setAttribute("aria-selected", String(value === targetValue));
            button.disabled = !enabled;
            button.addEventListener("click", () => {
                closeTargets(true);
                if (value.startsWith("runpod:")) { void rent(value.slice(7), button.textContent ?? ""); return; }
                targetValue = value;
                syncStartDefaults();
            });
            items.push(button);
        };
        heading("This PC");
        option("local", startTask.value === MUJOCO.id ? "Processor · free" : "RTX 3060 · free", true);
        heading("RunPod cloud GPU · rented per minute");
        if (!cloud) note("Loading the live GPU list…");
        else if (!cloud.configured) note("RunPod is not configured on this site.");
        else {
            for (const item of mine) option(`session:${item.id}`, `${item.gpu} · ${sessionState(item)} · ${item.costPerHr.toFixed(2)} $/h`, true, "rented");
            note(`${mine.length ? "Rent another one: " : ""}The first start takes about 5–10 min (renting and loading Isaac). Then the GPU stays on while you work and trainings start like on this PC. It turns itself off ${cloud.idleMinutes} min after you stop using the site.`);
            const free = gpus.filter((item) => item.free);
            const busy = gpus.filter((item) => !item.free && item.value !== "runpod:auto");
            for (const item of free) option(item.value, item.text, true);
            if (!free.length) note("RunPod has no suitable card free right now — stock changes by the minute.");
            if (busy.length) {
                const toggle = el("button", "tp-picker-more", showBusy ? `Hide ${busy.length} cards that are not available now` : `Show ${busy.length} cards that are not available now`);
                toggle.type = "button";
                toggle.addEventListener("click", () => {
                    showBusy = !showBusy;
                    renderTargets(true);
                    targetList.querySelector<HTMLButtonElement>(".tp-picker-more")?.focus();
                });
                items.push(toggle);
                if (showBusy) for (const item of busy) option(item.value, item.text, false);
            }
        }
        if (startTask.value === MUJOCO.id) {
            targetList.replaceChildren(...items.slice(0, 2), el("div", "tp-picker-note", "The MuJoCo training is part of the home PC's setup; the RunPod image contains Isaac Lab only."));
        } else targetList.replaceChildren(...items);
        const session = targetSession();
        targetButton.textContent = renting ? `Renting ${renting}…` : startTask.value === MUJOCO.id ? "This PC · processor" : session ? `RunPod · ${session.gpu} · ${sessionState(session)}` : "This PC · RTX 3060 (free)";
    }
    let renting: string | null = null;
    async function rent(gpu: string, label: string): Promise<void> {
        if (!cloud || renting) return;
        renting = label.split(" · ")[0];
        renderTargets(true);
        message.textContent = `Renting ${renting}…`;
        try {
            const session = await cloud.rent(gpu);
            targetValue = `session:${session.id}`;
            message.textContent = `Rented ${session.gpu} for ${session.costPerHr.toFixed(2)} $/h. It is starting now (about 5–10 min the first time) — press Start training whenever you like; the training waits for it.`;
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not rent this GPU.";
        } finally {
            renting = null;
            syncStartDefaults();
            renderUnits();
        }
    }
    function targetSession(): CloudSession | null {
        if (!targetValue.startsWith("session:") || startTask.value === MUJOCO.id) return null;
        return cloud?.sessions.find((item) => `session:${item.id}` === targetValue && !item.endedAt) ?? null;
    }
    function openTargets(): void {
        renderTargets();
        targetList.hidden = false;
        targetButton.setAttribute("aria-expanded", "true");
        (targetList.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? targetList.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus();
    }
    function closeTargets(focusButton = false): void {
        if (targetList.hidden) return;
        targetList.hidden = true;
        targetButton.setAttribute("aria-expanded", "false");
        if (focusButton) targetButton.focus();
    }
    targetButton.addEventListener("click", () => (targetList.hidden ? openTargets() : closeTargets()));
    document.addEventListener("pointerdown", (event) => { if (!startTarget.contains(event.target as Node)) closeTargets(); });
    startTarget.addEventListener("keydown", (event) => {
        if (event.key === "Escape") { closeTargets(true); return; }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        if (targetList.hidden) { openTargets(); return; }
        const buttons = [...targetList.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    });
    function syncStartDefaults(): void {
        renderTargets();
        const task = startableTasks().find((item) => item.id === startTask.value) ?? startableTasks()[0];
        const session = targetSession();
        const mujoco = task.id === MUJOCO.id;
        minutesLabel.hidden = session === null;
        envsLabel.hidden = resumeLabel.hidden = mujoco;
        trajectoriesLabel.hidden = horizonLabel.hidden = !mujoco;
        checkpointLabel.hidden = mujoco || !resumeSelect.value;
        iterationsLabel.firstChild!.textContent = resumeSelect.value && !mujoco ? "Additional iterations" : "Iterations";
        renderDemos();
        startButton.disabled = untrainable !== null;
        if (untrainable) {
            startHint.textContent = untrainable;
            return;
        }
        const keepEnvs = startEnvs.value;
        const choices = session !== null && cloud ? cloud.envs : ENV_CHOICES;
        startEnvs.replaceChildren(...choices.map((value) => new Option(String(value), String(value))));
        startEnvs.value = choices.includes(Number(keepEnvs)) ? keepEnvs : String(choices.includes(task.envs) ? task.envs : choices.at(-1));
        if (session !== null && cloud) {
            startIterations.max = String(cloud.maxIterations);
            startMinutes.max = String(cloud.maxMinutes);
            if (Number(startMinutes.value) > cloud.maxMinutes) startMinutes.value = String(cloud.maxMinutes);
            const ready = session.phase === "ready" || session.phase === "training";
            startHint.textContent = ready
                ? `Runs on the rented ${session.gpu} (${session.costPerHr.toFixed(2)} $/h while it is rented)${session.phase === "training" ? " after the training that is running there" : ""}; Isaac starts in well under a minute.`
                : `The rented ${session.gpu} is still starting (${sessionState(session)}). A training you start now waits and begins by itself.`;
        } else {
            startIterations.removeAttribute("max");
            startHint.textContent = mujoco ? "Fine-tunes a private copy of the reference hand policy with a few trajectories; the reference itself is never changed."
                : task.id === "cartpole"
                ? "Free on the home GPU. Learns to balance in about a minute, including ~25 s trainer start."
                : "Free on the home GPU. Robot tasks need much longer (tens of minutes to hours) for a clear result.";
        }
    }
    function setDefaultIterations(): void {
        const task = startableTasks().find((item) => item.id === startTask.value) ?? startableTasks()[0];
        startIterations.value = String(task.iterations);
    }
    startTask.addEventListener("change", () => { untrainable = null; setDefaultIterations(); void loadStartOptions(); syncStartDefaults(); });
    let resumeRuns: ResumeRun[] = [];
    let demos: DemoRecord[] = [];
    let optionsRound = 0;
    /** Earlier runs whose checkpoints fit the chosen task, and demonstrations recorded for it. */
    async function loadStartOptions(keep = ""): Promise<void> {
        const round = ++optionsRound, task = startTask.value;
        type Resumable = { runs: { id: string; name: string; checkpoints: string[]; demonstrations: number; started_at: number | null }[]; tasks: string[] };
        const [stored, recorded] = task === MUJOCO.id ? [null, []] : await Promise.all([
            deps.request<Resumable>(`/resumable?isaac_task=${encodeURIComponent(task)}`).catch(() => null),
            deps.demos().catch(() => [] as DemoRecord[]),
        ]);
        if (round !== optionsRound) return;
        demos = recorded.filter((demo) => demo.task === task);
        const fits = new Set(stored?.tasks ?? [task]);
        resumeRuns = [
            ...(stored?.runs ?? []).map((run) => ({ value: `local:${run.id}`, name: run.name, checkpoints: run.checkpoints, demonstrations: run.demonstrations, startedAt: (run.started_at ?? 0) * 1000 })),
            ...cloudJobs.filter((job) => fits.has(job.task) && job.iteration > 0).map((job) => ({ value: `cloud:${job.id}`, name: job.name, checkpoints: [], demonstrations: job.demoIds?.length ?? 0, startedAt: job.createdAt })),
        ].sort((a, b) => b.startedAt - a.startedAt);
        const wanted = keep || resumeSelect.value;
        const options = (source: string) => resumeRuns.filter((run) => run.value.startsWith(source)).map((run) =>
            new Option(`${run.name} · ${new Date(run.startedAt).toLocaleDateString([], { day: "2-digit", month: "short" })}${run.demonstrations ? " · with demonstrations" : ""}`, run.value));
        const groups = ([["This PC", "local:"], ["RunPod", "cloud:"]] as const).map(([name, source]) => {
            const group = el("optgroup");
            group.label = name;
            group.append(...options(source));
            return group;
        }).filter((group) => group.childElementCount);
        resumeSelect.replaceChildren(new Option("From scratch", ""), ...groups);
        resumeSelect.value = resumeRuns.some((run) => run.value === wanted) ? wanted : "";
        demoBox.replaceChildren(); // rebuilt for the new task
        await loadResumeCheckpoints();
    }
    async function loadResumeCheckpoints(keep = resumeCheckpoint.value): Promise<void> {
        const run = resumeRuns.find((item) => item.value === resumeSelect.value);
        syncStartDefaults();
        if (!run) { resumeCheckpoint.replaceChildren(); return; }
        if (!run.checkpoints.length) {
            resumeCheckpoint.replaceChildren(new Option("Loading…", ""));
            try {
                const detail = await deps.cloudJob(run.value.slice("cloud:".length));
                const names = new Set([...(detail.saved ?? []).map((item) => item.name), ...(detail.live?.checkpoints ?? [])]);
                run.checkpoints = [...names].sort((a, b) => (checkpointNumber(b) ?? -1) - (checkpointNumber(a) ?? -1));
            } catch { /* shown as none below */ }
            if (resumeSelect.value !== run.value) return;
        }
        resumeCheckpoint.replaceChildren(...(run.checkpoints.length
            ? run.checkpoints.map((name, index) => new Option(`${ownName(`${run.value.replace("local:", "").replace("cloud:", "cloud-")}/${name}`)}${name}${name === BC_CHECKPOINT ? " · imitation only" : index ? "" : " · newest"}`, name))
            : [new Option("No checkpoint saved", "")]));
        if (run.checkpoints.includes(keep)) resumeCheckpoint.value = keep;
    }
    resumeSelect.addEventListener("change", () => void loadResumeCheckpoints(""));
    async function trainFurther(item: Series, checkpoint = ""): Promise<void> {
        untrainable = null;
        startTask.value = item.task;
        setDefaultIterations();
        await loadStartOptions(item.key);
        if (resumeSelect.value !== item.key) { message.textContent = `“${item.name}” has no saved checkpoint to continue.`; return; }
        if (checkpoint) await loadResumeCheckpoints(checkpoint);
        message.textContent = `Ready to continue “${item.name}” from ${resumeCheckpoint.value}: choose where and how many additional iterations, then press Start training. It becomes a new run; the old one stays as it is.`;
        start.scrollIntoView({ behavior: "smooth", block: "nearest" });
        startIterations.focus({ preventScroll: true });
    }
    const chosenDemos = () => [...demoBox.querySelectorAll<HTMLInputElement>("input:checked")].map((box) => box.value);
    function renderDemos(): void {
        const mujoco = startTask.value === MUJOCO.id;
        const inherited = resumeRuns.find((run) => run.value === resumeSelect.value)?.demonstrations ?? 0;
        demoBox.hidden = mujoco;
        if (!demoBox.childElementCount) {
            demoBox.append(el("legend", "", "Imitate demonstrations first"));
            for (const demo of demos) {
                const line = el("label", "tp-demo");
                const box = el("input");
                box.type = "checkbox";
                box.value = demo.id;
                box.addEventListener("change", renderDemos);
                line.append(box, el("span", "", `${demo.name} · ${demo.steps} steps · ${demo.duration.toFixed(1)} s`));
                demoBox.append(line);
            }
            demoBox.append(el("small", ""));
        }
        for (const box of demoBox.querySelectorAll<HTMLInputElement>("input")) { box.disabled = inherited > 0; if (inherited) box.checked = false; }
        demoBox.lastElementChild!.textContent = inherited ? `This checkpoint brings its ${inherited} demonstration${inherited === 1 ? "" : "s"} along and does not repeat the imitation.`
            : demos.length ? "Optional. The policy copies them before reinforcement learning starts." : `${deps.user()} has no demonstrations for this task. The record button above the simulation makes some.`;
        bcLabel.hidden = mujoco || inherited > 0 || !chosenDemos().length;
    }
    startMinutes.addEventListener("input", syncStartDefaults);
    const currentTrainable = startableTasks().find((item) => item.id === deps.currentTask());
    startTask.value = currentTrainable?.id ?? "cartpole";
    setDefaultIterations();
    syncStartDefaults();
    void loadStartOptions();

    function minutesText(ms: number): string {
        const minutes = Math.max(0, Math.round(ms / 60000));
        return minutes < 1 ? "<1 min" : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    }
    /** Where a rented GPU is, from its own and RunPod's report; times are counted from the server's clock. */
    function sessionStep(item: CloudSession): number {
        if (item.endedAt || item.phase === "ended") return -1;
        if (item.phase === "warming") return 2;
        if (item.phase === "ready" || item.phase === "training") return 3;
        return 1;
    }
    function sessionState(item: CloudSession): string {
        if (item.endedAt || item.phase === "ended") return "ended";
        if (item.phase === "ending") return "ending";
        if (item.phase === "failed") return "failed";
        if (item.phase === "training") return cloudJobs.find((job) => job.id === item.current)?.endedAt ? "saving checkpoints" : "training";
        if (item.phase === "ready") return "ready";
        if (item.phase === "warming") return "warming up Isaac";
        return item.container ? "loading Isaac" : "renting · downloading Isaac";
    }
    let clockSkew: number | null = null;
    function renderUnits(): void {
        const list = cloud?.sessions ?? [];
        units.hidden = !list.length;
        if (!list.length) { units.replaceChildren(); return; }
        const first = list[0];
        if (clockSkew === null) clockSkew = Date.now() - first.now;
        const now = Date.now() - clockSkew;
        const title = el("div", "tp-units-title");
        title.append(el("strong", "", "RunPod GPUs"), el("span", "", "stay on while you work · turn themselves off when unused"));
        const cards = list.map((item) => {
            const step = sessionStep(item);
            const card = el("article", `tp-unit ${step < 0 ? "ended" : step < 3 ? "starting" : item.phase === "training" ? "busy" : "ready"}`);
            const chip = svg("svg", { viewBox: "0 0 32 32", class: "tp-unit-chip", "aria-hidden": "true" });
            chip.append(svg("rect", { x: 7, y: 7, width: 18, height: 18, rx: 3 }), svg("rect", { x: 12, y: 12, width: 8, height: 8, rx: 1.5, class: "core" }));
            for (const offset of [11, 16, 21]) {
                chip.append(svg("line", { x1: offset, y1: 2, x2: offset, y2: 7 }), svg("line", { x1: offset, y1: 25, x2: offset, y2: 30 }),
                    svg("line", { x1: 2, y1: offset, x2: 7, y2: offset }), svg("line", { x1: 25, y1: offset, x2: 30, y2: offset }));
            }
            const main = el("div", "tp-unit-main");
            const top = el("div", "tp-unit-top");
            top.append(el("strong", "", item.gpu), el("span", "tp-unit-state", sessionState(item)));
            main.append(top);
            if (step >= 0) {
                const steps = el("ol", "tp-unit-steps");
                ["Rented", "Loading Isaac", "Warm-up", "Ready"].forEach((label, index) => {
                    const li = el("li", index < step || step === 3 ? "done" : index === step ? "active" : "", label);
                    steps.append(li);
                });
                main.append(steps);
            }
            const facts: string[] = [];
            const running = cloudJobs.find((job) => job.id === item.current);
            if (running) facts.push(`${running.endedAt ? "saving checkpoints of" : "training"} “${running.name}”`);
            if (item.queued.length) facts.push(`${item.queued.length} waiting`);
            facts.push(`on for ${minutesText((item.endedAt ?? now) - item.createdAt)}`, `${item.cost < 0.01 ? "<0.01" : item.cost.toFixed(2)} $ so far`, `${item.costPerHr.toFixed(2)} $/h`);
            if (step >= 0 && item.idleEnds) facts.push(`turns off in ${minutesText(item.idleEnds - now)} if unused`);
            if (step >= 0) facts.push(`ends at ${new Date(item.until + (clockSkew ?? 0)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} at the latest`);
            if (item.note) facts.push(item.note);
            const setup = setupWait(item);
            if (setup) main.append(waitMeter(setup));
            main.append(el("small", "", facts.join(" · ")));
            card.append(chip, main);
            if (step >= 0) {
                const end = el("button", "secondary-button tp-unit-end", "Give back");
                end.type = "button";
                end.dataset.tip = "Stop paying for this GPU now; saved checkpoints stay";
                end.addEventListener("click", () => {
                    if (!window.confirm(`Give back the rented ${item.gpu}? A running training stops; its saved checkpoints stay.`)) return;
                    end.disabled = true;
                    void cloud?.endSession(item.id).catch((error: unknown) => {
                        message.textContent = error instanceof Error ? error.message : "Could not end the GPU.";
                    });
                });
                card.append(end);
            }
            return card;
        });
        units.replaceChildren(title, ...cards);
    }
    window.setInterval(() => {
        if (!units.hidden && deps.isVisible()) { renderUnits(); if (targetList.hidden) renderTargets(); }
    }, 5000);

    function follow(key: string, task: string): void {
        showRun(key, task);
        lastActiveKey = key;
        if (checked.size >= MAX_COMPARE) checked.delete(checked.keys().next().value!); // drop the oldest comparison
        check(key);
    }
    /** New or changed files of a task, so a rented GPU trains exactly what is on the home PC. */
    async function taskBundle(task: string, from: { resume_checkpoint: string | null; demo_ids: string[]; bc_epochs: number }): Promise<unknown> {
        if (from.resume_checkpoint || from.demo_ids.length) {
            try {
                return (await deps.request<{ bundle: unknown }>(`/tasks/${task}/bundle`, { method: "POST", body: JSON.stringify({ user: deps.user(), ...from }) })).bundle;
            } catch (error) {
                throw error instanceof TypeError ? new Error("The home PC, which holds the checkpoint and demonstrations, cannot be reached right now.") : error;
            }
        }
        try {
            return (await deps.request<{ bundle: unknown }>(`/tasks/${task}/bundle`)).bundle ?? undefined;
        } catch (error) {
            // Home PC off: the GPU uses the published version of the task.
            if (error instanceof TypeError || (error instanceof Error && /^Training request failed/.test(error.message))) return undefined;
            throw error;
        }
    }
    async function begin(): Promise<void> {
        const session = targetSession(), task = startTask.value, mujoco = task === MUJOCO.id;
        const name = startName.value.trim() || `${taskName(task).split(" · ")[0]} ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
        const seed = startSeed.value === "" ? Math.floor(Math.random() * 100000) : Number(startSeed.value);
        const from = { resume_checkpoint: null as string | null, demo_ids: mujoco ? [] : chosenDemos(), bc_epochs: Number(startBcEpochs.value) || 200 };
        const run = mujoco ? undefined : resumeRuns.find((item) => item.value === resumeSelect.value);
        if (run) {
            const checkpoint = resumeCheckpoint.value;
            if (!checkpoint) throw new Error(`“${run.name}” has no saved checkpoint to continue.`);
            if (run.value.startsWith("cloud:")) {
                const since = Date.now();
                preparingWait = { title: `Fetching ${checkpoint} of “${run.name}”`, reason: "The home PC gets it from RunPod's storage and checks that it contains only a policy; then the training starts.", since, seconds: expected("play:fetch", 8) };
                render();
                const result = await deps.request<{ id: string; fetched: boolean }>("/cloud-checkpoints", { method: "POST", body: JSON.stringify({ job: run.value.slice("cloud:".length), name: checkpoint }) });
                if (result.fetched) learnDuration("play:fetch", (Date.now() - since) / 1000);
                from.resume_checkpoint = result.id;
            } else from.resume_checkpoint = `${run.value.slice("local:".length)}/${checkpoint}`;
        }
        message.textContent = session === null ? "Starting the trainer on this PC…" : `Sending the training to the rented ${session.gpu}…`;
        if (session === null) {
            const started = await deps.request<{ id: string }>("/start", {
                method: "POST",
                body: JSON.stringify({ user: deps.user(), name, seed, iterations: Number(startIterations.value) || 60,
                    ...(mujoco ? { engine: "mujoco", trajectories: Number(startTrajectories.value) || 3, horizon: Number(startHorizon.value) || 200 }
                        : { engine: "isaaclab", isaac_task: task, num_envs: Number(startEnvs.value), ...from }) }),
            });
            follow(`local:${started.id}`, task);
            await refreshLocal();
        } else {
            const bundle = await taskBundle(task, from);
            const job = await cloud!.start({ task, session: session.id, iterations: Number(startIterations.value) || 50,
                numEnvs: Number(startEnvs.value), maxMinutes: Number(startMinutes.value) || 15, name, seed, bundle });
            follow(`cloud:${job.id}`, task);
        }
        captureEvent("training_started", { engine: mujoco ? "mujoco" : "isaaclab", target: session === null ? "local" : "runpod",
            iterations: Number(startIterations.value), resumed: Boolean(from.resume_checkpoint), demonstrations: from.demo_ids.length });
        message.textContent = "";
        startName.value = "";
    }
    start.addEventListener("submit", (event) => {
        event.preventDefault();
        if (startButton.disabled) return;
        startButton.disabled = true;
        void begin().catch((error: unknown) => {
            message.textContent = error instanceof Error ? error.message : "Could not start training.";
        }).finally(() => { preparingWait = null; startButton.disabled = untrainable !== null; render(); });
    });

    taskFilter.addEventListener("change", () => {
        filter = taskFilter.value;
        view = null;
        for (const item of allSeries()) if (filter && item.task !== filter) checked.delete(item.key);
        render();
    });
    const metricButtons = [[rewardButton, "reward"], [lossButton, "loss"], [imitationButton, "imitation"]] as const;
    function setMetric(next: typeof metric): void {
        if (next === "imitation" || metric === "imitation") view = null; // epochs and iterations are different axes
        metric = next;
        for (const [button, value] of metricButtons) {
            button.classList.toggle("active", value === next);
            button.setAttribute("aria-pressed", String(value === next));
        }
    }
    for (const [button, value] of metricButtons) button.addEventListener("click", () => { setMetric(value); render(); });

    onIsaacTasks(() => { fillTasks(); syncStartDefaults(); render(); });
    void refreshLocal();
    return {
        element: root,
        setCloud(adapter: CloudAdapter): void {
            cloud = adapter;
            const known = cloudJobs.filter((job) => job.iteration > 0).length;
            cloudJobs = adapter.jobs;
            if (cloudJobs.filter((job) => job.iteration > 0).length !== known) void loadStartOptions();
            clockSkew = adapter.sessions[0] ? Date.now() - adapter.sessions[0].now : clockSkew;
            syncStartDefaults();
            renderUnits();
            renderWaits(allSeries());
            void refreshCloudChecked();
        },
        /** Show one run in chart, list and checkpoint table; RunPod runs are named cloud-<job>. */
        async open(run: string): Promise<string> {
            const id = run.replace(/^cloud-/, "");
            const known = (): Series | undefined => allSeries().find((item) => item.id === id);
            if (!known()) await refreshLocal();
            const item = known();
            if (!item) throw new Error(`There is no run ${id} among the newest runs on the page.`);
            showRun(item.key, item.task);
            view = null;
            if (!checked.has(item.key) && checked.size >= MAX_COMPARE) checked.delete(checked.keys().next().value!);
            check(item.key);
            if (item.source === "cloud") await refreshCloudChecked();
            render();
            tableBox.open = true;
            return `“${item.name}” is shown in the training panel (${item.status}).`;
        },
        openTree(run: string): void { tree.open(run.includes("/") ? run : `${run}/`); },
        refresh(): void { void refreshLocal(); void loadStartOptions(resumeSelect.value); },
        setTask(engine: string, task: string): void {
            // Follows the task chosen in "Environments & tasks" / the simulation.
            if (engine === "mujoco") task = MUJOCO.id;
            const trainable = startableTasks().some((item) => item.id === task);
            untrainable = trainable ? null : `${taskName(task)} is controlled by a script, not by learning, so there is nothing to train.`;
            if (trainable && startTask.value !== task) {
                startTask.value = task;
                setDefaultIterations();
                void loadStartOptions();
            }
            syncStartDefaults();
            if (filter === task || hits) return; // a search result stays as it is
            filter = task;
            view = null;
            for (const item of allSeries()) if (item.task !== task) checked.delete(item.key);
            const newest = allSeries().find((item) => item.task === task);
            if (newest && !checked.size) check(newest.key);
            render();
        },
    };
}
