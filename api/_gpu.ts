import crypto from "node:crypto";
import { del, get, list, put } from "@vercel/blob";
import type { VercelRequest, VercelResponse } from "@vercel/node";

// Cloud GPU jobs: rent a small RunPod GPU, run the same Isaac Lab trainer the
// home PC runs, watch it and stop it again. The RunPod key stays here on the
// server. The job list lives in one private Vercel Blob file. The leading
// underscore keeps this file from becoming a function of its own.

export class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export function send(res: VercelResponse, work: () => Promise<unknown>): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    return work().then(
        (body) => { res.status(200).json(body); },
        (error: unknown) => {
            const status = error instanceof HttpError ? error.status : 500;
            if (status === 500) console.error(error);
            res.status(status).json({ detail: error instanceof HttpError ? error.message : "Cloud GPU service failed." });
        },
    );
}

// ---------------------------------------------------------------------------
// The same rules for everyone: every card, no roles, no price limit. Only the
// monthly budget caps what the RunPod account can lose.

export const LIMITS = {
    monthlyBudget: Number(process.env.GPU_MONTHLY_BUDGET ?? 10),
    // Pulling the Isaac Lab image and starting Isaac Sim happen before the
    // training clock starts; this much extra time is allowed and budgeted.
    setupMinutes: 25,
    lingerSeconds: 180,
    // Sanity bounds for typing errors, not limits on what may be done.
    maxMinutes: 1440, maxIterations: 1000000, envs: [16, 32, 64, 128, 256, 512, 1024, 2048, 4096],
    // A rented GPU is a session: it stays on for further trainings while the website is
    // open and frees itself after idleMinutes without use, or at sessionHours at the latest.
    sessionHours: 24, idleMinutes: 20,
};

// Isaac Sim renders with RTX (ray-tracing) cores, so data-center cards without
// them (A100, H100, ...) cannot run it. Every other NVIDIA card with 16 GB+ is offered.
const NO_RTX = /A100|H100|H200|H20\b|B200|B300|GB200|V100|P100|A30\b|MIG|unknown/i;
// Host minimums for Isaac Sim; the stock shown is filtered by the same values.
const HOST = { minRamPerGpu: 16, minVcpuCountPerGpu: 4 };

export type Cloud = "COMMUNITY" | "SECURE";
export type GpuOffer = {
    id: string; label: string; vram: number;
    price: number | null; // cheapest cloud that has a free card now
    stock: string | null; // NONE · LOW · MEDIUM · HIGH (best of both clouds)
    clouds: { cloud: Cloud; price: number; stock: string }[]; // free options, cheapest first
};

// There is no list of tasks here: the pod's code knows its tasks (task_catalog.py), and a task
// that is new on the home PC sends its files along as a signed bundle.
const TASK_ID = /^[a-z][a-z0-9_]{0,47}$/;

const IMAGE = process.env.GPU_IMAGE ?? "nvcr.io/nvidia/isaac-lab:2.2.0";
const CODE_REPO = "Paul44444/mujocoweb_backend";
const CODE_REF = process.env.GPU_CODE_REF ?? "main";
const POD_PREFIX = "mjw-job-";

// ---------------------------------------------------------------------------
// RunPod

async function runpod<T>(query: string): Promise<T> {
    const key = process.env.RUNPOD_API_KEY;
    if (!key) throw new HttpError(503, "Cloud GPUs are not configured (no RunPod key).");
    const response = await fetch("https://api.runpod.io/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(20000),
    });
    const body = await response.json().catch(() => ({})) as { data?: T; errors?: { message: string; extensions?: { code?: string } }[] };
    if (body.errors?.length) {
        const error = body.errors[0];
        if (error.extensions?.code === "SUPPLY_CONSTRAINT") throw new HttpError(409, "supply");
        throw new HttpError(502, `RunPod: ${error.message}`);
    }
    if (!response.ok || !body.data) throw new HttpError(502, `RunPod request failed (${response.status}).`);
    return body.data;
}

type CatalogGpu = {
    id: string; name: string; manufacturer: string; memory: number;
    price: { community: number; secure: number }; secure: boolean; community: boolean; availability?: string;
};

const STOCK_ORDER = ["NONE", "LOW", "MEDIUM", "HIGH"];

async function catalog(cloud: Cloud): Promise<CatalogGpu[]> {
    const key = process.env.RUNPOD_API_KEY;
    if (!key) throw new HttpError(503, "Cloud GPUs are not configured (no RunPod key).");
    const query = new URLSearchParams({
        include: "AVAILABILITY", product: "POD", cloud, count: "1", limit: "100",
        minRamPerGpu: String(HOST.minRamPerGpu), minVcpuCountPerGpu: String(HOST.minVcpuCountPerGpu),
    });
    const response = await fetch(`https://api.runpod.io/v2/catalog/gpus?${query}`, {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new HttpError(502, `RunPod catalog failed (${response.status}).`);
    return ((await response.json()) as { gpus?: CatalogGpu[] }).gpus ?? [];
}

// All cards Isaac Sim can use, with live stock per cloud. Cards with free stock come first.
export async function gpuOffers(): Promise<GpuOffer[]> {
    const [community, secure] = await Promise.all([catalog("COMMUNITY"), catalog("SECURE")]);
    const offers = new Map<string, GpuOffer>();
    for (const [cloud, list] of [["COMMUNITY", community], ["SECURE", secure]] as const) {
        for (const gpu of list) {
            if (gpu.manufacturer !== "NVIDIA" || gpu.memory < 16 || NO_RTX.test(gpu.id)) continue;
            const offer = offers.get(gpu.id) ?? { id: gpu.id, label: gpu.name, vram: gpu.memory, price: null, stock: "NONE", clouds: [] };
            const price = cloud === "COMMUNITY" ? gpu.price.community : gpu.price.secure;
            const offered = cloud === "COMMUNITY" ? gpu.community : gpu.secure;
            const stock = gpu.availability ?? "NONE";
            if (offered && price > 0 && stock !== "NONE") offer.clouds.push({ cloud, price, stock });
            if (STOCK_ORDER.indexOf(stock) > STOCK_ORDER.indexOf(offer.stock ?? "NONE")) offer.stock = stock;
            offers.set(gpu.id, offer);
        }
    }
    const listPrice = (id: string) => {
        const entry = [...community, ...secure].filter((gpu) => gpu.id === id).flatMap((gpu) => [gpu.community ? gpu.price.community : 0, gpu.secure ? gpu.price.secure : 0]).filter((v) => v > 0);
        return entry.length ? Math.min(...entry) : 99;
    };
    const result = [...offers.values()].map((offer) => {
        offer.clouds.sort((a, b) => a.price - b.price);
        offer.price = offer.clouds[0]?.price ?? null;
        return offer;
    });
    return result.sort((a, b) => Number(b.price !== null) - Number(a.price !== null) || (a.price ?? listPrice(a.id)) - (b.price ?? listPrice(b.id)));
}

export function gpuLabel(id: string): string {
    return id.replace(/^NVIDIA (GeForce )?/, "").replace(" Generation", "");
}

export type PodInfo = { id: string; name: string; desiredStatus: string; costPerHr: number; runtime: { uptimeInSeconds: number } | null };

export async function listPods(): Promise<{ pods: PodInfo[]; balance: number; spendPerHour: number }> {
    const data = await runpod<{ myself: { clientBalance: number; currentSpendPerHr: number; pods: PodInfo[] } }>(
        "query { myself { clientBalance currentSpendPerHr pods { id name desiredStatus costPerHr runtime { uptimeInSeconds } } } }");
    return {
        pods: data.myself.pods.filter((pod) => pod.name.startsWith(POD_PREFIX)),
        balance: data.myself.clientBalance,
        spendPerHour: data.myself.currentSpendPerHr,
    };
}

export async function terminatePod(podId: string): Promise<void> {
    await runpod(`mutation { podTerminate(input:{podId:${JSON.stringify(podId)}}) }`);
}

async function createPod(gpuId: string, cloud: Cloud, name: string, env: Record<string, string>, stopAt: Date) {
    const key = process.env.RUNPOD_API_KEY;
    if (!key) throw new HttpError(503, "Cloud GPUs are not configured (no RunPod key).");
    // The Isaac Lab image has its own ENTRYPOINT (the streaming app), so it is replaced.
    // Isaac Sim's Python downloads the agent; the agent downloads the rest of the code.
    const agentUrl = `https://raw.githubusercontent.com/${CODE_REPO}/${CODE_REF}/cloud/job_agent.py`;
    const boot = "mkdir -p /job && P=/isaac-sim/python.sh && "
        + `$P -c "import urllib.request as u; u.urlretrieve('${agentUrl}', '/job/job_agent.py')" && `
        + "exec $P -u /job/job_agent.py; echo 'agent failed to start'; sleep 600";
    const response = await fetch("https://api.runpod.io/v2/pods", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({
            name, image: IMAGE, cloud,
            gpu: { id: gpuId, count: 1, ...HOST },
            disk: 60, ports: ["8000/http"], entrypoint: ["bash", "-c"], cmd: [boot],
            env: { ...env, JOB_CODE_REPO: CODE_REPO, JOB_CODE_REF: CODE_REF },
            stopAt: stopAt.toISOString().replace(/\.\d+Z$/, "Z"),
        }),
        signal: AbortSignal.timeout(30000),
    });
    const body = await response.json().catch(() => ({})) as { id?: string; cost?: number; gpu?: { id?: string }; detail?: string };
    if (!response.ok || !body.id) {
        if (/no longer any instances|not available|capacity/i.test(body.detail ?? "")) throw new HttpError(409, "supply");
        throw new HttpError(502, `RunPod: ${body.detail ?? `request failed (${response.status})`}`);
    }
    const label = gpuLabel(body.gpu?.id ?? gpuId);
    return { id: body.id, costPerHr: Number(body.cost ?? 0), gpuLabel: label };
}

// ---------------------------------------------------------------------------
// Sign-in. The owner uses the same password as the Environment Builder; only
// its scrypt hash ("salt:hash") is stored in GPU_OWNER_PASSWORD.

function secret(): string {
    const value = process.env.GPU_SESSION_SECRET;
    if (!value) throw new HttpError(503, "Cloud GPUs are not configured (no session secret).");
    return value;
}

function sign(value: string): string {
    return crypto.createHmac("sha256", secret()).update(value).digest("base64url");
}

const loginAttempts = new Map<string, number[]>();

export async function login(req: VercelRequest): Promise<string> {
    const client = clientId(req);
    const now = Date.now();
    const recent = (loginAttempts.get(client) ?? []).filter((time) => time > now - 10 * 60 * 1000);
    if (recent.length >= 10) throw new HttpError(429, "Too many sign-in attempts. Try again in a few minutes.");
    loginAttempts.set(client, [...recent, now]);
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    const [salt, hash] = (process.env.GPU_OWNER_PASSWORD ?? "").split(":");
    if (!salt || !hash) throw new HttpError(503, "No owner password is configured.");
    const derived = await new Promise<Buffer>((resolve, reject) => crypto.scrypt(
        password, Buffer.from(salt, "hex"), 64, { N: 2 ** 14, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
        (error, key) => error ? reject(error) : resolve(key)));
    if (!crypto.timingSafeEqual(derived, Buffer.from(hash, "hex"))) throw new HttpError(401, "Wrong password.");
    const payload = Buffer.from(JSON.stringify({ role: "owner", exp: now + 365 * 24 * 3600 * 1000 })).toString("base64url");
    return `${payload}.${sign(payload)}`;
}

export function isOwner(req: VercelRequest): boolean {
    const header = String(req.headers.authorization ?? "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return false;
    const expected = sign(payload);
    if (expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) return false;
    try {
        const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as { role?: string; exp?: number };
        return data.role === "owner" && typeof data.exp === "number" && data.exp > Date.now();
    } catch {
        return false;
    }
}

export function clientId(req: VercelRequest): string {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    return forwarded || req.socket?.remoteAddress || "unknown";
}

function clientHash(req: VercelRequest): string {
    return crypto.createHash("sha256").update(`${clientId(req)}:${process.env.GPU_SESSION_SECRET ?? ""}`).digest("hex").slice(0, 16);
}

export function jobToken(podName: string): string {
    return sign(`job:${podName}`);
}

export function validJobToken(podName: string, supplied: string): boolean {
    const expected = Buffer.from(jobToken(podName));
    const given = Buffer.from(supplied);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

// ---------------------------------------------------------------------------
// Saved checkpoints: the pod uploads them, they outlive the pod.

export const PUBLIC_URL = process.env.GPU_PUBLIC_URL ?? "https://mujocoweb.vercel.app";
export const MAX_SAVED_PER_JOB = 40;
export const CHECKPOINT_NAME = /^model_(?:\d+|bc)\.pt$/;
/** Order of checkpoints; model_bc.pt (after imitating demonstrations, before PPO) comes first. */
export const checkpointNumber = (name: string) => Number(name.match(/\d+/)?.[0] ?? -1);

export function checkpointPath(jobId: string, name: string): string {
    return `gpu/checkpoints/${jobId}/${name}`;
}

export const metricsPath = (jobId: string) => `gpu/metrics/${jobId}.json`;
export const imitationPath = (jobId: string) => `gpu/metrics/${jobId}.imitation.json`;

/** Marks a checkpoint the user asked for: it is never thinned out. */
export const keepPath = (jobId: string, name: string) => `gpu/checkpoints/${jobId}/${name}.keep`;

export async function savedCheckpoints(jobId: string): Promise<{ name: string; size: number; kept: boolean }[]> {
    const result = await list({ prefix: `gpu/checkpoints/${jobId}/`, limit: 1000 }).catch(() => null);
    if (!result) return [];
    const files = result.blobs.map((blob) => ({ name: blob.pathname.split("/").pop() ?? "", size: blob.size }));
    const names = new Set(files.map((item) => item.name));
    return files
        .filter((item) => CHECKPOINT_NAME.test(item.name))
        .map((item) => ({ ...item, kept: names.has(`${item.name}.keep`) }))
        .sort((a, b) => checkpointNumber(a.name) - checkpointNumber(b.name));
}


// ---------------------------------------------------------------------------
// Store (one private blob): rented GPUs ("sessions") and the trainings on them

/** A rented GPU pod. It stays on for one training after another until it is idle or reaches `until`. */
export type Session = {
    id: string; // RunPod pod id
    podName: string;
    gpu: string;
    costPerHr: number;
    client: string;
    createdAt: number;
    endedAt: number | null;
    until: number;
    idleSeconds: number;
    lastPing: number;
    container: boolean; // RunPod reports the container as running (the image is downloaded)
    phase: string; // booting · setup · warming · ready · training · ending · ended · failed (from the agent)
    readyAt: number | null;
    idleEnds: number | null;
    current: string | null;
    note: string | null;
};

/** What a training begins with, as signed by the home PC. */
export type StartsFrom = { resume: string | null; demoIds: string[]; bcEpochs: number };

export type Job = {
    id: string; // RunPod pod id (older single-run pods) or `<pod id>-<suffix>` for a run in a session
    podName: string;
    session?: string; // pod id of the session that runs it
    bundle?: string; // signed files of a task that is new on the home PC, waiting in the store
    startsFrom?: StartsFrom; // checkpoint or demonstrations sent along in the bundle
    dispatched?: boolean; // handed to the pod's agent
    seed?: number;
    name: string;
    task: string;
    iterations: number;
    numEnvs: number;
    maxMinutes: number;
    gpu: string;
    costPerHr: number;
    client: string;
    createdAt: number;
    endedAt: number | null;
    phase: string; // queued · starting · training · completed · failed · stopped · cancelled · time_limit · terminated
    iteration: number;
    reward: number | null;
    note: string | null;
};

export type Store = { jobs: Job[]; sessions: Session[] };

const STORE_PATH = "gpu/jobs.json";

export async function readStore(): Promise<Store> {
    const result = await get(STORE_PATH, { access: "private", useCache: false }).catch(() => null);
    if (!result || result.statusCode !== 200) return { jobs: [], sessions: [] };
    const text = await new Response(result.stream).text();
    try {
        const data = JSON.parse(text) as Partial<Store>;
        return { jobs: Array.isArray(data.jobs) ? data.jobs : [], sessions: Array.isArray(data.sessions) ? data.sessions : [] };
    } catch {
        return { jobs: [], sessions: [] };
    }
}

export async function writeStore(store: Store): Promise<void> {
    const jobs = [...store.jobs].sort((a, b) => b.createdAt - a.createdAt).slice(0, 300);
    const sessions = [...store.sessions].sort((a, b) => b.createdAt - a.createdAt).slice(0, 200);
    await put(STORE_PATH, JSON.stringify({ jobs, sessions }), {
        access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 60,
    });
}

export function jobCost(job: Job, now = Date.now()): number {
    const end = job.endedAt ?? now;
    return Math.max(0, (end - job.createdAt) / 3600000) * job.costPerHr;
}

export function sessionCost(session: Session, now = Date.now()): number {
    const end = session.endedAt ?? now;
    return Math.max(0, (end - session.createdAt) / 3600000) * session.costPerHr;
}

export const FINAL_PHASES = new Set(["completed", "failed", "stopped", "cancelled", "time_limit", "terminated"]);

function hardDeadline(job: Job): number {
    return job.createdAt + (job.maxMinutes + LIMITS.setupMinutes) * 60000 + LIMITS.lingerSeconds * 1000;
}

const podOf = (job: Job) => job.session ?? job.id;

/** Match the store with RunPod's pods: close what is gone, free GPUs past their limits, end runs of ended sessions. */
export async function reconcile(store: Store): Promise<{ store: Store; changed: boolean; account: { balance: number; spendPerHour: number } }> {
    const { pods, balance, spendPerHour } = await listPods();
    const now = Date.now();
    let changed = false;
    const overBudget = monthSpending(store, now).total > LIMITS.monthlyBudget;
    for (const session of store.sessions) {
        const pod = pods.find((candidate) => candidate.id === session.id);
        if (session.endedAt) {
            // Ended on request: the agent frees itself after saving checkpoints; otherwise the website does.
            if (pod && now > session.endedAt + 120000) await terminatePod(pod.id).catch(() => undefined);
            continue;
        }
        if (!pod || pod.desiredStatus === "EXITED" || pod.desiredStatus === "TERMINATED") {
            if (pod) await terminatePod(pod.id).catch(() => undefined);
            session.endedAt = now;
            if (session.phase === "booting" || session.phase === "setup") session.note = "The rented machine stopped before Isaac was ready.";
            session.phase = "ended";
            changed = true;
        } else if (now > session.until + 15 * 60000 || overBudget) {
            await terminatePod(session.id).catch(() => undefined);
            session.endedAt = now;
            session.phase = "ended";
            session.note = overBudget ? "Stopped: the monthly budget is used up." : "Stopped at the session time limit.";
            changed = true;
        } else if (Boolean(pod.runtime) !== session.container) {
            session.container = Boolean(pod.runtime);
            changed = true;
        }
    }
    for (const job of store.jobs) {
        if (job.endedAt) continue;
        if (job.session) {
            const session = store.sessions.find((candidate) => candidate.id === job.session);
            if (!session || session.endedAt) {
                job.endedAt = session?.endedAt ?? now;
                if (!FINAL_PHASES.has(job.phase)) job.phase = job.dispatched ? "terminated" : "cancelled";
                if (!job.note && session?.note) job.note = session.note;
                changed = true;
            }
            continue;
        }
        const pod = pods.find((candidate) => candidate.id === job.id);
        if (!pod || pod.desiredStatus === "EXITED" || pod.desiredStatus === "TERMINATED") {
            if (pod) await terminatePod(pod.id).catch(() => undefined);
            job.endedAt = now;
            if (!FINAL_PHASES.has(job.phase)) job.phase = "terminated";
            changed = true;
        } else if (now > hardDeadline(job)) {
            await terminatePod(job.id).catch(() => undefined);
            job.endedAt = now;
            job.phase = FINAL_PHASES.has(job.phase) ? job.phase : "time_limit";
            job.note = "Stopped by the website at the hard time limit.";
            changed = true;
        }
    }
    // A pod of ours that is in neither list (e.g. the list write failed) is not kept alive.
    for (const pod of pods) {
        const known = store.sessions.some((session) => session.id === pod.id) || store.jobs.some((job) => job.id === pod.id);
        if (/^mjw-job-[0-9a-f]{12}$/.test(pod.name) && !known) await terminatePod(pod.id).catch(() => undefined);
    }
    return { store, changed, account: { balance, spendPerHour } };
}

export function monthSpending(store: Store, now = Date.now()) {
    const start = new Date(now);
    const monthStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
    // Older pods ran one job each; newer pods are sessions whose runs cost nothing extra.
    const items = [
        ...store.jobs.filter((job) => !job.session && job.createdAt >= monthStart).map((job) => ({ cost: jobCost(job, now) })),
        ...store.sessions.filter((session) => session.createdAt >= monthStart).map((session) => ({ cost: sessionCost(session, now) })),
    ];
    const total = items.reduce((sum, item) => sum + item.cost, 0);
    return { total };
}

export function publicJob(job: Job) {
    const now = Date.now();
    return {
        id: job.id, name: job.name, task: job.task, iterations: job.iterations, numEnvs: job.numEnvs,
        maxMinutes: job.maxMinutes, gpu: job.gpu, costPerHr: job.costPerHr, session: job.session ?? null,
        createdAt: job.createdAt, endedAt: job.endedAt, phase: job.phase, iteration: job.iteration,
        reward: job.reward, note: job.note, cost: jobCost(job, now), seed: job.seed ?? null,
        resume: job.startsFrom?.resume ?? null, demoIds: job.startsFrom?.demoIds ?? [], bcEpochs: job.startsFrom?.bcEpochs ?? 0,
        hardDeadline: job.session ? 0 : hardDeadline(job),
    };
}

export function publicSession(session: Session, store: Store) {
    const now = Date.now();
    const runs = store.jobs.filter((job) => job.session === session.id);
    return {
        id: session.id, gpu: session.gpu, costPerHr: session.costPerHr,
        createdAt: session.createdAt, endedAt: session.endedAt, until: session.until, idleSeconds: session.idleSeconds,
        container: session.container, phase: session.phase, readyAt: session.readyAt, idleEnds: session.idleEnds,
        current: session.current, note: session.note, cost: sessionCost(session, now), now,
        queued: runs.filter((job) => job.phase === "queued" && !job.endedAt).map((job) => job.id),
        runs: runs.length,
    };
}

/** Seconds from renting to ready, from the GPUs rented so far: per card, and "" for any card. */
export function setupSeconds(store: Store): Record<string, number> {
    const times: Record<string, number[]> = {};
    for (const session of store.sessions.slice(0, 40)) {
        if (!session.readyAt) continue;
        for (const key of [session.gpu, ""]) (times[key] ??= []).push((session.readyAt - session.createdAt) / 1000);
    }
    return Object.fromEntries(Object.entries(times).map(([key, list]) => [key, Math.round(list.sort((a, b) => a - b)[Math.floor(list.length / 2)])]));
}

/** Only the browser that rented a GPU keeps it on; a stranger's open tab must not run up costs. */
export function rentedBy(session: Session, req: VercelRequest): boolean {
    return session.client === clientHash(req);
}

// ---------------------------------------------------------------------------
// Renting a GPU (a session) and starting trainings on it

function readRun(body: Record<string, unknown>) {
    const task = String(body.task ?? "");
    if (!TASK_ID.test(task)) throw new HttpError(400, "Unknown training task.");
    const iterations = Math.round(Number(body.iterations));
    if (!(iterations >= 1 && iterations <= LIMITS.maxIterations)) throw new HttpError(422, `Iterations must be between 1 and ${LIMITS.maxIterations}.`);
    const numEnvs = Number(body.numEnvs);
    if (!LIMITS.envs.includes(numEnvs)) throw new HttpError(422, `Parallel environments: ${LIMITS.envs.join(", ")}.`);
    const maxMinutes = Math.round(Number(body.maxMinutes));
    if (!(maxMinutes >= 3 && maxMinutes <= LIMITS.maxMinutes)) throw new HttpError(422, `Training time limit must be between 3 and ${LIMITS.maxMinutes} minutes.`);
    const name = String(body.name ?? "").trim().slice(0, 48) || `${task} ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
    const wanted = body.seed === undefined || body.seed === null ? Number.NaN : Math.round(Number(body.seed));
    const seed = wanted >= 0 && wanted <= 2147483647 ? wanted : Math.floor(Math.random() * 1e6);
    return { task, iterations, numEnvs, maxMinutes, name, seed };
}

const bundlePath = (name: string) => `gpu/bundles/${name}.json`;

/** Accept task files only with the home PC's signature: nobody else may run code on a rented GPU. */
async function storeBundle(task: string, value: unknown): Promise<{ name: string; startsFrom?: StartsFrom }> {
    const { payload, signature } = (value ?? {}) as { payload?: unknown; signature?: unknown };
    if (typeof payload !== "string" || typeof signature !== "string") throw new HttpError(400, "Bad task files.");
    const key = crypto.createHmac("sha256", process.env.RUNPOD_API_KEY ?? "").update("mujocoweb-task-bundle").digest();
    const expected = crypto.createHmac("sha256", key).update(payload).digest("hex");
    if (!process.env.RUNPOD_API_KEY || expected.length !== signature.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) {
        throw new HttpError(403, "These task files were not signed by the home PC.");
    }
    const content = JSON.parse(payload) as { task: string; files: Record<string, string>; created: number };
    if (content.task !== task || content.created * 1000 < Date.now() - 3600_000) throw new HttpError(400, "These task files are outdated. Start the training again.");
    const name = crypto.randomBytes(12).toString("hex");
    await put(bundlePath(name), JSON.stringify(content.files), { access: "private", addRandomSuffix: false, contentType: "application/json" });
    const start = content.files["cloud_input/run.json"];
    if (!start) return { name };
    const from = JSON.parse(Buffer.from(start, "base64").toString()) as { resume_id: string | null; demo_ids: string[]; bc_epochs: number };
    return { name, startsFrom: { resume: from.resume_id, demoIds: from.demo_ids, bcEpochs: from.bc_epochs } };
}

/** Rent a GPU that stays on for trainings. */
export async function createSession(req: VercelRequest, store: Store): Promise<Session> {
    if (process.env.GPU_JOBS_DISABLED === "1") throw new HttpError(503, "Cloud GPU jobs are switched off.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const active = store.sessions.filter((session) => !session.endedAt);
    const client = clientHash(req);

    const offers = (await gpuOffers()).filter((offer) => offer.price !== null);
    const wanted = typeof body.gpu === "string" ? body.gpu : "auto";
    // A chosen card is tried in every cloud that has it free; "auto" goes from the cheapest upward.
    const candidates = wanted === "auto" ? offers : offers.filter((offer) => offer.id === wanted);
    if (!candidates.length) {
        throw new HttpError(409, wanted === "auto"
            ? "RunPod has no suitable card free right now. Try again in a minute."
            : "This card was just taken. Pick another free one.");
    }

    const spending = monthSpending(store);
    const podName = `${POD_PREFIX}${crypto.randomBytes(6).toString("hex")}`;
    const attempts = candidates
        .flatMap((offer) => offer.clouds.map((option) => ({ offer, cloud: option.cloud, price: option.price })))
        .sort((a, b) => a.price - b.price);
    for (const { offer, cloud, price } of attempts) {
        // The session may last as long as the remaining budget pays for, at most sessionHours.
        const remaining = LIMITS.monthlyBudget - spending.total;
        // GPUs that are already running use up the same monthly budget.
        const running = active.reduce((sum, session) => sum + session.costPerHr, 0);
        const hours = Math.min(LIMITS.sessionHours, remaining / (price + running));
        if (hours < 0.5) {
            throw new HttpError(402, `The monthly budget of ${LIMITS.monthlyBudget} $ would be used up within half an hour (used ${spending.total.toFixed(2)} $${running ? `, running GPUs cost ${running.toFixed(2)} $/h` : ""}).`);
        }
        try {
            const createdAt = Date.now();
            const until = createdAt + hours * 3600000;
            const pod = await createPod(offer.id, cloud, podName, {
                JOB_TOKEN: jobToken(podName),
                JOB_SESSION_UNTIL: String(Math.floor(until / 1000)),
                JOB_IDLE_SECONDS: String(LIMITS.idleMinutes * 60),
                JOB_UPLOAD_URL: `${PUBLIC_URL}/api/gpu/upload?pod=${podName}`,
                ACCEPT_EULA: "Y",
                PRIVACY_CONSENT: "Y",
                NVIDIA_DRIVER_CAPABILITIES: "all",
            }, new Date(until + 10 * 60000));
            const session: Session = {
                id: pod.id, podName, gpu: pod.gpuLabel, costPerHr: pod.costPerHr || price,
                client, createdAt, endedAt: null, until,
                idleSeconds: LIMITS.idleMinutes * 60, lastPing: createdAt, container: false, phase: "booting",
                readyAt: null, idleEnds: null, current: null, note: null,
            };
            store.sessions.unshift(session);
            return session;
        } catch (error) {
            if (error instanceof HttpError && error.message === "supply") continue;
            throw error;
        }
    }
    throw new HttpError(409, "The free cards were taken in the meantime. Try again or pick another card.");
}

/** Queue a training on a rented GPU (renting one first when no session is given). */
export async function createJob(req: VercelRequest, store: Store): Promise<Job> {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const run = readRun(body);
    const bundle = body.bundle ? await storeBundle(run.task, body.bundle) : undefined;
    let session: Session;
    if (typeof body.session === "string" && body.session) {
        const found = store.sessions.find((candidate) => candidate.id === body.session);
        if (!found || found.endedAt) throw new HttpError(410, "This rented GPU has ended. Pick another one.");
        session = found;
    } else {
        session = await createSession(req, store);
    }
    const job: Job = {
        id: `${session.id}-${crypto.randomBytes(3).toString("hex")}`, podName: session.podName, session: session.id, dispatched: false,
        seed: run.seed, name: run.name, task: run.task, bundle: bundle?.name, startsFrom: bundle?.startsFrom, iterations: run.iterations, numEnvs: run.numEnvs,
        maxMinutes: run.maxMinutes, gpu: session.gpu, costPerHr: session.costPerHr,
        client: clientHash(req), createdAt: Date.now(), endedAt: null, phase: "queued", iteration: 0, reward: null, note: null,
    };
    store.jobs.unshift(job);
    await dispatch(store, session);
    return job;
}

type AgentSession = {
    phase: string; ready_at: number | null; current: string | null; idle_ends: number | null;
    queue: string[]; error: string | null; ending_reason: string | null;
    features?: string[]; // what this agent can do beyond the first version
};

/** Ask the pod how it is doing, hand it queued trainings and (when `ping`) keep it on. Returns whether the store changed. */
export async function dispatch(store: Store, session: Session, ping = false): Promise<boolean> {
    if (session.endedAt) return false;
    let changed = false;
    const now = Date.now();
    if (ping && now - session.lastPing > 90000) {
        const response = await agent(session, "/keepalive", { method: "POST" });
        if (response?.ok) { session.lastPing = now; changed = true; }
    }
    const response = await agent(session, "/session");
    if (!response?.ok) return changed;
    const live = await response.json() as AgentSession;
    const before = JSON.stringify([session.phase, session.readyAt, session.current, session.idleEnds, session.note]);
    session.phase = live.phase;
    session.readyAt = live.ready_at ? live.ready_at * 1000 : null;
    session.current = live.current;
    session.idleEnds = live.idle_ends ? live.idle_ends * 1000 : null;
    session.note = live.error ?? (live.ending_reason ? `Ending: ${live.ending_reason}` : null);
    if (JSON.stringify([session.phase, session.readyAt, session.current, session.idleEnds, session.note]) !== before) changed = true;
    if (live.phase === "ending" || live.phase === "failed") return changed;
    for (const job of store.jobs.filter((item) => item.session === session.id && !item.dispatched && !item.endedAt).reverse()) {
        if (job.startsFrom && !live.features?.includes("start_from")) {
            // An older agent would ignore the checkpoint and silently train from scratch.
            Object.assign(job, { phase: "failed", endedAt: now, note: "This GPU was rented before trainings could start from a checkpoint or demonstrations. Give it back and rent it again." });
            if (job.bundle) await del(bundlePath(job.bundle)).catch(() => undefined);
            changed = true;
            continue;
        }
        let files: Record<string, string> | undefined;
        if (job.bundle) {
            const stored = await get(bundlePath(job.bundle), { access: "private", useCache: false }).catch(() => null);
            if (!stored || stored.statusCode !== 200) break;
            files = JSON.parse(await new Response(stored.stream).text()) as Record<string, string>;
        }
        const sent = await agent(session, "/run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: job.id, task: job.task, iterations: job.iterations, num_envs: job.numEnvs, seed: job.seed ?? 1, max_seconds: job.maxMinutes * 60, name: job.name, files }),
        });
        if (sent?.status === 400) { // e.g. a GPU rented before this kind of task existed
            Object.assign(job, { phase: "failed", endedAt: now, note: "This GPU could not take the task. Give it back and rent a new one." });
            changed = true;
            continue;
        }
        if (!sent?.ok) break;
        if (job.bundle) await del(bundlePath(job.bundle)).catch(() => undefined);
        job.dispatched = true;
        changed = true;
    }
    return changed;
}

/** End a rented GPU: the agent saves the last checkpoints and frees itself; the website makes sure. */
export async function endSession(session: Session): Promise<void> {
    const response = await agent(session, "/terminate", { method: "POST" });
    if (!response?.ok) await terminatePod(session.id).catch(() => undefined);
    session.endedAt = Date.now();
    session.phase = "ended";
    session.note = "Ended on request.";
}

// ---------------------------------------------------------------------------
// Talking to the agent inside the pod

export async function agent(target: Job | Session, path: string, init: RequestInit = {}): Promise<Response | null> {
    const podId = "session" in target && target.session ? target.session : target.id;
    try {
        const response = await fetch(`https://${podId}-8000.proxy.runpod.net${path}`, {
            ...init,
            headers: { ...(init.headers ?? {}), "x-job-token": jobToken(target.podName) },
            signal: AbortSignal.timeout(8000),
        });
        if (response.status === 404 && (path.startsWith("/status") || path === "/session")) {
            // The RunPod proxy answers 404 while the agent is not up yet; the agent itself answers JSON.
            const type = response.headers.get("content-type") ?? "";
            if (!type.includes("application/json")) return null;
        }
        return response;
    } catch {
        return null;
    }
}

export function findJob(jobs: Job[], id: unknown): Job {
    const job = jobs.find((candidate) => candidate.id === id);
    if (!job) throw new HttpError(404, "Cloud job not found.");
    return job;
}

export { podOf };
