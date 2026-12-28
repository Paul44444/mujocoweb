import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FINAL_PHASES, HttpError, agent, endSession, findJob, isOwner, mayControl, publicJob, readStore, send, terminatePod, writeStore } from "../_gpu.js";

// {session}: give a rented GPU back (its last checkpoints are saved first).
// {id, mode "stop"}: end one training; a rented GPU stays on for the next one.
// {id, mode "terminate"}: older single-run pods only — free the GPU immediately.
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        const store = await readStore();
        if (typeof req.body?.session === "string") {
            const session = store.sessions.find((item) => item.id === req.body.session);
            if (!session) throw new HttpError(404, "Rented GPU not found.");
            if (!mayControl(session, req)) throw new HttpError(403, "Only the owner or whoever rented this GPU can end it.");
            if (!session.endedAt) {
                await endSession(session);
                await writeStore(store);
            }
            return { ok: true };
        }
        const job = findJob(store.jobs, req.body?.id);
        if (!mayControl(job, req)) throw new HttpError(403, "Only the owner or whoever started this job can stop it.");
        if (job.endedAt) return { job: publicJob(job, isOwner(req), req) };
        if (job.session) {
            const response = job.dispatched ? await agent(job, `/cancel?run=${encodeURIComponent(job.id)}`, { method: "POST" }) : null;
            if (!job.dispatched || job.phase === "queued") {
                job.phase = "cancelled";
                job.endedAt = Date.now();
            } else if (!response?.ok) {
                throw new HttpError(502, "The rented GPU did not answer. Try again, or end the GPU in the RunPod units list.");
            } else {
                job.note = "Stopped on request.";
            }
        } else {
            const mode = req.body?.mode === "stop" ? "stop" : "terminate";
            const response = mode === "stop" ? await agent(job, "/cancel", { method: "POST" }) : null;
            if (mode === "terminate" || !response?.ok) {
                await terminatePod(job.id);
                job.endedAt = Date.now();
                if (!FINAL_PHASES.has(job.phase)) job.phase = "cancelled";
            } else {
                job.note = "Stopped on request; the GPU is released a few minutes later.";
            }
        }
        await writeStore(store);
        return { job: publicJob(job, isOwner(req), req) };
    });
}
