import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FINAL_PHASES, LIMITS, agent, findJob, isOwner, publicJob, readJobs, savedCheckpoints, send, terminatePod, writeJobs } from "../_gpu.js";

type AgentStatus = {
    phase: string; finished_at: number | null; reason: string | null; terminate_error: string | null;
    started_at: number; deadline: number; now: number; iterations: number;
    status: { status?: string; iteration?: number; error?: string; phase?: string };
    metrics: { iteration: number; reward_mean: number; seconds: number; fps: number }[];
    checkpoints: string[]; gpu: Record<string, unknown>; log_tail: string[]; self_terminate: boolean;
};

// One job in detail, with live progress from the agent inside the pod.
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        const jobs = await readJobs();
        const job = findJob(jobs, req.query.id);
        let live: AgentStatus | null = null;
        if (!job.endedAt) {
            const response = await agent(job, "/status");
            if (response?.ok) live = await response.json() as AgentStatus;
            if (live) {
                const before = `${job.phase}:${job.iteration}`;
                job.phase = live.phase === "training" && live.status.phase === "behavior_cloning" ? "training" : live.phase;
                const last = live.metrics.at(-1);
                const step = Math.max(5, Math.round(job.iterations / 10));
                if (last && (last.iteration - job.iteration >= step || FINAL_PHASES.has(job.phase) || job.iteration === 0)) {
                    job.iteration = last.iteration;
                    job.reward = last.reward_mean;
                }
                if (live.status.error) job.note = live.status.error.slice(0, 300);
                // The agent frees its own GPU after the linger time; if it cannot, the website does.
                if (FINAL_PHASES.has(live.phase) && live.finished_at && live.now > live.finished_at + LIMITS.lingerSeconds + 30 && live.terminate_error) {
                    await terminatePod(job.id).catch(() => undefined);
                    job.endedAt = Date.now();
                }
                if (`${job.phase}:${job.iteration}` !== before || job.endedAt) await writeJobs(jobs);
            }
        }
        const saved = await savedCheckpoints(job.id);
        return { job: publicJob(job, isOwner(req), req), live, saved };
    });
}
