import { get, put } from "@vercel/blob";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FINAL_PHASES, LIMITS, agent, dispatch, findJob, imitationPath, metricsPath, publicJob, readStore, savedCheckpoints, send, terminatePod, writeStore } from "../_gpu.js";

type AgentStatus = {
    phase: string; finished_at: number | null; reason: string | null; terminate_error?: string | null;
    started_at: number; deadline: number; now: number; iterations: number;
    status: { status?: string; iteration?: number; error?: string; phase?: string };
    metrics: { iteration: number; reward_mean: number; seconds: number; fps: number; vf_error_after?: number }[];
    checkpoints: string[]; gpu: Record<string, unknown>; log_tail: string[]; self_terminate?: boolean;
    imitation?: unknown; // curve and results of learning from demonstrations
    uploaded?: string[]; uploads_left?: number; session?: { current: string | null; queue: string[] };
};

// One job in detail, with live progress from the agent inside the pod.
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        const store = await readStore();
        const job = findJob(store.jobs, req.query.id);
        let live: AgentStatus | null = null;
        let dirty = false;
        const range = ["from", "to"].map((key) => (req.query[key] === undefined ? "" : `&${key}=${Math.max(0, Math.round(Number(req.query[key]) || 0))}`)).join("");
        if (!job.endedAt) {
            const session = job.session ? store.sessions.find((item) => item.id === job.session) : undefined;
            if (session && !job.dispatched) dirty = await dispatch(store, session);
            const response = await agent(job, job.session ? `/status?run=${encodeURIComponent(job.id)}${range}` : "/status");
            if (response?.ok) live = await response.json() as AgentStatus;
            if (live) {
                const before = `${job.phase}:${job.iteration}`;
                job.phase = live.phase === "training" && live.status.phase === "behavior_cloning" ? "training" : live.phase;
                const last = range ? undefined : live.metrics.at(-1); // a zoomed part says nothing about progress
                const step = Math.max(5, Math.round(job.iterations / 10));
                if (last && (last.iteration - job.iteration >= step || FINAL_PHASES.has(job.phase) || job.iteration === 0)) {
                    job.iteration = last.iteration;
                    job.reward = last.reward_mean;
                }
                if (live.status.error) job.note = live.status.error.slice(0, 300);
                if (job.session) {
                    // A finished run ends here; its GPU stays rented for the next one.
                    if (FINAL_PHASES.has(job.phase)) job.endedAt = live.finished_at ? live.finished_at * 1000 : Date.now();
                } else if (FINAL_PHASES.has(live.phase) && live.finished_at && live.now > live.finished_at + LIMITS.lingerSeconds + 30 && live.terminate_error) {
                    // Older single-run pods free their own GPU after the linger time; if they cannot, the website does.
                    await terminatePod(job.id).catch(() => undefined);
                    job.endedAt = Date.now();
                }
                if (`${job.phase}:${job.iteration}` !== before || job.endedAt) dirty = true;
            }
        }
        // What a queued run is waiting for: the run before it, still training or saving its checkpoints.
        let ahead = null;
        const before = live?.phase === "queued" ? live.session?.current : null;
        if (before && before !== job.id) {
            const response = await agent(job, `/status?run=${encodeURIComponent(before)}`);
            if (response?.ok) {
                const run = await response.json() as AgentStatus;
                ahead = {
                    name: store.jobs.find((item) => item.id === before)?.name ?? "the previous run",
                    startedAt: run.started_at, finishedAt: run.finished_at, deadline: run.deadline, now: run.now,
                    iteration: run.metrics.at(-1)?.iteration ?? 0, iterations: run.iterations,
                    // Agents rented before they counted for themselves send every checkpoint.
                    uploadsLeft: run.uploads_left ?? Math.max(0, run.checkpoints.length - (run.uploaded?.length ?? 0)),
                    runsBetween: Math.max(0, live?.session?.queue.indexOf(job.id) ?? 0),
                };
            }
        }
        if (dirty) await writeStore(store);
        const saved = await savedCheckpoints(job.id);
        // The curve outlives the GPU: the agent stores it at the end of a run. Runs of older
        // agents are read from their GPU while it is still rented, and stored then.
        let metrics = live?.metrics ?? [];
        if (job.endedAt && !live) {
            const stored = await get(metricsPath(job.id), { access: "private" }).catch(() => null);
            if (stored && stored.statusCode === 200) metrics = JSON.parse(await new Response(stored.stream).text()) as AgentStatus["metrics"];
            else if (job.session && store.sessions.some((item) => item.id === job.session && !item.endedAt)) {
                const response = await agent(job, `/status?run=${encodeURIComponent(job.id)}`);
                if (response?.ok) metrics = (await response.json() as AgentStatus).metrics;
                if (metrics.length) await put(metricsPath(job.id), JSON.stringify(metrics), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
            }
        }
        let imitation = live?.imitation ?? null;
        if (!live && job.startsFrom?.demoIds.length) {
            const stored = await get(imitationPath(job.id), { access: "private" }).catch(() => null);
            if (stored && stored.statusCode === 200) imitation = JSON.parse(await new Response(stored.stream).text());
        }
        return { job: publicJob(job), live, ahead, saved, metrics, imitation };
    });
}
