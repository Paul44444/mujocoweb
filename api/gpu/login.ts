import type { VercelRequest, VercelResponse } from "@vercel/node";
import { HttpError, login, send } from "../_gpu.js";

export default function handler(req: VercelRequest, res: VercelResponse) {
    return send(res, async () => {
        if (req.method !== "POST") throw new HttpError(405, "Use POST.");
        return { token: await login(req) };
    });
}
