// Cloud GPU panel: submit Isaac Lab training jobs to rented RunPod GPUs, watch
// their progress, stop them and keep an eye on the spending. Everything talks
// to the Vercel functions under /api/gpu, so it works without the home PC.

type Gpu = { id: string; label: string; vram: number; price: number | null; stock: string | null; allowed: boolean; clouds: { cloud: string; price: number; stock: string }[] };
type Task = { id: string; label: string; detail: string };
type Job = {
    id: string; name: string; task: string; iterations: number; numEnvs: number; maxMinutes: number;
    gpu: string; costPerHr: number; role: "owner" | "visitor"; createdAt: number; endedAt: number | null;
    phase: string; iteration: number; reward: number | null; note: string | null; cost: number;
    hardDeadline: number; canControl: boolean; session: string | null;
};
/** A rented GPU that stays on for one training after another. */
type Session = {
    id: string; gpu: string; costPerHr: number; role: "owner" | "visitor"; createdAt: number; endedAt: number | null;
    until: number; idleSeconds: number; container: boolean; phase: string; readyAt: number | null; idleEnds: number | null;
    current: string | null; note: string | null; cost: number; now: number; queued: string[]; runs: number; canControl: boolean;
};
type Overview = {
    role: "owner" | "visitor";
    limits: { autoMaxPrice?: number; maxPrice?: number; maxMinutes: number; maxConcurrent: number; maxIterations: number; envs: number[]; monthlyBudget: number; visitorBudget: number; setupMinutes: number; perDay?: number };
    tasks: Task[]; gpus: Gpu[];
    budget: { spent: number; visitors: number; remaining: number };
    account: { balance?: number; spendPerHour: number };
    jobs: Job[]; sessions: Session[]; configured: boolean;
};
type Metric = { iteration: number; reward_mean: number; seconds: number; fps: number };
type Live = {
    phase: string; finished_at: number | null; reason: string | null; started_at: number; deadline: number; now: number;
    iterations: number; linger_seconds: number;
    status: { status?: string; iteration?: number; error?: string; phase?: string; bc_epoch?: number; bc_epochs?: number };
    metrics: Metric[]; checkpoints: string[];
    gpu: { name?: string; util?: number; memory_used_mb?: number; memory_total_mb?: number; temperature?: number };
    log_tail: string[];
};

const TOKEN_KEY = "mujocoweb-gpu-token";
const FINAL = new Set(["completed", "failed", "stopped", "cancelled", "time_limit", "terminated"]);
const PHASE_LABEL: Record<string, string> = {
    starting: "Starting", queued: "Waiting for the rented GPU", booting: "Downloading Isaac image (usually 3–5 min)", isaac: "Starting Isaac Sim (about 1 min)",
    training: "Training", completed: "Completed", failed: "Failed", stopped: "Stopped",
    cancelled: "Cancelled", time_limit: "Time limit reached", terminated: "Ended",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

const dollars = (value: number) => `${value < 0.1 ? value.toFixed(3) : value.toFixed(2)} $`;

function duration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function token(): string {
    return localStorage.getItem(TOKEN_KEY) ?? "";
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { ...(init.body ? { "Content-Type": "application/json" } : {}) };
    if (token()) headers.Authorization = `Bearer ${token()}`;
    const response = await fetch(`/api/gpu/${path}`, { ...init, headers });
    const body = await response.json().catch(() => ({})) as { detail?: string };
    if (!response.ok) throw new Error(body.detail ?? `Request failed (${response.status}).`);
    return body as T;
}

/** What the job is doing right now, in words, from the stored job and the agent's live report. */
function phaseOf(job: Job, live: Live | null): string {
    if (job.endedAt || FINAL.has(job.phase)) return job.phase;
    if (!live) return "booting";
    if (live.phase === "training" && !live.metrics.length && live.status.phase !== "behavior_cloning") return "isaac";
    return live.phase;
}

function estimate(job: Job, live: Live | null): string {
    if (job.endedAt) return "—";
    if (!live) return `setup ≤ ${duration(job.createdAt + 25 * 60000 - Date.now())}`;
    const recent = live.metrics.slice(-10).filter((metric) => metric.seconds > 0);
    if (FINAL.has(live.phase)) return "finishing";
    if (!recent.length) return "starting…";
    const perIteration = recent.reduce((sum, metric) => sum + metric.seconds, 0) / recent.length;
    const last = live.metrics.at(-1)?.iteration ?? 0;
    const remaining = Math.max(0, live.iterations - last) * perIteration * 1000;
    const untilLimit = (live.deadline - live.now) * 1000;
    return remaining > untilLimit ? `${duration(untilLimit)} (time limit)` : duration(remaining);
}

export async function cloudJobDetail(id: string): Promise<{ live: Live | null; saved?: { name: string; size: number }[] }> {
    return api(`job?id=${encodeURIComponent(id)}`);
}

/** What the unified training form needs from the RunPod side. */
export type CloudAdapter = {
    role: "owner" | "visitor"; configured: boolean; jobs: Job[];
    tasks: string[]; envs: number[]; maxIterations: number; maxMinutes: number; setupMinutes: number;
    sessions: Session[]; maxSessions: number; idleMinutes: number; maxPrice: number; autoMaxPrice: number;
    gpuOptions(): HTMLElement[];
    costHint(gpu: string, minutes: number): string;
    rent(gpu: string): Promise<Session>;
    endSession(id: string): Promise<void>;
    start(params: { task: string; session: string; iterations: number; numEnvs: number; maxMinutes: number; name: string }): Promise<Job>;
    cancel(id: string): Promise<void>;
    refresh(): Promise<void>;
};
export type { Job as CloudJob, Session as CloudSession };

export function initCloud(button: HTMLButtonElement, progress?: { element: HTMLElement; setCloud(adapter: CloudAdapter): void }): void {
    // The panel sits permanently below the live simulation; without that spot it floats.
    const dock = document.querySelector<HTMLElement>("#cloudDock");
    const panel = el(dock ? "section" : "aside", dock ? "cloud-panel docked" : "training-panel cloud-panel");
    panel.id = "cloudPanel";
    panel.hidden = !dock;
    panel.setAttribute("aria-label", "Training");
    (dock ?? document.body).append(panel);

    const header = el("div", "training-panel-header");
    const heading = el("div");
    const eyebrow = el("span", "panel-eyebrow", "This PC · RunPod cloud GPUs");
    heading.append(eyebrow, el("strong", "", "Training"));
    const headerActions = el("div", "cloud-header-actions");
    const roleBadge = el("span", "cloud-role");
    const signInButton = el("button", "secondary-button", "Owner sign-in");
    signInButton.type = "button";
    const closeButton = el("button", "secondary-button", "Close");
    closeButton.type = "button";
    headerActions.append(roleBadge, signInButton, closeButton);
    header.append(heading, headerActions);

    const signInForm = el("form", "cloud-signin");
    signInForm.hidden = true;
    const passwordInput = el("input");
    passwordInput.type = "password";
    passwordInput.placeholder = "Environment Builder password";
    passwordInput.autocomplete = "current-password";
    const signInSubmit = el("button", "apply-button", "Sign in");
    signInForm.append(passwordInput, signInSubmit);
    const signInStatus = el("p", "cloud-signin-status");
    signInStatus.hidden = true;
    function showSignIn(text: string, kind: "ok" | "error" | "busy"): void {
        signInStatus.textContent = text;
        signInStatus.className = `cloud-signin-status ${kind}`;
        signInStatus.hidden = false;
    }

    const budget = el("section", "cloud-budget");
    const intro = el("p", "training-safety",
        "Trains on a small rented NVIDIA RTX card instead of the home PC. Each job gets its own GPU, has a hard time limit and frees the card itself when it ends. Costs are charged from the moment the card is rented, including the few minutes needed to download Isaac Lab.");

    const form = el("form", "training-controls cloud-form");
    const field = (label: string, input: HTMLElement, hint = "") => {
        const wrapper = el("label", "", label);
        wrapper.append(input);
        if (hint) wrapper.append(el("small", "", hint));
        form.append(wrapper);
        return wrapper;
    };
    const taskSelect = el("select");
    const gpuSelect = el("select");
    const iterationsInput = el("input");
    iterationsInput.type = "number";
    iterationsInput.min = "1";
    iterationsInput.value = "50";
    const envSelect = el("select");
    const minutesInput = el("input");
    minutesInput.type = "number";
    minutesInput.min = "3";
    minutesInput.value = "10";
    const nameInput = el("input");
    nameInput.maxLength = 48;
    nameInput.placeholder = "Automatic name";
    const taskLabel = field("Task", taskSelect);
    taskLabel.classList.add("cloud-wide");
    const gpuLabel = field("GPU", gpuSelect);
    gpuLabel.classList.add("cloud-wide");
    field("Iterations", iterationsInput);
    field("Parallel environments", envSelect);
    field("Training time limit (min)", minutesInput);
    field("Name", nameInput);
    const formActions = el("div", "cloud-form-actions");
    const startButton = el("button", "apply-button", "Start cloud training");
    startButton.type = "submit";
    const costHint = el("span", "cloud-cost-hint");
    formActions.append(startButton, costHint);
    form.append(formActions);

    const message = el("p", "generator-message");
    message.setAttribute("aria-live", "polite");

    const jobsHeading = el("div", "cloud-section-title");
    jobsHeading.append(el("strong", "", "All jobs"));
    const jobsTable = el("div", "cloud-jobs");
    const detail = el("section", "cloud-detail");
    detail.hidden = true;

    if (progress) {
        // One training form (progress chart) for this PC and RunPod; the RunPod
        // specifics — budget, per-job logs, GPU load and costs — fold away below.
        const cloudDetails = el("details", "cloud-part");
        cloudDetails.append(el("summary", "", "RunPod details: budget, job logs, GPU load and costs"), budget, intro, message, jobsHeading, jobsTable, detail);
        form.hidden = true;
        panel.append(header, signInForm, signInStatus, progress.element, cloudDetails, form);
    } else {
        panel.append(header, signInForm, signInStatus, budget, intro, form, message, jobsHeading, jobsTable, detail);
    }

    let overview: Overview | null = null;
    let selected: string | null = null;
    let live: Live | null = null;
    let saved: { name: string; size: number }[] = [];
    let overviewTimer: number | null = null;
    let detailTimer: number | null = null;
    let busy = false;

    function selectedGpuPrice(gpuId = gpuSelect.value): number | null {
        if (!overview) return null;
        const allowed = overview.gpus.filter((gpu) => gpu.allowed);
        const autoMax = overview.limits.autoMaxPrice ?? 0.35;
        const chosen = gpuId === "auto"
            ? allowed.filter((gpu) => (gpu.price ?? 99) <= autoMax).sort((a, b) => (a.price ?? 99) - (b.price ?? 99))[0]
            : allowed.find((gpu) => gpu.id === gpuId);
        return chosen?.price ?? null;
    }

    function costText(gpuId: string, minutes: number): string {
        const price = selectedGpuPrice(gpuId);
        const setup = overview?.limits.setupMinutes ?? 25;
        return price === null
            ? (gpuId === "auto" ? "No small card is free right now — pick a free card from the list (owner) or try again soon." : "This card is not free right now.")
            : `≈ ${price.toFixed(2)} $/h · at most ≈ ${dollars(price * (minutes + setup + 3) / 60)} for this job (incl. up to ${setup} min setup)`;
    }
    function updateCostHint(): void {
        costHint.textContent = costText(gpuSelect.value, Number(minutesInput.value) || 0);
    }
    function publishAdapter(data: Overview): void {
        progress?.setCloud({
            role: data.role, configured: data.configured, jobs: data.jobs, sessions: data.sessions ?? [],
            maxSessions: data.limits.maxConcurrent, idleMinutes: (data.limits as { idleMinutes?: number }).idleMinutes ?? 20,
            maxPrice: data.limits.maxPrice ?? 0.35, autoMaxPrice: data.limits.autoMaxPrice ?? 0.35,
            tasks: data.tasks.map((task) => task.id), envs: data.limits.envs,
            maxIterations: data.limits.maxIterations, maxMinutes: data.limits.maxMinutes, setupMinutes: data.limits.setupMinutes,
            gpuOptions: () => [...gpuSelect.children].map((child) => child.cloneNode(true) as HTMLElement),
            costHint: costText,
            async rent(gpu) {
                const result = await api<{ session: Session }>("start", { method: "POST", body: JSON.stringify({ rent: true, gpu }) });
                await refreshOverview();
                return result.session;
            },
            async endSession(id) {
                await api("cancel", { method: "POST", body: JSON.stringify({ session: id }) });
                await refreshOverview();
            },
            async start(params) {
                const result = await api<{ job: Job }>("start", { method: "POST", body: JSON.stringify(params) });
                await refreshOverview();
                select(result.job.id);
                return result.job;
            },
            refresh: refreshOverview,
            async cancel(id) {
                await api("cancel", { method: "POST", body: JSON.stringify({ id, mode: "stop" }) });
                await refreshOverview();
            },
        });
    }

    function renderForm(data: Overview): void {
        const keepTask = taskSelect.value;
        taskSelect.replaceChildren(...data.tasks.map((task) => {
            const option = el("option", "", `${task.label} — ${task.detail}`);
            option.value = task.id;
            return option;
        }));
        if (keepTask) taskSelect.value = keepTask;
        const keepGpu = gpuSelect.value || "auto";
        const autoMax = data.limits.autoMaxPrice ?? 0.35;
        const freeSmall = data.gpus.filter((gpu) => gpu.allowed && (gpu.price ?? 99) <= autoMax).length;
        const options: HTMLElement[] = [];
        const auto = el("option", "", `Cheapest free small card (automatic · ${freeSmall} type${freeSmall === 1 ? "" : "s"} free now)`);
        auto.value = "auto";
        auto.dataset.state = freeSmall ? "free" : "busy";
        auto.dataset.count = String(freeSmall);
        options.push(auto);
        const stockWord: Record<string, string> = { LOW: "few free", MEDIUM: "free", HIGH: "many free" };
        const free = el("optgroup") as HTMLOptGroupElement;
        free.label = data.role === "owner" ? "Free now" : "Free now (sign in as owner to choose)";
        const busy = el("optgroup") as HTMLOptGroupElement;
        busy.label = "Not free right now";
        const expensive = el("optgroup") as HTMLOptGroupElement;
        expensive.label = "Free, but above your price limit";
        for (const gpu of data.gpus) {
            const cloudNote = gpu.clouds.length ? ` · ${gpu.clouds.map((c) => c.cloud === "SECURE" ? "data center" : "community").join(" + ")}` : "";
            const priceText = gpu.price === null ? "—" : `${gpu.price.toFixed(2)} $/h`;
            const option = el("option", "", `${gpu.label} · ${gpu.vram} GB · ${priceText}${gpu.price !== null ? ` · ${stockWord[gpu.stock ?? ""] ?? ""}${cloudNote}` : ""}`);
            option.value = gpu.id;
            option.disabled = !gpu.allowed || data.role !== "owner";
            option.dataset.state = gpu.allowed ? "free" : gpu.price === null ? "busy" : "limit";
            option.dataset.price = gpu.price === null ? "" : String(gpu.price);
            (gpu.allowed ? free : gpu.price === null ? busy : expensive).append(option);
        }
        for (const group of [free, expensive, busy]) if (group.children.length) options.push(group);
        gpuSelect.replaceChildren(...options);
        const selectable = [...gpuSelect.querySelectorAll("option")].some((option) => option.value === keepGpu && !option.disabled);
        gpuSelect.value = selectable ? keepGpu : "auto";
        const keepEnvs = envSelect.value || "16";
        envSelect.replaceChildren(...data.limits.envs.map((count) => {
            const option = el("option", "", String(count));
            option.value = String(count);
            return option;
        }));
        envSelect.value = data.limits.envs.includes(Number(keepEnvs)) ? keepEnvs : String(data.limits.envs[0]);
        iterationsInput.max = String(data.limits.maxIterations);
        minutesInput.max = String(data.limits.maxMinutes);
        if (Number(minutesInput.value) > data.limits.maxMinutes) minutesInput.value = String(data.limits.maxMinutes);
        if (Number(iterationsInput.value) > data.limits.maxIterations) iterationsInput.value = String(data.limits.maxIterations);
        gpuLabel.querySelector("small")?.remove();
        if (data.role !== "owner") gpuLabel.append(el("small", "", "Visitors always get the cheapest free card."));
        updateCostHint();
    }

    function renderBudget(data: Overview): void {
        budget.replaceChildren();
        const share = Math.min(1, data.budget.spent / data.limits.monthlyBudget);
        const bar = el("div", "cloud-budget-bar");
        const fill = el("span");
        fill.style.width = `${(share * 100).toFixed(1)}%`;
        if (share > 0.8) fill.classList.add("warn");
        bar.append(fill);
        const facts = el("div", "cloud-budget-facts");
        const fact = (label: string, value: string) => {
            const item = el("article");
            item.append(el("span", "", label), el("strong", "", value));
            facts.append(item);
        };
        fact("This month", `${dollars(data.budget.spent)} of ${data.limits.monthlyBudget} $`);
        fact("Visitors", `${dollars(data.budget.visitors)} of ${data.limits.visitorBudget} $`);
        fact("Spending now", `${data.account.spendPerHour.toFixed(2)} $/h`);
        if (data.account.balance !== undefined) fact("RunPod balance", dollars(data.account.balance));
        budget.append(facts, bar);
        roleBadge.textContent = data.role === "owner" ? "Owner" : "Visitor";
        roleBadge.className = `cloud-role ${data.role}`;
        signInButton.textContent = data.role === "owner" ? "Sign out" : "Owner sign-in";
    }

    function renderJobs(data: Overview): void {
        jobsTable.replaceChildren();
        if (!data.jobs.length) {
            jobsTable.append(el("p", "cloud-empty", "No cloud jobs yet."));
            return;
        }
        const head = el("div", "cloud-job cloud-job-head");
        for (const title of ["Job", "GPU", "Status", "Progress", "Runtime", "Cost", ""]) head.append(el("span", "", title));
        jobsTable.append(head);
        for (const job of data.jobs) {
            const row = el("div", `cloud-job${job.id === selected ? " selected" : ""}`);
            const name = el("button", "cloud-job-name", job.name);
            name.type = "button";
            name.title = `${job.task} · ${job.numEnvs} envs · ${job.role}`;
            name.addEventListener("click", () => select(job.id));
            const phase = job.id === selected ? phaseOf(job, live) : (job.endedAt ? job.phase : job.phase === "starting" ? "booting" : job.phase);
            const status = el("span", `cloud-phase ${phase}`, PHASE_LABEL[phase] ?? phase);
            const progress = el("div", "cloud-progress");
            const fill = el("span");
            fill.style.width = `${Math.min(100, (job.iteration / job.iterations) * 100)}%`;
            progress.append(fill, el("em", "", `${job.iteration}/${job.iterations}`));
            const runtime = el("span", "", duration((job.endedAt ?? Date.now()) - job.createdAt));
            const cost = el("span", "", dollars(job.cost));
            const actions = el("span", "cloud-job-actions");
            if (!job.endedAt && job.canControl) {
                const stop = el("button", "training-cancel-button", "Stop");
                stop.type = "button";
                stop.title = "Free the GPU now";
                stop.addEventListener("click", () => void cancel(job, "terminate"));
                actions.append(stop);
            }
            row.append(name, el("span", "", job.gpu), status, progress, runtime, cost, actions);
            jobsTable.append(row);
        }
    }

    function chart(metrics: Metric[]): SVGSVGElement {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 640 160");
        svg.classList.add("cloud-chart");
        if (metrics.length < 2) {
            const text = document.createElementNS(svg.namespaceURI, "text");
            text.setAttribute("x", "320");
            text.setAttribute("y", "84");
            text.setAttribute("text-anchor", "middle");
            text.textContent = "The reward curve appears after the first iterations.";
            svg.append(text);
            return svg;
        }
        const rewards = metrics.map((metric) => metric.reward_mean);
        const min = Math.min(...rewards);
        const max = Math.max(...rewards);
        const span = max - min || 1;
        const first = metrics[0].iteration;
        const last = metrics.at(-1)!.iteration;
        const points = metrics.map((metric) => {
            const x = 40 + ((metric.iteration - first) / Math.max(1, last - first)) * 580;
            const y = 140 - ((metric.reward_mean - min) / span) * 120;
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(" ");
        const line = document.createElementNS(svg.namespaceURI, "polyline");
        line.setAttribute("points", points);
        const label = (x: number, y: number, value: string, anchor = "start") => {
            const text = document.createElementNS(svg.namespaceURI, "text");
            text.setAttribute("x", String(x));
            text.setAttribute("y", String(y));
            text.setAttribute("text-anchor", anchor);
            text.textContent = value;
            svg.append(text);
        };
        svg.append(line);
        label(4, 24, max.toFixed(2));
        label(4, 142, min.toFixed(2));
        label(40, 156, `iteration ${first}`);
        label(620, 156, `${last}`, "end");
        label(620, 14, "mean reward", "end");
        return svg;
    }

    function renderDetail(): void {
        const job = overview?.jobs.find((candidate) => candidate.id === selected);
        if (!job) {
            detail.hidden = true;
            return;
        }
        detail.hidden = false;
        detail.replaceChildren();
        const phase = phaseOf(job, live);
        const title = el("div", "cloud-section-title");
        title.append(el("strong", "", job.name), el("span", `cloud-phase ${phase}`, PHASE_LABEL[phase] ?? phase));
        const steps = el("ol", "cloud-steps");
        const order = ["booting", "isaac", "training", "done"];
        const reached = FINAL.has(phase) ? 3 : Math.max(0, order.indexOf(phase));
        ["Rent GPU & download Isaac Lab (~3–5 min)", "Start Isaac Sim (~1 min)", "Train", "Free the GPU"].forEach((label, index) => {
            steps.append(el("li", index < reached ? "done" : index === reached ? "current" : "", label));
        });
        const facts = el("div", "training-metrics");
        const fact = (label: string, value: string) => {
            const item = el("article");
            item.append(el("span", "", label), el("strong", "", value));
            facts.append(item);
        };
        const lastMetric = live?.metrics.at(-1);
        fact("Iteration", `${lastMetric?.iteration ?? job.iteration} / ${job.iterations}`);
        fact("Mean reward", lastMetric ? lastMetric.reward_mean.toFixed(3) : job.reward?.toFixed(3) ?? "—");
        fact("Time left", estimate(job, live));
        fact("Cost so far", `${dollars(job.cost)} · ${job.costPerHr.toFixed(2)} $/h`);
        if (live?.gpu.name) {
            fact("GPU load", `${live.gpu.util ?? 0} % · ${((live.gpu.memory_used_mb ?? 0) / 1024).toFixed(1)} / ${((live.gpu.memory_total_mb ?? 0) / 1024).toFixed(0)} GB`);
            fact("Speed", lastMetric?.fps ? `${lastMetric.fps.toLocaleString()} steps/s` : "—");
            fact("Temperature", live.gpu.temperature !== undefined ? `${live.gpu.temperature} °C` : "—");
        }
        fact("Setup", `${job.gpu} · ${job.numEnvs} envs · limit ${job.maxMinutes} min`);
        detail.append(title, steps, facts, chart(live?.metrics ?? []));
        const note = job.note ?? live?.status.error;
        if (note) detail.append(el("p", "generator-message error", note));
        if (live && FINAL.has(live.phase) && live.finished_at) {
            const release = (live.finished_at + live.linger_seconds - live.now) * 1000;
            detail.append(el("p", "generator-message", `Training ended. The GPU is released in about ${duration(release)}. Saved checkpoints stay available afterwards.`));
        }
        const savedNames = new Set(saved.map((item) => item.name));
        const allNames = [...new Set([...saved.map((item) => item.name), ...(live?.checkpoints ?? [])])]
            .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]));
        if (allNames.length) {
            const files = el("div", "training-checkpoints");
            files.append(el("strong", "", "Checkpoints"));
            const links = el("span", "cloud-checkpoints");
            for (const name of allNames) {
                const link = el("a", "", savedNames.has(name) ? `${name} ✓ saved` : `${name} (pod only)`);
                link.title = savedNames.has(name) ? "Stored on the website; available after the GPU is freed" : "Only on the pod so far; uploaded within ~15 s";
                link.href = `/api/gpu/checkpoint?id=${encodeURIComponent(job.id)}&name=${encodeURIComponent(name)}`;
                link.download = name;
                links.append(link);
            }
            files.append(links);
            detail.append(files);
        }
        if (!job.endedAt && job.canControl) {
            const actions = el("div", "cloud-form-actions");
            const stop = el("button", "secondary-button", "Stop training, keep results a few minutes");
            stop.type = "button";
            stop.disabled = Boolean(live && FINAL.has(live.phase));
            stop.addEventListener("click", () => void cancel(job, "stop"));
            const kill = el("button", "training-cancel-button", "Free GPU now");
            kill.type = "button";
            kill.addEventListener("click", () => void cancel(job, "terminate"));
            actions.append(stop, kill);
            detail.append(actions);
        }
        if (live?.log_tail.length) {
            const log = el("details", "cloud-log");
            log.append(el("summary", "", "Log (last lines)"), el("pre", "", live.log_tail.join("\n")));
            detail.append(log);
        }
    }

    async function refreshOverview(): Promise<void> {
        try {
            overview = await api<Overview>(`overview${document.visibilityState === "visible" ? "?ping=1" : ""}`);
            if (overview.role !== "owner" && token()) localStorage.removeItem(TOKEN_KEY);
            renderBudget(overview);
            if (!busy) renderForm(overview);
            renderJobs(overview);
            renderDetail();
            publishAdapter(overview);
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not load cloud jobs.";
        }
    }

    // Keep-alive: a rented GPU stays on while this page is open and visible, even with the
    // training panel collapsed or scrolled away; it frees itself some minutes after the page closes.
    window.setInterval(() => {
        if (document.visibilityState !== "visible" || !overview?.sessions?.some((session) => !session.endedAt && session.canControl)) return;
        void api<Overview>("overview?lite=1&ping=1").then((data) => {
            if (!overview) return;
            overview = { ...overview, sessions: data.sessions, jobs: data.jobs, budget: data.budget };
            publishAdapter(overview);
        }).catch(() => undefined);
    }, 60000);

    async function refreshDetail(): Promise<void> {
        if (!selected) return;
        try {
            const result = await api<{ job: Job; live: Live | null; saved?: { name: string; size: number }[] }>(`job?id=${encodeURIComponent(selected)}`);
            live = result.live;
            saved = result.saved ?? [];
            if (overview) overview.jobs = overview.jobs.map((job) => job.id === result.job.id ? result.job : job);
            if (overview) renderJobs(overview);
            renderDetail();
            if (result.job.endedAt && detailTimer !== null) {
                window.clearInterval(detailTimer);
                detailTimer = null;
                void refreshOverview();
            }
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not load the job.";
        }
    }

    function select(id: string): void {
        selected = id;
        live = null;
        saved = [];
        if (detailTimer !== null) window.clearInterval(detailTimer);
        detailTimer = window.setInterval(() => void refreshDetail(), 5000);
        if (overview) renderJobs(overview);
        renderDetail();
        void refreshDetail();
    }

    async function cancel(job: Job, mode: "stop" | "terminate"): Promise<void> {
        const question = mode === "stop"
            ? `Stop "${job.name}"? The trainer ends now; the GPU stays a few minutes so you can download checkpoints.`
            : `Free the GPU of "${job.name}" now? Files on the pod that were not downloaded are lost.`;
        if (!window.confirm(question)) return;
        try {
            await api("cancel", { method: "POST", body: JSON.stringify({ id: job.id, mode }) });
            message.textContent = mode === "stop" ? "Training is stopping." : "GPU released.";
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not stop the job.";
        }
        await refreshOverview();
        if (selected === job.id) await refreshDetail();
    }

    form.addEventListener("input", updateCostHint);
    form.addEventListener("submit", async (event) => {
        event.preventDefault();
        busy = true;
        startButton.disabled = true;
        message.textContent = "Renting a GPU…";
        try {
            const result = await api<{ job: Job }>("start", {
                method: "POST",
                body: JSON.stringify({
                    task: taskSelect.value, gpu: gpuSelect.value, iterations: Number(iterationsInput.value),
                    numEnvs: Number(envSelect.value), maxMinutes: Number(minutesInput.value), name: nameInput.value,
                }),
            });
            message.textContent = `Rented ${result.job.gpu} for ${result.job.costPerHr.toFixed(2)} $/h. Downloading Isaac Lab takes a few minutes; progress appears below.`;
            nameInput.value = "";
            await refreshOverview();
            select(result.job.id);
        } catch (error) {
            message.textContent = error instanceof Error ? error.message : "Could not start the job.";
        } finally {
            busy = false;
            startButton.disabled = false;
        }
    });

    signInButton.addEventListener("click", () => {
        if (overview?.role === "owner") {
            localStorage.removeItem(TOKEN_KEY);
            showSignIn("Signed out. You are a visitor now.", "ok");
            void refreshOverview();
            return;
        }
        signInForm.hidden = !signInForm.hidden;
        signInStatus.hidden = true;
        if (!signInForm.hidden) passwordInput.focus();
    });
    signInForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!passwordInput.value) {
            showSignIn("Please enter the password.", "error");
            return;
        }
        signInSubmit.disabled = true;
        showSignIn("Checking password…", "busy");
        try {
            const result = await api<{ token: string }>("login", { method: "POST", body: JSON.stringify({ password: passwordInput.value }) });
            localStorage.setItem(TOKEN_KEY, result.token);
            passwordInput.value = "";
            await refreshOverview();
            if (overview?.role === "owner") {
                signInForm.hidden = true;
                showSignIn("✓ Signed in as owner. This browser stays signed in for a year.", "ok");
                window.setTimeout(() => { if (signInStatus.classList.contains("ok")) signInStatus.hidden = true; }, 8000);
            } else {
                showSignIn("The password was accepted, but the server did not confirm the owner role. Please try again.", "error");
            }
        } catch (error) {
            const text = error instanceof Error ? error.message : "Sign-in failed.";
            showSignIn(`✗ ${text}`, "error");
            passwordInput.select();
        } finally {
            signInSubmit.disabled = false;
        }
    });

    function setOpen(open: boolean): void {
        panel.hidden = !open;
        button.setAttribute("aria-expanded", String(open));
        if (open) {
            void refreshOverview().then(() => {
                const running = overview?.jobs.find((job) => !job.endedAt);
                if (!selected && running) select(running.id);
            });
            if (overviewTimer === null) overviewTimer = window.setInterval(() => void refreshOverview(), 20000);
            if (selected && detailTimer === null) detailTimer = window.setInterval(() => void refreshDetail(), 5000);
        } else {
            for (const timer of [overviewTimer, detailTimer]) if (timer !== null) window.clearInterval(timer);
            overviewTimer = null;
            detailTimer = null;
        }
    }

    if (dock) {
        // Always shown; it only polls while it is on screen.
        closeButton.hidden = true;
        // Collapsible like the task board; collapsed it shows only its header and stops polling.
        const toggle = el("button", "task-board-toggle");
        toggle.type = "button";
        toggle.dataset.tip = "Collapse or expand the training panel";
        headerActions.append(toggle);
        let visible = false;
        let collapsed = localStorage.getItem("mjw-cloud-collapsed") === "1";
        const sync = () => {
            panel.classList.toggle("collapsed", collapsed);
            toggle.textContent = collapsed ? "▸" : "▾";
            toggle.setAttribute("aria-expanded", String(!collapsed));
            setOpen(visible && !collapsed);
            panel.hidden = false;
        };
        const setCollapsed = (value: boolean) => {
            collapsed = value;
            try { localStorage.setItem("mjw-cloud-collapsed", value ? "1" : "0"); } catch { /* ignore */ }
            sync();
        };
        toggle.addEventListener("click", () => setCollapsed(!collapsed));
        sync();
        new IntersectionObserver((entries) => {
            const now = entries.some((entry) => entry.isIntersecting);
            if (now !== visible) {
                visible = now;
                sync();
            }
        }, { rootMargin: "200px" }).observe(panel);
        button.addEventListener("click", () => {
            if (collapsed) setCollapsed(false);
            panel.scrollIntoView({ behavior: "smooth", block: "start" });
        });
    } else {
        button.addEventListener("click", () => setOpen(panel.hidden === true));
        closeButton.addEventListener("click", () => setOpen(false));
    }
}
