import type { VercelRequest, VercelResponse } from "@vercel/node";
import { LIMITS, TASKS, dispatch, gpuOffers, isOwner, mayControl, monthSpending, publicJob, publicSession, readStore, reconcile, send, writeStore } from "../_gpu.js";

// Everything the training panel shows: cards and prices, limits, budget, rented GPUs, jobs.
// `ping=1` comes from an open, visible page of whoever rented a GPU and keeps it on;
// `lite=1` skips the GPU catalog (the page's keep-alive heartbeat).
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        const owner = isOwner(req);
        const lite = req.query.lite === "1";
        const [offers, stored] = await Promise.all([lite ? Promise.resolve([]) : gpuOffers(owner).catch(() => []), readStore()]);
        const { store, changed, account } = await reconcile(stored);
        let dirty = changed;
        const ping = req.query.ping === "1";
        await Promise.all(store.sessions.filter((session) => !session.endedAt).map(async (session) => {
            if (await dispatch(store, session, ping && mayControl(session, req))) dirty = true;
        }));
        if (dirty) await writeStore(store);
        const spending = monthSpending(store);
        const rules = owner ? LIMITS.owner : LIMITS.visitor;
        return {
            role: owner ? "owner" : "visitor",
            limits: { ...rules, monthlyBudget: LIMITS.monthlyBudget, visitorBudget: LIMITS.visitorBudget, setupMinutes: LIMITS.setupMinutes, autoMaxPrice: LIMITS.maxPricePerHour, maxPrice: owner ? LIMITS.ownerMaxPricePerHour : LIMITS.maxPricePerHour },
            tasks: TASKS,
            gpus: offers,
            budget: { spent: spending.total, visitors: spending.visitors, remaining: Math.max(0, LIMITS.monthlyBudget - spending.total) },
            account: owner ? account : { spendPerHour: account.spendPerHour },
            sessions: store.sessions.filter((session) => !session.endedAt || session.endedAt > Date.now() - 15 * 60000).map((session) => publicSession(session, store, owner, req)),
            jobs: store.jobs.map((job) => publicJob(job, owner, req)),
            configured: Boolean(process.env.GPU_OWNER_PASSWORD),
        };
    });
}
