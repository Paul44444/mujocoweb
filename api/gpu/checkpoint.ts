import type { VercelRequest, VercelResponse } from "@vercel/node";
import { HttpError, agent, findJob, readJobs } from "../_gpu.js";

// Download a checkpoint straight from the running pod.
export default async function handler(req: VercelRequest, res: VercelResponse) {
    try {
        const name = String(req.query.name ?? "");
        if (!/^model_\d+\.pt$/.test(name)) throw new HttpError(400, "Invalid checkpoint name.");
        const job = findJob(await readJobs(), req.query.id);
        if (job.endedAt) throw new HttpError(410, "The pod has ended; its files are gone.");
        const response = await agent(job, `/checkpoints/${name}`);
        if (!response?.ok) throw new HttpError(502, "The pod did not deliver the checkpoint.");
        const data = Buffer.from(await response.arrayBuffer());
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Content-Disposition", `attachment; filename="${job.name.replace(/[^A-Za-z0-9_-]+/g, "-")}-${name}"`);
        res.status(200).send(data);
    } catch (error) {
        res.status(error instanceof HttpError ? error.status : 500).json({ detail: error instanceof Error ? error.message : "failed" });
    }
}
