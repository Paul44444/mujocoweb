// Training progress: one chart for local runs (this PC) and RunPod cloud jobs.
// Reward (or value loss) per iteration, up to four runs overlaid for comparison,
// checkpoints drawn on the curve. A local checkpoint plays in the live simulation
// with one click.

import type { CloudAdapter, CloudJob, CloudSession } from "./cloud";

type CloudDetail = { live: { metrics: { iteration: number; reward_mean: number }[]; checkpoints: string[] } | null; saved?: { name: string }[] };

type LocalRun = {
    id: string;
    status: { status?: string; iteration?: number; started_at?: number; error?: string };
    config: { name?: string; engine?: string; isaac_task?: string; iterations?: number; num_envs?: number };
    metrics: { iteration: number; reward_mean: number; vf_error_after?: number }[];
    checkpoints: string[];
};

export type TrainingProgressDeps = {
    request<T>(path: string, init?: RequestInit): Promise<T>;
    cloudJob(id: string): Promise<CloudDetail>;
    currentTask(): string;
    taskName(task: string): string;
    playingCheckpoint(): string | null;
    play(task: string, checkpointId: string): Promise<void>;
    isVisible(): boolean;
};

type Point = { x: number; reward: number; loss: number | null };
type Checkpoint = { x: number; name: string; id: string; playable: boolean };
type Series = {
    key: string; source: "local" | "cloud"; id: string; name: string; task: string;
    status: string; live: boolean; createdAt: number; totalIterations: number | null;
    points: Point[]; checkpoints: Checkpoint[];
    where: string; canStop: boolean;
};

// Categorical slots 1–4, dark steps (validated on the panel surface #121216).
const COLORS = ["#338ced", "#e76624", "#00a888", "#d28e05"];
const MAX_COMPARE = COLORS.length;
const LIVE = new Set(["starting", "training", "paused", "booting", "isaac", "behavior_cloning"]);
const LOCAL_TASKS: { id: string; iterations: number; envs: number }[] = [
    { id: "cartpole", iterations: 60, envs: 2048 },
    { id: "state", iterations: 300, envs: 256 },
    { id: "vision", iterations: 300, envs: 128 },
    { id: "labware_lift", iterations: 300, envs: 256 },
    { id: "labware", iterations: 300, envs: 256 },
    { id: "rack_insert", iterations: 300, envs: 256 },
];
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
    return magnitude >= 100 ? value.toFixed(0) : magnitude >= 10 ? value.toFixed(1) : value.toFixed(2);
}

export function initTrainingProgress(deps: TrainingProgressDeps): { element: HTMLElement; setCloud(adapter: CloudAdapter): void; refresh(): void; setTask(engine: string, task: string): void } {
    const root = el("section", "tp");
    root.setAttribute("aria-label", "Training progress");

    const head = el("div", "tp-head");
    const titleBox = el("div");
    titleBox.append(el("strong", "", "Training progress"),
        el("p", "tp-sub", "Reward per training iteration. Tick runs to compare them; the dots are saved checkpoints — click one to play it in the live simulation."));
    const controls = el("div", "tp-controls");
    const taskFilter = el("select", "tp-select");
    taskFilter.setAttribute("aria-label", "Show runs of task");
    const metricSwitch = el("div", "tp-segment");
    metricSwitch.setAttribute("role", "group");
    metricSwitch.setAttribute("aria-label", "Metric");
    const rewardButton = el("button", "active", "Reward");
    const lossButton = el("button", "", "Value loss");
    for (const button of [rewardButton, lossButton]) button.type = "button";
    metricSwitch.append(rewardButton, lossButton);
    controls.append(taskFilter, metricSwitch);
    head.append(titleBox, controls);

    // Start a run on the home GPU (the quick cart-pole learns in about a minute).
    const start = el("form", "tp-start");
    const startTask = el("select", "tp-select");
    startTask.setAttribute("aria-label", "Task to train");
    for (const task of LOCAL_TASKS) startTask.append(new Option(deps.taskName(task.id), task.id));
    const startIterations = el("input", "tp-number");
    startIterations.type = "number";
    startIterations.min = "1";
    startIterations.max = "2000";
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
    start.append(label("Task", startTask), whereBox, label("Iterations", startIterations), label("Parallel envs", startEnvs), minutesLabel, startButton, startHint);

    const body = el("div", "tp-body");
    const runList = el("div", "tp-runs");
    runList.setAttribute("role", "group");
    runList.setAttribute("aria-label", "Training runs");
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
    chartWrap.append(chart, tooltip, empty, legend);
    body.append(runList, chartWrap);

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
    root.append(head, start, units, message, body, tableBox);

    let local: Series[] = [];
    let cloudJobs: CloudJob[] = [];
    let cloud: CloudAdapter | null = null;
    const cloudDetails = new Map<string, { series: Series; fetchedAt: number }>();
    const checked = new Map<string, number>(); // series key -> color slot (follows the run, never its rank)
    let metric: "reward" | "loss" = "reward";
    let filter = "";
    let initialised = false;
    let lastActiveKey: string | null = null;
    let timer: number | null = null;
    let busyPlay = false;

    function allSeries(): Series[] {
        const remote = cloudJobs.map((job) => {
            const cached = cloudDetails.get(job.id)?.series;
            return cached ? { ...cloudStub(job), points: cached.points, checkpoints: cached.checkpoints } : cloudStub(job);
        });
        return [...local, ...remote].sort((a, b) => b.createdAt - a.createdAt);
    }
    function cloudStub(job: CloudJob): Series {
        return { key: `cloud:${job.id}`, source: "cloud", id: job.id, name: job.name, task: job.task, status: job.phase === "queued" ? "waiting for the GPU" : job.phase,
            live: !job.endedAt, createdAt: job.createdAt, totalIterations: job.iterations, points: [], checkpoints: [],
            where: `RunPod · ${job.gpu} · ${job.cost < 0.01 ? "<0.01" : job.cost.toFixed(2)} $`, canStop: !job.endedAt && job.canControl };
    }
    function localSeries(run: LocalRun): Series {
        const numbers = run.checkpoints.map(checkpointNumber).filter((value): value is number => value !== null);
        const offset = numbers.length ? Math.min(...numbers) : 0;
        const points = run.metrics.map((item) => ({ x: item.iteration, reward: item.reward_mean, loss: item.vf_error_after ?? null }));
        const maxX = points.at(-1)?.x ?? 0;
        const checkpoints = run.checkpoints
            .map((name) => ({ name, n: checkpointNumber(name) }))
            .filter((item): item is { name: string; n: number } => item.n !== null && item.name.endsWith(".pt"))
            .map((item) => ({ x: Math.min(Math.max(1, item.n - offset + 1), Math.max(1, maxX)), name: item.name, id: `${run.id}/${item.name}`, playable: true }))
            .sort((a, b) => a.x - b.x);
        const stamp = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(run.id);
        const createdAt = run.status.started_at ? run.status.started_at * 1000
            : stamp ? new Date(+stamp[1], +stamp[2] - 1, +stamp[3], +stamp[4], +stamp[5], +stamp[6]).getTime() : 0;
        const status = run.status.status ?? "unknown";
        return { key: `local:${run.id}`, source: "local", id: run.id, name: run.config.name || run.id, task: run.config.isaac_task || "state",
            status, live: LIVE.has(status), createdAt, totalIterations: run.config.iterations ?? null, points, checkpoints,
            where: "This PC", canStop: LIVE.has(status) };
    }

    async function refreshLocal(): Promise<void> {
        try {
            const result = await deps.request<{ runs: LocalRun[] }>("/runs?engine=isaaclab");
            local = result.runs.filter((run) => run.config.engine === "isaaclab").map(localSeries);
            const active = local.find((series) => series.live);
            if (active && active.key !== lastActiveKey) {
                // A new run started (here or elsewhere): show it and its task.
                lastActiveKey = active.key;
                filter = active.task;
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
        }, live ? 2500 : 15000);
    }
    async function refreshCloudChecked(): Promise<void> {
        const now = Date.now();
        for (const job of cloudJobs) {
            if (!checked.has(`cloud:${job.id}`)) continue;
            const cached = cloudDetails.get(job.id);
            if (cached && (cached.fetchedAt === Number.POSITIVE_INFINITY || now - cached.fetchedAt < 9000)) continue;
            try {
                const detail = await deps.cloudJob(job.id);
                const points = (detail.live?.metrics ?? []).map((item) => ({ x: item.iteration, reward: item.reward_mean, loss: null }));
                const names = new Set([...(detail.live?.checkpoints ?? []), ...(detail.saved ?? []).map((item) => item.name)]);
                const maxX = points.at(-1)?.x ?? 1;
                const checkpoints = [...names]
                    .map((name) => ({ name, n: checkpointNumber(name) }))
                    .filter((item): item is { name: string; n: number } => item.n !== null)
                    .map((item) => ({ x: Math.min(Math.max(1, item.n + 1), maxX), name: item.name, id: `${job.id}/${item.name}`, playable: false }))
                    .sort((a, b) => a.x - b.x);
                cloudDetails.set(job.id, { fetchedAt: now, series: { ...cloudStub(job), points, checkpoints } });
                if (job.endedAt) cloudDetails.get(job.id)!.fetchedAt = Number.POSITIVE_INFINITY;
            } catch { /* keep the stub; the cloud panel shows the error */ }
        }
        render();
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
        const tasks = [...new Set(series.map((item) => item.task))];
        const value = filter;
        taskFilter.replaceChildren(new Option("All tasks", ""), ...tasks.map((task) => new Option(deps.taskName(task), task)));
        taskFilter.value = tasks.includes(value) ? value : "";
    }

    function renderRuns(series: Series[]): void {
        runList.replaceChildren();
        const visible = series.filter((item) => !filter || item.task === filter).slice(0, 30);
        if (!visible.length) runList.append(el("p", "tp-empty", "No training runs for this task yet."));
        for (const item of visible) {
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
            text.append(name, el("span", `tp-run-meta${item.live ? " live" : ""}`, `${where} · ${filter ? "" : `${deps.taskName(item.task)} · `}${progress}`));
            row.append(box, key, text);
            if (item.canStop) {
                const stop = el("button", "tp-stop", "Stop");
                stop.type = "button";
                stop.dataset.tip = "Cancel this training run (checkpoints so far are kept)";
                stop.addEventListener("click", (event) => {
                    event.preventDefault();
                    if (!confirm(`Stop training "${item.name}"? Checkpoints saved so far are kept${item.source === "cloud" ? "; the RunPod GPU is released afterwards" : ""}.`)) return;
                    const stopping = item.source === "cloud"
                        ? cloud!.cancel(item.id)
                        : deps.request(`/runs/${encodeURIComponent(item.id)}/cancel`, { method: "POST" }).then(() => undefined);
                    void stopping
                        .then(() => refreshLocal())
                        .catch((error: unknown) => { message.textContent = error instanceof Error ? error.message : "Could not cancel."; });
                });
                row.append(stop);
            }
            runList.append(row);
        }
    }

    function valueOf(point: Point): number | null {
        return metric === "reward" ? point.reward : point.loss;
    }
    function valueAt(item: Series, x: number): number | null {
        let best: Point | null = null;
        for (const point of item.points) if (point.x <= x) best = point; else break;
        return best ? valueOf(best) : null;
    }

    function renderChart(series: Series[]): void {
        chart.replaceChildren();
        tooltip.hidden = true;
        const shown = series.filter((item) => checked.has(item.key));
        const values = shown.flatMap((item) => item.points.map(valueOf).filter((value): value is number => value !== null && Number.isFinite(value)));
        chart.setAttribute("aria-label", `${metric === "reward" ? "Mean reward" : "Value loss"} per iteration for ${shown.map((item) => item.name).join(", ") || "no run"}`);
        if (!shown.length || !values.length) {
            empty.hidden = false;
            empty.textContent = !shown.length ? "Tick a run on the left to see its curve."
                : shown.some((item) => item.live) ? "Waiting for the first training iteration… (the trainer needs about 25 s to start)"
                : metric === "loss" && shown.every((item) => item.source === "cloud") ? "Cloud jobs report reward only." : "No iterations recorded.";
            legend.replaceChildren();
            return;
        }
        empty.hidden = true;
        // Real pixel width: text and marks keep their size on wide screens.
        const W = chartWidth, H = 292, left = 52, right = 18, top = 14, bottom = 44;
        chart.setAttribute("viewBox", `0 0 ${W} ${H}`);
        const width = W - left - right, height = H - top - bottom;
        const maxX = Math.max(2, ...shown.map((item) => Math.max(item.points.at(-1)?.x ?? 1, item.totalIterations && item.live ? item.totalIterations : 0)));
        let minY = Math.min(...values), maxY = Math.max(...values);
        const pad = (maxY - minY || Math.abs(maxY) || 1) * 0.08;
        minY -= pad; maxY += pad;
        const sx = (x: number) => left + (x / maxX) * width;
        const sy = (y: number) => top + (1 - (y - minY) / (maxY - minY)) * height;

        const grid = svg("g", { class: "tp-grid" });
        for (const tick of niceTicks(minY, maxY)) {
            grid.append(svg("line", { x1: left, x2: left + width, y1: sy(tick), y2: sy(tick) }));
            const text = svg("text", { x: left - 8, y: sy(tick) + 4, "text-anchor": "end" });
            text.textContent = formatValue(tick);
            grid.append(text);
        }
        for (const tick of niceTicks(0, maxX).filter((value) => Number.isInteger(value))) {
            const text = svg("text", { x: sx(tick), y: top + height + 18, "text-anchor": "middle" });
            text.textContent = String(tick);
            grid.append(text);
        }
        const axisLabel = svg("text", { x: left + width / 2, y: H - 6, "text-anchor": "middle", class: "tp-axis-label" });
        axisLabel.textContent = "iteration";
        grid.append(axisLabel);
        if (minY < 0 && maxY > 0) grid.append(svg("line", { x1: left, x2: left + width, y1: sy(0), y2: sy(0), class: "tp-zero" }));
        chart.append(grid);

        // Crosshair layer below the marks, so checkpoint dots stay clickable.
        const hair = svg("line", { y1: top, y2: top + height, class: "tp-hair", visibility: "hidden" });
        const hit = svg("rect", { x: left, y: top, width, height, fill: "transparent" });
        chart.append(hit, hair);

        for (const item of shown) {
            const color = COLORS[checked.get(item.key)!];
            const points = item.points.filter((point) => valueOf(point) !== null);
            if (points.length) {
                const path = points.map((point, index) => `${index ? "L" : "M"}${sx(point.x).toFixed(1)},${sy(valueOf(point)!).toFixed(1)}`).join("");
                chart.append(svg("path", { d: path, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
                if (item.live) {
                    const end = points.at(-1)!;
                    chart.append(svg("circle", { cx: sx(end.x), cy: sy(valueOf(end)!), r: 4, fill: color, class: "tp-pulse" }));
                }
            }
            for (const checkpoint of item.checkpoints) {
                const value = valueAt(item, checkpoint.x);
                if (value === null) continue;
                const playing = deps.playingCheckpoint() === checkpoint.id;
                const group = svg("g", { class: `tp-ckpt${checkpoint.playable ? " playable" : ""}${playing ? " playing" : ""}` });
                const cx = sx(checkpoint.x), cy = sy(value);
                group.append(svg("circle", { cx, cy, r: 12, fill: "transparent" }));
                group.append(svg("circle", { cx, cy, r: playing ? 6.5 : 4.5, fill: checkpoint.playable ? color : "#121216", stroke: playing ? "#f4f4f5" : checkpoint.playable ? "#121216" : color, "stroke-width": 2 }));
                if (playing) {
                    const tag = svg("text", { x: cx, y: cy - 12, "text-anchor": "middle", class: "tp-playing" });
                    tag.textContent = "▶ playing";
                    group.append(tag);
                }
                const describe = `${item.name} · ${checkpoint.name} · iteration ${checkpoint.x} · ${metric} ${formatValue(value)}`;
                const tipText = checkpoint.playable ? `${describe}\nClick to play it in the live simulation` : `${describe}\nSaved on RunPod — playing cloud checkpoints in the simulation comes next`;
                group.setAttribute("aria-label", tipText.replace("\n", " — "));
                group.addEventListener("pointerenter", () => showTip(cx, cy, [{ color, value, name: `${checkpoint.name} (iteration ${checkpoint.x})` }], checkpoint.playable ? "Click to play in the simulation" : "Cloud checkpoint · playback not available yet"));
                group.addEventListener("pointerleave", () => { tooltip.hidden = true; });
                if (checkpoint.playable) {
                    group.setAttribute("tabindex", "0");
                    group.setAttribute("role", "button");
                    group.addEventListener("click", () => void play(item, checkpoint));
                    group.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void play(item, checkpoint); } });
                }
                chart.append(group);
            }
        }

        const onMove = (event: PointerEvent) => {
            const box = chart.getBoundingClientRect();
            const px = ((event.clientX - box.left) / box.width) * W;
            if (px < left || px > left + width) { hair.setAttribute("visibility", "hidden"); tooltip.hidden = true; return; }
            const x = Math.max(1, Math.min(maxX, Math.round(((px - left) / width) * maxX)));
            hair.setAttribute("x1", String(sx(x)));
            hair.setAttribute("x2", String(sx(x)));
            hair.setAttribute("visibility", "visible");
            const rows = shown.map((item) => ({ color: COLORS[checked.get(item.key)!], value: valueAt(item, x), name: item.name }));
            showTip(sx(x), top + 8, rows, `iteration ${x}`);
        };
        hit.addEventListener("pointermove", onMove);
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
                line.append(key, el("strong", "", row.value === null ? "–" : formatValue(row.value)), el("span", "", row.name));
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
        for (const text of ["Run", "Checkpoint", "Iteration", metric === "reward" ? "Reward" : "Value loss", ""]) header.append(el("th", "", text));
        table.append(header);
        for (const item of shown) {
            for (const checkpoint of item.checkpoints) {
                const row = el("tr");
                const value = valueAt(item, checkpoint.x);
                row.append(el("td", "", item.name), el("td", "", checkpoint.name), el("td", "", String(checkpoint.x)), el("td", "", value === null ? "–" : formatValue(value)));
                const cell = el("td");
                if (checkpoint.playable) {
                    const button = el("button", "secondary-button", deps.playingCheckpoint() === checkpoint.id ? "Playing" : "Play");
                    button.type = "button";
                    button.addEventListener("click", () => void play(item, checkpoint));
                    cell.append(button);
                } else cell.textContent = "cloud";
                row.append(cell);
                table.append(row);
            }
        }
    }

    function render(): void {
        const series = allSeries();
        renderFilter(series);
        renderRuns(series);
        renderChart(series);
        renderTable(series);
    }

    async function play(item: Series, checkpoint: Checkpoint): Promise<void> {
        if (busyPlay) return;
        busyPlay = true;
        message.textContent = `Loading ${checkpoint.name} of "${item.name}" into the live simulation…`;
        try {
            await deps.play(item.task, checkpoint.id);
            message.textContent = deps.playingCheckpoint() === checkpoint.id
                ? `Playing ${checkpoint.name} (iteration ${checkpoint.x}) of "${item.name}" in the live simulation.`
                : `Could not start ${checkpoint.name} — see the simulation status above.`;
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not play this checkpoint.";
        } finally {
            busyPlay = false;
            render();
        }
    }

    let untrainable: string | null = null; // the selected task cannot be trained here (reason)
    function renderTargets(force = false): void {
        if (!force && targetList.contains(document.activeElement)) return; // never rebuild under the keyboard
        const cloudTask = cloud?.tasks.includes(startTask.value) ?? false;
        type Item = { value: string; text: string; state: string; price: number; count: number };
        const gpus: Item[] = [];
        for (const child of cloud?.gpuOptions() ?? []) {
            for (const option of child instanceof HTMLOptGroupElement ? [...child.querySelectorAll("option")] : [child as HTMLOptionElement]) {
                gpus.push({
                    value: `runpod:${option.value}`, text: option.textContent ?? option.value, state: option.dataset.state ?? "busy",
                    price: Number(option.dataset.price) || 0, count: Number(option.dataset.count) || 0,
                });
            }
        }
        const mine = (cloud?.sessions ?? []).filter((item) => !item.endedAt && item.canControl);
        if (!targetValue.startsWith("session:") || !mine.some((item) => `session:${item.id}` === targetValue) || !cloudTask) targetValue = "local";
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
        option("local", "RTX 3060 · free", true);
        heading("RunPod cloud GPU · rented per minute");
        if (!cloud) note("Loading the live GPU list…");
        else if (!cloud.configured) note("RunPod is not configured on this site.");
        else if (!cloudTask) {
            const names = cloud.tasks.map((id) => deps.taskName(id).split(" · ")[0]).join(", ");
            note(`"${deps.taskName(startTask.value).split(" · ")[0]}" cannot be trained on RunPod yet. In the cloud: ${names}.`);
        } else {
            for (const item of mine) option(`session:${item.id}`, `${item.gpu} · ${sessionState(item)} · ${item.costPerHr.toFixed(2)} $/h`, true, "rented");
            if (mine.length < cloud.maxSessions) {
                note(`${mine.length ? "Rent another one: " : ""}The first start takes about 5–10 min (renting and loading Isaac). Then the GPU stays on while you work and trainings start like on this PC. It turns itself off ${cloud.idleMinutes} min after you stop using the site.`);
                const owner = cloud.role === "owner";
                const auto = gpus.find((item) => item.value === "runpod:auto");
                const cards = gpus.filter((item) => item.value !== "runpod:auto");
                const free = cards.filter((item) => item.state === "free");
                const above = cards.filter((item) => item.state === "limit");
                const busy = cards.filter((item) => item.state === "busy");
                const money = (value: number) => `${value.toFixed(2)} $/h`;
                if (owner) {
                    for (const item of free) option(item.value, item.text, true);
                    if (!free.length) note(`None of the cards up to your limit of ${money(cloud.maxPrice)} is free right now — the cheap ones are popular and change by the minute.`);
                } else {
                    if (auto) option(auto.value, auto.count ? `Cheapest free card · ${auto.count} type${auto.count === 1 ? "" : "s"} free now` : "Cheapest free card · none free right now", auto.count > 0);
                    if (free.length) note(`Visitors get the cheapest of these automatically: ${free.map((item) => item.text.split(" · ")[0] + " " + money(item.price)).join(", ")}.`);
                    else note(`No card up to the visitor limit of ${money(cloud.autoMaxPrice)} is free right now — the cheap ones are popular and change by the minute.`);
                }
                if (above.length) {
                    heading(`Free now, above ${owner ? "your" : "the visitor"} limit of ${money(cloud.maxPrice)}`);
                    for (const item of above) option(item.value, item.text, false, "above");
                }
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
            } else {
                note(`At most ${cloud.maxSessions} rented GPU${cloud.maxSessions === 1 ? "" : "s"} at a time — end one below to rent another.`);
            }
        }
        targetList.replaceChildren(...items);
        const session = targetSession();
        targetButton.textContent = renting ? `Renting ${renting}…` : session ? `RunPod · ${session.gpu} · ${sessionState(session)}` : "This PC · RTX 3060 (free)";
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
        if (!targetValue.startsWith("session:")) return null;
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
        const task = LOCAL_TASKS.find((item) => item.id === startTask.value) ?? LOCAL_TASKS[0];
        const session = targetSession();
        minutesLabel.hidden = session === null;
        startButton.disabled = untrainable !== null;
        if (untrainable) {
            startHint.textContent = untrainable;
            return;
        }
        const keepEnvs = startEnvs.value;
        const choices = session !== null && cloud ? cloud.envs : task.id === "cartpole" ? ENV_CHOICES : ENV_CHOICES.filter((value) => value <= 512);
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
            startIterations.max = "2000";
            startHint.textContent = task.id === "cartpole"
                ? "Free on the home GPU. Learns to balance in about a minute, including ~25 s trainer start."
                : "Free on the home GPU. Robot tasks need much longer (tens of minutes to hours) for a clear result.";
        }
    }
    function setDefaultIterations(): void {
        const task = LOCAL_TASKS.find((item) => item.id === startTask.value) ?? LOCAL_TASKS[0];
        startIterations.value = String(task.iterations);
    }
    startTask.addEventListener("change", () => { untrainable = null; setDefaultIterations(); syncStartDefaults(); });
    startMinutes.addEventListener("input", syncStartDefaults);
    const currentTrainable = LOCAL_TASKS.find((item) => item.id === deps.currentTask());
    startTask.value = currentTrainable?.id ?? "cartpole";
    setDefaultIterations();
    syncStartDefaults();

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
        const now = Date.now() - (clockSkew ?? 0);
        if (item.endedAt || item.phase === "ended") return "ended";
        if (item.phase === "ending") return "ending";
        if (item.phase === "failed") return "failed";
        if (item.phase === "training") return "training";
        if (item.phase === "ready") return "ready";
        if (item.phase === "warming") return `warming up Isaac · ${minutesText(now - item.createdAt)}`;
        return `${item.container ? "loading Isaac" : "renting · downloading Isaac"} · ${minutesText(now - item.createdAt)}`;
    }
    let clockSkew: number | null = null;
    function renderUnits(): void {
        const list = (cloud?.sessions ?? []).filter((item) => item.canControl);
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
            if (running) facts.push(`training “${running.name}”`);
            if (item.queued.length) facts.push(`${item.queued.length} waiting`);
            facts.push(`on for ${minutesText((item.endedAt ?? now) - item.createdAt)}`, `${item.cost < 0.01 ? "<0.01" : item.cost.toFixed(2)} $ so far`, `${item.costPerHr.toFixed(2)} $/h`);
            if (step >= 0 && item.idleEnds) facts.push(`turns off in ${minutesText(item.idleEnds - now)} if unused`);
            if (step >= 0) facts.push(`ends at ${new Date(item.until + (clockSkew ?? 0)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} at the latest`);
            if (item.note) facts.push(item.note);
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
        filter = task;
        lastActiveKey = key;
        if (checked.size >= MAX_COMPARE) checked.delete(checked.keys().next().value!); // drop the oldest comparison
        check(key);
    }
    start.addEventListener("submit", (event) => {
        event.preventDefault();
        const session = targetSession();
        const task = startTask.value;
        const name = `${deps.taskName(task).split(" · ")[0]} ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
        startButton.disabled = true;
        message.textContent = session === null ? "Starting the trainer on this PC…" : `Sending the training to the rented ${session.gpu}…`;
        const started: Promise<void> = session === null
            ? deps.request<{ id: string }>("/start", {
                method: "POST",
                body: JSON.stringify({
                    engine: "isaaclab", isaac_task: task, iterations: Number(startIterations.value) || 60,
                    num_envs: Number(startEnvs.value), name, seed: Math.floor(Math.random() * 100000),
                }),
            }).then((run) => {
                message.textContent = "Training started on this PC — the curve appears after the first iteration.";
                follow(`local:${run.id}`, task);
                return refreshLocal();
            })
            : cloud!.start({ task, session: session.id, iterations: Number(startIterations.value) || 50, numEnvs: Number(startEnvs.value),
                maxMinutes: Number(startMinutes.value) || 15, name }).then((job) => {
                message.textContent = job.phase === "queued" && !(session.phase === "ready")
                    ? `Queued on ${job.gpu}: it starts by itself as soon as the GPU is ready.`
                    : `Training sent to ${job.gpu} — the curve appears after the first iterations.`;
                follow(`cloud:${job.id}`, task);
                render();
            });
        void started.catch((error: unknown) => {
            message.textContent = error instanceof Error ? error.message : "Could not start training.";
        }).finally(() => { startButton.disabled = untrainable !== null; });
    });

    taskFilter.addEventListener("change", () => {
        filter = taskFilter.value;
        for (const item of allSeries()) if (filter && item.task !== filter) checked.delete(item.key);
        render();
    });
    for (const [button, value] of [[rewardButton, "reward"], [lossButton, "loss"]] as const) {
        button.addEventListener("click", () => {
            metric = value;
            rewardButton.classList.toggle("active", value === "reward");
            lossButton.classList.toggle("active", value === "loss");
            rewardButton.setAttribute("aria-pressed", String(value === "reward"));
            lossButton.setAttribute("aria-pressed", String(value === "loss"));
            render();
        });
    }

    void refreshLocal();
    return {
        element: root,
        setCloud(adapter: CloudAdapter): void {
            cloud = adapter;
            cloudJobs = adapter.jobs;
            clockSkew = adapter.sessions[0] ? Date.now() - adapter.sessions[0].now : clockSkew;
            syncStartDefaults();
            renderUnits();
            void refreshCloudChecked();
        },
        refresh(): void { void refreshLocal(); },
        setTask(engine: string, task: string): void {
            // Follows the task chosen in "Environments & tasks" / the simulation.
            const trainable = engine === "isaaclab" && LOCAL_TASKS.some((item) => item.id === task);
            untrainable = engine !== "isaaclab"
                ? "MuJoCo tasks are trained in the Policy training panel (toolbar)."
                : trainable ? null : `${deps.taskName(task)} is playback-only (scripted or reference controller) — there is no training objective for it yet.`;
            if (trainable && startTask.value !== task) {
                startTask.value = task;
                setDefaultIterations();
            }
            syncStartDefaults();
            if (engine !== "isaaclab" || filter === task) return;
            filter = task;
            for (const item of allSeries()) if (item.task !== task) checked.delete(item.key);
            const newest = allSeries().find((item) => item.task === task);
            if (newest && !checked.size) check(newest.key);
            render();
        },
    };
}
