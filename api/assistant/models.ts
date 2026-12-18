import type { VercelRequest, VercelResponse } from "@vercel/node";
import { DEFAULT_MODEL, MODELS, isAvailable } from "../_assistant.js";

export default function handler(_req: VercelRequest, res: VercelResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
        default: DEFAULT_MODEL,
        models: MODELS.map((model) => ({ ...model, available: isAvailable(model) })),
    });
}
