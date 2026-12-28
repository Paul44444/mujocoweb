import type { VercelRequest, VercelResponse } from "@vercel/node";
import { put } from "@vercel/blob";
import { CHECKPOINT_NAME, HttpError, MAX_SAVED_PER_JOB, checkpointPath, readStore, savedCheckpoints, validJobToken } from "../_gpu.js";

// The pod sends each finished checkpoint here, signed with its own job token,
// so results survive after the GPU is freed. Raw bytes, at most 4 MB.
export const config = { api: { bodyParser: false } };

const MAX_BYTES = 4 * 1024 * 1024;

async function readBody(req: VercelRequest): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BYTES) throw new HttpError(413, "Checkpoint too large.");
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    try {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        const podName = String(req.query.pod ?? "");
        const name = String(req.query.name ?? "");
        if (!/^mjw-job-[0-9a-f]{12}$/.test(podName) || !CHECKPOINT_NAME.test(name)) throw new HttpError(400, "Invalid pod or file name.");
        if (!validJobToken(podName, String(req.headers["x-job-token"] ?? ""))) throw new HttpError(401, "Unauthorized.");
        // A rented GPU runs several trainings; the agent names the run it uploads for.
        const run = String(req.query.run ?? "");
        const jobs = (await readStore()).jobs.filter((item) => item.podName === podName);
        const job = run ? jobs.find((item) => item.id === run) : jobs.find((item) => !item.session);
        if (!job) throw new HttpError(404, "Unknown job.");
        const saved = await savedCheckpoints(job.id);
        if (!saved.some((item) => item.name === name) && saved.length >= MAX_SAVED_PER_JOB) throw new HttpError(429, "Enough checkpoints saved for this job.");
        const body = await readBody(req);
        if (body.length < 16) throw new HttpError(400, "Empty checkpoint.");
        await put(checkpointPath(job.id, name), body, {
            access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/octet-stream",
        });
        res.status(200).json({ ok: true });
    } catch (error) {
        res.status(error instanceof HttpError ? error.status : 500).json({ detail: error instanceof Error ? error.message : "failed" });
    }
}
