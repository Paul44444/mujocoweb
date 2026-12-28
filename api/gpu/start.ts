import type { VercelRequest, VercelResponse } from "@vercel/node";
import { HttpError, createJob, createSession, isOwner, publicJob, publicSession, readStore, reconcile, send, writeStore } from "../_gpu.js";

// {rent: true, gpu}: rent a GPU that stays on for trainings.
// {task, ..., session}: queue a training on a rented GPU; without `session` one is rented first.
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        const { store } = await reconcile(await readStore());
        const owner = isOwner(req);
        if (req.body?.rent) {
            const session = await createSession(req, store);
            await writeStore(store);
            return { session: publicSession(session, store, owner, req) };
        }
        const job = await createJob(req, store);
        await writeStore(store);
        const session = store.sessions.find((item) => item.id === job.session);
        return { job: publicJob(job, owner, req), session: session ? publicSession(session, store, owner, req) : null };
    });
}
