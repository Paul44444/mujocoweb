import type { VercelRequest, VercelResponse } from "@vercel/node";
import { del, put } from "@vercel/blob";
import { CHECKPOINT_NAME, HttpError, MAX_SAVED_PER_JOB, checkpointNumber, checkpointPath, imitationPath, keepPath, metricsPath, readStore, savedCheckpoints, validJobToken } from "../_gpu.js";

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

/** Long runs keep an even spread of checkpoints with the first and the newest one, plus every one the user asked for. */
async function thinOut(jobId: string): Promise<void> {
    const saved = (await savedCheckpoints(jobId)).filter((item) => !item.kept).map((item) => ({ name: item.name, n: checkpointNumber(item.name) }));
    while (saved.length > MAX_SAVED_PER_JOB) {
        let drop = 1;
        for (let index = 1; index < saved.length - 1; index++) {
            if (saved[index + 1].n - saved[index - 1].n < saved[drop + 1].n - saved[drop - 1].n) drop = index;
        }
        await del(checkpointPath(jobId, saved[drop].name));
        saved.splice(drop, 1);
    }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    try {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        const podName = String(req.query.pod ?? "");
        const name = String(req.query.name ?? "");
        if (!/^mjw-job-[0-9a-f]{12}$/.test(podName) || (name !== "metrics.json" && name !== "imitation.json" && !CHECKPOINT_NAME.test(name))) throw new HttpError(400, "Invalid pod or file name.");
        if (!validJobToken(podName, String(req.headers["x-job-token"] ?? ""))) throw new HttpError(401, "Unauthorized.");
        // A rented GPU runs several trainings; the agent names the run it uploads for.
        const run = String(req.query.run ?? "");
        const jobs = (await readStore()).jobs.filter((item) => item.podName === podName);
        const job = run ? jobs.find((item) => item.id === run) : jobs.find((item) => !item.session);
        if (!job) throw new HttpError(404, "Unknown job.");
        const body = await readBody(req);
        if (name === "metrics.json") {
            const metrics = JSON.parse(body.toString()) as unknown;
            if (!Array.isArray(metrics)) throw new HttpError(400, "Bad metrics.");
            await put(metricsPath(job.id), JSON.stringify(metrics), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
            res.status(200).json({ ok: true });
            return;
        }
        if (name === "imitation.json") {
            await put(imitationPath(job.id), JSON.stringify(JSON.parse(body.toString())), { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json" });
            res.status(200).json({ ok: true });
            return;
        }
        if (body.length < 16) throw new HttpError(400, "Empty checkpoint.");
        // GPUs rented before the agent chose for itself send every checkpoint in order and fall behind a fast
        // training: old ones right next to a stored one are acknowledged unstored, so it catches up.
        const spacing = job.iterations / MAX_SAVED_PER_JOB;
        const n = checkpointNumber(name);
        const keep = req.query.keep === "1";
        if (!keep && !job.startsFrom && n < job.iteration - 2 * spacing && (await savedCheckpoints(job.id)).some((item) => Math.abs(checkpointNumber(item.name) - n) < spacing)) {
            res.status(200).json({ ok: true });
            return;
        }
        await put(checkpointPath(job.id, name), body, {
            access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/octet-stream",
        });
        if (keep) await put(keepPath(job.id, name), "requested", { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "text/plain" });
        await thinOut(job.id);
        res.status(200).json({ ok: true });
    } catch (error) {
        res.status(error instanceof HttpError ? error.status : 500).json({ detail: error instanceof Error ? error.message : "failed" });
    }
}
