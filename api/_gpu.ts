import crypto from "node:crypto";
import { get, list, put } from "@vercel/blob";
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
// Limits. Testing phase: only small, cheap RTX cards.

export const LIMITS = {
    monthlyBudget: Number(process.env.GPU_MONTHLY_BUDGET ?? 10),
    visitorBudget: Number(process.env.GPU_VISITOR_BUDGET ?? 5),
    // Visitors only get small cards; the signed-in owner may also take bigger ones when the small ones are gone.
    maxPricePerHour: Number(process.env.GPU_MAX_PRICE_PER_HOUR ?? 0.35),
    ownerMaxPricePerHour: Number(process.env.GPU_OWNER_MAX_PRICE_PER_HOUR ?? 1.0),
    // Pulling the Isaac Lab image and starting Isaac Sim happen before the
    // training clock starts; this much extra time is allowed and budgeted.
    setupMinutes: 25,
    lingerSeconds: 180,
    owner: { maxMinutes: 60, maxConcurrent: 2, maxIterations: 1500, envs: [16, 32, 64, 128, 256, 512] },
    visitor: { maxMinutes: 15, maxConcurrent: 1, maxIterations: 150, envs: [16, 32, 64, 128, 256], perDay: 3 },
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
    allowed: boolean; // free now and within this user's price limit
};

export const TASKS = [
    { id: "state", label: "Franka lifts a cube", detail: "Isaac Lab · RSL-RL PPO · state observations (neural policy)" },
    { id: "cartpole", label: "Cart-pole balance (quick)", detail: "Isaac Lab · RSL-RL PPO · learns in about a minute once Isaac has started" },
    // Lab tasks: their meshes live in the backend repo the pod downloads, so they run anywhere.
    { id: "labware_lift", label: "Test tube lift", detail: "Isaac Lab · RSL-RL PPO · Franka lifts a test tube from the rack" },
    { id: "labware", label: "Labware placement", detail: "Isaac Lab · RSL-RL PPO · Franka places a test tube into the rack" },
    { id: "rack_insert", label: "Upright tube rack insert", detail: "Isaac Lab · RSL-RL PPO · Franka inserts an upright tube" },
];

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
export async function gpuOffers(owner = false): Promise<GpuOffer[]> {
    const limit = owner ? LIMITS.ownerMaxPricePerHour : LIMITS.maxPricePerHour;
    const [community, secure] = await Promise.all([catalog("COMMUNITY"), catalog("SECURE")]);
    const offers = new Map<string, GpuOffer>();
    for (const [cloud, list] of [["COMMUNITY", community], ["SECURE", secure]] as const) {
        for (const gpu of list) {
            if (gpu.manufacturer !== "NVIDIA" || gpu.memory < 16 || NO_RTX.test(gpu.id)) continue;
            const offer = offers.get(gpu.id) ?? { id: gpu.id, label: gpu.name, vram: gpu.memory, price: null, stock: "NONE", clouds: [], allowed: false };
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
        offer.allowed = offer.price !== null && offer.price <= limit;
        return offer;
    }).filter((offer) => (offer.price ?? listPrice(offer.id)) <= Math.max(limit, LIMITS.maxPricePerHour));
    return result.sort((a, b) => Number(b.allowed) - Number(a.allowed) || (a.price ?? listPrice(a.id)) - (b.price ?? listPrice(b.id)));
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
export const CHECKPOINT_NAME = /^model_\d+\.pt$/;

export function checkpointPath(jobId: string, name: string): string {
    return `gpu/checkpoints/${jobId}/${name}`;
}

export async function savedCheckpoints(jobId: string): Promise<{ name: string; size: number }[]> {
    const result = await list({ prefix: `gpu/checkpoints/${jobId}/`, limit: 100 }).catch(() => null);
    if (!result) return [];
    return result.blobs
        .map((blob) => ({ name: blob.pathname.split("/").pop() ?? "", size: blob.size }))
        .filter((item) => CHECKPOINT_NAME.test(item.name))
        .sort((a, b) => Number(a.name.match(/\d+/)?.[0]) - Number(b.name.match(/\d+/)?.[0]));
}

// ---------------------------------------------------------------------------
// Job list (one private blob)

export type Job = {
    id: string; // RunPod pod id
    podName: string;
    name: string;
    task: string;
    iterations: number;
    numEnvs: number;
    maxMinutes: number;
    gpu: string;
    costPerHr: number;
    role: "owner" | "visitor";
    client: string;
    createdAt: number;
    endedAt: number | null;
    phase: string; // starting · training · completed · failed · stopped · cancelled · time_limit · terminated
    iteration: number;
    reward: number | null;
    note: string | null;
};

const STORE_PATH = "gpu/jobs.json";

export async function readJobs(): Promise<Job[]> {
    const result = await get(STORE_PATH, { access: "private", useCache: false }).catch(() => null);
    if (!result || result.statusCode !== 200) return [];
    const text = await new Response(result.stream).text();
    try {
        const data = JSON.parse(text) as { jobs?: Job[] };
        return Array.isArray(data.jobs) ? data.jobs : [];
    } catch {
        return [];
    }
}

export async function writeJobs(jobs: Job[]): Promise<void> {
    const kept = [...jobs].sort((a, b) => b.createdAt - a.createdAt).slice(0, 300);
    await put(STORE_PATH, JSON.stringify({ jobs: kept }), {
        access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json", cacheControlMaxAge: 60,
    });
}

export function jobCost(job: Job, now = Date.now()): number {
    const end = job.endedAt ?? now;
    return Math.max(0, (end - job.createdAt) / 3600000) * job.costPerHr;
}

export const FINAL_PHASES = new Set(["completed", "failed", "stopped", "cancelled", "time_limit", "terminated"]);

function hardDeadline(job: Job): number {
    return job.createdAt + (job.maxMinutes + LIMITS.setupMinutes) * 60000 + LIMITS.lingerSeconds * 1000;
}

/** Match stored jobs with RunPod's pods: close jobs whose pod is gone, kill pods past their hard deadline. */
export async function reconcile(jobs: Job[]): Promise<{ jobs: Job[]; changed: boolean; account: { balance: number; spendPerHour: number } }> {
    const { pods, balance, spendPerHour } = await listPods();
    const now = Date.now();
    let changed = false;
    for (const job of jobs) {
        if (job.endedAt) continue;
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
    // A pod of ours that is not in the list (e.g. the list write failed) is not kept alive.
    for (const pod of pods) {
        if (/^mjw-job-[0-9a-f]{12}$/.test(pod.name) && !jobs.some((job) => job.id === pod.id)) await terminatePod(pod.id).catch(() => undefined);
    }
    return { jobs, changed, account: { balance, spendPerHour } };
}

export function monthSpending(jobs: Job[], now = Date.now()) {
    const start = new Date(now);
    const monthStart = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1);
    const month = jobs.filter((job) => job.createdAt >= monthStart);
    const total = month.reduce((sum, job) => sum + jobCost(job, now), 0);
    const visitors = month.filter((job) => job.role === "visitor").reduce((sum, job) => sum + jobCost(job, now), 0);
    return { total, visitors };
}

export function publicJob(job: Job, owner: boolean, req: VercelRequest) {
    const now = Date.now();
    return {
        id: job.id, name: job.name, task: job.task, iterations: job.iterations, numEnvs: job.numEnvs,
        maxMinutes: job.maxMinutes, gpu: job.gpu, costPerHr: job.costPerHr, role: job.role,
        createdAt: job.createdAt, endedAt: job.endedAt, phase: job.phase, iteration: job.iteration,
        reward: job.reward, note: job.note, cost: jobCost(job, now),
        hardDeadline: hardDeadline(job),
        canControl: owner || job.client === clientHash(req),
    };
}

// ---------------------------------------------------------------------------
// Creating a job

export async function createJob(req: VercelRequest): Promise<Job> {
    if (process.env.GPU_JOBS_DISABLED === "1") throw new HttpError(503, "Cloud GPU jobs are switched off.");
    const owner = isOwner(req);
    const rules = owner ? LIMITS.owner : LIMITS.visitor;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const task = TASKS.find((candidate) => candidate.id === body.task);
    if (!task) throw new HttpError(400, "Unknown training task.");
    const iterations = Math.round(Number(body.iterations));
    if (!(iterations >= 1 && iterations <= rules.maxIterations)) throw new HttpError(422, `Iterations must be between 1 and ${rules.maxIterations}.`);
    const numEnvs = Number(body.numEnvs);
    if (!rules.envs.includes(numEnvs)) throw new HttpError(422, `Parallel environments: ${rules.envs.join(", ")}.`);
    const maxMinutes = Math.round(Number(body.maxMinutes));
    if (!(maxMinutes >= 3 && maxMinutes <= rules.maxMinutes)) throw new HttpError(422, `Training time limit must be between 3 and ${rules.maxMinutes} minutes.`);
    const name = String(body.name ?? "").trim().slice(0, 48) || `${task.label} ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;

    let jobs = await readJobs();
    const reconciled = await reconcile(jobs);
    jobs = reconciled.jobs;
    const running = jobs.filter((job) => !job.endedAt);
    const client = clientHash(req);
    if (owner) {
        if (running.length >= LIMITS.owner.maxConcurrent) throw new HttpError(429, `At most ${LIMITS.owner.maxConcurrent} cloud jobs can run at once.`);
    } else {
        if (running.some((job) => job.role === "visitor")) throw new HttpError(429, "A visitor job is already running. Please wait until it ends.");
        const today = jobs.filter((job) => job.client === client && job.createdAt > Date.now() - 24 * 3600 * 1000);
        if (today.length >= LIMITS.visitor.perDay) throw new HttpError(429, `Visitors can start ${LIMITS.visitor.perDay} cloud jobs per day.`);
    }

    const offers = (await gpuOffers(owner)).filter((offer) => offer.allowed);
    const wanted = typeof body.gpu === "string" ? body.gpu : "auto";
    // A chosen card (owner only) is tried in every cloud that has it free. "Automatic" tries the
    // small cards from cheapest upward; bigger cards are only rented when picked explicitly.
    const candidates = owner && wanted !== "auto"
        ? offers.filter((offer) => offer.id === wanted)
        : offers.filter((offer) => (offer.price ?? 99) <= LIMITS.maxPricePerHour);
    if (!candidates.length) {
        throw new HttpError(409, owner && wanted !== "auto"
            ? "This card is not free right now. Pick one marked as free in the list."
            : "No small card is free right now. Sign in as owner to pick a bigger one, or try again in a few minutes.");
    }

    const spending = monthSpending(jobs);
    const reserveHours = (maxMinutes + LIMITS.setupMinutes) / 60 + LIMITS.lingerSeconds / 3600;
    const podName = `${POD_PREFIX}${crypto.randomBytes(6).toString("hex")}`;
    const attempts = candidates
        .flatMap((offer) => offer.clouds.map((option) => ({ offer, cloud: option.cloud, price: option.price })))
        .sort((a, b) => a.price - b.price);
    for (const { offer, cloud, price } of attempts) {
        const reserve = price * reserveHours;
        if (spending.total + reserve > LIMITS.monthlyBudget) {
            throw new HttpError(402, `The monthly budget of ${LIMITS.monthlyBudget} $ would be exceeded (used ${spending.total.toFixed(2)} $).`);
        }
        if (!owner && spending.visitors + reserve > LIMITS.visitorBudget) {
            throw new HttpError(402, "The visitor share of this month's GPU budget is used up.");
        }
        try {
            const createdAt = Date.now();
            const pod = await createPod(offer.id, cloud, podName, {
                JOB_TOKEN: jobToken(podName),
                JOB_NAME: name,
                JOB_TASK: task.id,
                JOB_ITERATIONS: String(iterations),
                JOB_NUM_ENVS: String(numEnvs),
                JOB_SEED: String(Math.floor(Math.random() * 1e6)),
                JOB_MAX_SECONDS: String(maxMinutes * 60),
                JOB_LINGER_SECONDS: String(LIMITS.lingerSeconds),
                JOB_UPLOAD_URL: `${PUBLIC_URL}/api/gpu/upload?pod=${podName}`,
                ACCEPT_EULA: "Y",
                PRIVACY_CONSENT: "Y",
                NVIDIA_DRIVER_CAPABILITIES: "all",
            }, new Date(createdAt + reserveHours * 3600000));
            const job: Job = {
                id: pod.id, podName, name, task: task.id, iterations, numEnvs, maxMinutes,
                gpu: pod.gpuLabel, costPerHr: pod.costPerHr || price,
                role: owner ? "owner" : "visitor", client, createdAt, endedAt: null,
                phase: "starting", iteration: 0, reward: null, note: null,
            };
            try {
                await writeJobs([job, ...jobs]);
            } catch (error) {
                await terminatePod(pod.id).catch(() => undefined);
                throw error;
            }
            return job;
        } catch (error) {
            if (error instanceof HttpError && error.message === "supply") continue;
            throw error;
        }
    }
    throw new HttpError(409, "The free cards were taken in the meantime. Try again or pick another card.");
}

// ---------------------------------------------------------------------------
// Talking to the job agent inside the pod

export async function agent(job: Job, path: string, init: RequestInit = {}): Promise<Response | null> {
    try {
        const response = await fetch(`https://${job.id}-8000.proxy.runpod.net${path}`, {
            ...init,
            headers: { ...(init.headers ?? {}), "x-job-token": jobToken(job.podName) },
            signal: AbortSignal.timeout(8000),
        });
        if (response.status === 404 && path === "/status") return null; // proxy: agent not up yet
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

export function mayControl(job: Job, req: VercelRequest): boolean {
    return isOwner(req) || job.client === clientHash(req);
}
