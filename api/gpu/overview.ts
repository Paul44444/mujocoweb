import type { VercelRequest, VercelResponse } from "@vercel/node";
import { LIMITS, dispatch, gpuOffers, monthSpending, publicJob, publicSession, readStore, reconcile, rentedBy, send, setupSeconds, writeStore } from "../_gpu.js";

// Everything the training panel shows: cards and prices, limits, budget, rented GPUs, jobs.
// `ping=1` comes from an open, visible page of whoever rented a GPU and keeps it on;
// `lite=1` skips the GPU catalog (the page's keep-alive heartbeat).
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        const lite = req.query.lite === "1";
        const [offers, stored] = await Promise.all([lite ? Promise.resolve([]) : gpuOffers().catch(() => []), readStore()]);
        const { store, changed, account } = await reconcile(stored);
        let dirty = changed;
        const ping = req.query.ping === "1";
        await Promise.all(store.sessions.filter((session) => !session.endedAt).map(async (session) => {
            if (await dispatch(store, session, ping && rentedBy(session, req))) dirty = true;
        }));
        if (dirty) await writeStore(store);
        const spending = monthSpending(store);
        return {
            limits: LIMITS,
            setupSeconds: setupSeconds(store),
            gpus: offers,
            budget: { spent: spending.total, remaining: Math.max(0, LIMITS.monthlyBudget - spending.total) },
            account: { spendPerHour: account.spendPerHour },
            sessions: store.sessions.filter((session) => !session.endedAt || session.endedAt > Date.now() - 15 * 60000).map((session) => publicSession(session, store)),
            jobs: store.jobs.map((job) => publicJob(job)),
            configured: Boolean(process.env.RUNPOD_API_KEY),
        };
    });
}
