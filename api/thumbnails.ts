import type { VercelRequest, VercelResponse } from "@vercel/node";
import { get, list, put } from "@vercel/blob";
import { HttpError, isOwner } from "./_gpu.js";

// Task thumbnails for the "Environments & tasks" board, kept in private Vercel Blob.
//   GET                → {thumbs: {"engine:task": uploadedAtMs}}
//   GET  ?key=e:t      → the JPEG
//   POST ?key=e:t      → store a JPEG (owner only; the owner's browser captures it
//                        from the live simulation). Visitors cannot upload, so nobody
//                        can put foreign pictures on the site.
export const config = { api: { bodyParser: false } };

const KEY = /^(isaaclab|mujoco):[a-z0-9_-]{1,48}$/;
const MAX_BYTES = 300 * 1024;
const PREFIX = "thumbnails/";
const pathOf = (key: string) => `${PREFIX}${key.replace(":", "/")}.jpg`;

async function readBody(req: VercelRequest): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BYTES) throw new HttpError(413, "Thumbnail too large.");
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    try {
        const key = req.query.key === undefined ? "" : String(req.query.key);
        if (key && !KEY.test(key)) throw new HttpError(400, "Invalid key.");

        if (req.method === "GET" && !key) {
            const result = await list({ prefix: PREFIX, limit: 200 });
            const thumbs: Record<string, number> = {};
            for (const blob of result.blobs) {
                const match = /^thumbnails\/([a-z]+)\/([a-z0-9_-]+)\.jpg$/.exec(blob.pathname);
                if (match) thumbs[`${match[1]}:${match[2]}`] = new Date(blob.uploadedAt).getTime();
            }
            res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=120");
            res.status(200).json({ thumbs });
            return;
        }

        if (req.method === "GET") {
            const stored = await get(pathOf(key), { access: "private", useCache: false }).catch(() => null);
            if (!stored || stored.statusCode !== 200) throw new HttpError(404, "No thumbnail yet.");
            const data = Buffer.from(await new Response(stored.stream).arrayBuffer());
            res.setHeader("Content-Type", "image/jpeg");
            // The page asks with ?v=<uploadedAt>, so a new picture gets a new URL.
            res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=604800, immutable");
            res.status(200).send(data);
            return;
        }

        if (req.method === "POST") {
            if (!key) throw new HttpError(400, "Missing key.");
            if (!isOwner(req)) throw new HttpError(401, "Only the owner can save thumbnails.");
            const body = await readBody(req);
            if (body.length < 500 || body[0] !== 0xff || body[1] !== 0xd8 || body[2] !== 0xff) throw new HttpError(400, "Send a JPEG image.");
            await put(pathOf(key), body, { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "image/jpeg" });
            res.status(200).json({ ok: true, key, uploadedAt: Date.now() });
            return;
        }

        throw new HttpError(405, "Use GET or POST.");
    } catch (error) {
        res.status(error instanceof HttpError ? error.status : 500).json({ detail: error instanceof Error ? error.message : "failed" });
    }
}
