import type { VercelRequest, VercelResponse } from "@vercel/node";
import { get } from "@vercel/blob";
import { CHECKPOINT_NAME, HttpError, agent, checkpointPath, findJob, readStore } from "../_gpu.js";

// POST {id}: the running training saves a checkpoint now.
// GET: download a checkpoint: from the saved copy if there is one, otherwise straight from the running pod.
export default async function handler(req: VercelRequest, res: VercelResponse) {
    try {
        if (req.method === "POST") {
            const job = findJob((await readStore()).jobs, req.body?.id);
            if (job.endedAt) throw new HttpError(409, "This training has already ended.");
            const response = await agent(job, `/checkpoint?run=${encodeURIComponent(job.id)}`, { method: "POST" });
            if (response?.status === 404) throw new HttpError(409, "This GPU was rented before checkpoints on request existed. Give it back and rent it again to use the button.");
            if (response?.status === 409) throw new HttpError(409, "This run is not training right now.");
            if (!response?.ok) throw new HttpError(502, "The rented GPU did not answer. Try again.");
            res.status(200).json({ ok: true });
            return;
        }
        const name = String(req.query.name ?? "");
        if (!CHECKPOINT_NAME.test(name)) throw new HttpError(400, "Invalid checkpoint name.");
        const job = findJob((await readStore()).jobs, req.query.id);
        let data: Buffer | null = null;
        const stored = await get(checkpointPath(job.id, name), { access: "private", useCache: false }).catch(() => null);
        if (stored && stored.statusCode === 200) data = Buffer.from(await new Response(stored.stream).arrayBuffer());
        if (!data) {
            if (job.endedAt) throw new HttpError(410, "This checkpoint was not saved and the pod has ended.");
            const response = await agent(job, `/checkpoints/${name}${job.session ? `?run=${encodeURIComponent(job.id)}` : ""}`);
            if (!response?.ok) throw new HttpError(502, "The pod did not deliver the checkpoint.");
            data = Buffer.from(await response.arrayBuffer());
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="${job.name.replace(/[^A-Za-z0-9_-]+/g, "-")}-${name}"`);
        res.status(200).send(data);
    } catch (error) {
        res.status(error instanceof HttpError ? error.status : 500).json({ detail: error instanceof Error ? error.message : "failed" });
    }
}
