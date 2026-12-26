import type { VercelRequest, VercelResponse } from "@vercel/node";
import { HttpError, createJob, isOwner, publicJob, send } from "../_gpu.js";

export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        const job = await createJob(req);
        return { job: publicJob(job, isOwner(req), req) };
    });
}
