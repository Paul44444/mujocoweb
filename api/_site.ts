import type { VercelRequest } from "@vercel/node";
import { HttpError, PUBLIC_URL } from "./_gpu.js";

/** Whether the browser has entered the website's password. The simulation PC knows that, so it is asked. */
export async function requirePassword(req: VercelRequest): Promise<void> {
    const authorization = String(req.headers.authorization ?? "");
    if (!/^Bearer [A-Za-z0-9_-]{20,200}$/.test(authorization)) throw new HttpError(401, "Please enter the website's password.");
    let known: boolean;
    try {
        const { url } = await (await fetch(`${PUBLIC_URL}/backend.json`, { cache: "no-store", signal: AbortSignal.timeout(8000) })).json() as { url: string };
        const response = await fetch(`${url}/api/builder/status`, { headers: { Authorization: authorization }, signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error(String(response.status));
        known = (await response.json() as { signed_in: boolean }).signed_in === true;
    } catch {
        throw new HttpError(503, "The simulation PC does not answer right now. Please try again in a minute.");
    }
    if (!known) throw new HttpError(401, "Please enter the website's password.");
}
