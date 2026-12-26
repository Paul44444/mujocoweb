import type { VercelRequest, VercelResponse } from "@vercel/node";
import { LIMITS, TASKS, gpuOffers, isOwner, monthSpending, publicJob, readJobs, reconcile, send, writeJobs } from "../_gpu.js";

// Everything the Cloud GPU panel shows: cards and prices, limits, budget, jobs.
export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        const owner = isOwner(req);
        const [offers, stored] = await Promise.all([gpuOffers(owner).catch(() => []), readJobs()]);
        const { jobs, changed, account } = await reconcile(stored);
        if (changed) await writeJobs(jobs);
        const spending = monthSpending(jobs);
        return {
            role: owner ? "owner" : "visitor",
            limits: { ...(owner ? LIMITS.owner : LIMITS.visitor), monthlyBudget: LIMITS.monthlyBudget, visitorBudget: LIMITS.visitorBudget, setupMinutes: LIMITS.setupMinutes, autoMaxPrice: LIMITS.maxPricePerHour, maxPrice: owner ? LIMITS.ownerMaxPricePerHour : LIMITS.maxPricePerHour },
            tasks: TASKS,
            gpus: offers,
            budget: { spent: spending.total, visitors: spending.visitors, remaining: Math.max(0, LIMITS.monthlyBudget - spending.total) },
            account: owner ? account : { spendPerHour: account.spendPerHour },
            jobs: jobs.map((job) => publicJob(job, owner, req)),
            configured: Boolean(process.env.GPU_OWNER_PASSWORD),
        };
    });
}
