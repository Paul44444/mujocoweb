import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FINAL_PHASES, HttpError, agent, findJob, isOwner, mayControl, publicJob, readJobs, send, terminatePod, writeJobs } from "../_gpu.js";

// mode "stop": end the training, keep the pod a few minutes for its results.
// mode "terminate": free the GPU immediately (results that were not downloaded are lost).
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        const jobs = await readJobs();
        const job = findJob(jobs, req.body?.id);
        if (!mayControl(job, req)) throw new HttpError(403, "Only the owner or whoever started this job can stop it.");
        if (job.endedAt) return { job: publicJob(job, isOwner(req), req) };
        const mode = req.body?.mode === "stop" ? "stop" : "terminate";
        const response = mode === "stop" ? await agent(job, "/cancel", { method: "POST" }) : null;
        if (mode === "terminate" || !response?.ok) {
            await terminatePod(job.id);
            job.endedAt = Date.now();
            if (!FINAL_PHASES.has(job.phase)) job.phase = "cancelled";
        } else {
            job.note = "Stopped on request; the GPU is released a few minutes later.";
        }
        await writeJobs(jobs);
        return { job: publicJob(job, isOwner(req), req) };
    });
}
