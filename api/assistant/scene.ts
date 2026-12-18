import type { VercelRequest, VercelResponse } from "@vercel/node";
import { HttpError, ask, blockedLocally, checkSafe, claimRequest, engineOf, readBody, resolveModel, sendError, text } from "../_assistant.js";

const ASSET_TYPES = ["box", "sphere", "cylinder", "hammer", "kuka_allegro"];
const vector = { type: "array", minItems: 3, maxItems: 3, items: { type: "number" } };
const SCENE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["name", "summary", "assets", "warnings"],
    properties: {
        name: { type: "string", maxLength: 48 },
        summary: { type: "string", maxLength: 300 },
        assets: {
            type: "array",
            minItems: 1,
            maxItems: 16,
            items: {
                type: "object",
                additionalProperties: false,
                required: ["id", "asset", "position", "rotation", "scale", "color"],
                properties: {
                    id: { type: "string", maxLength: 48 },
                    asset: { type: "string", enum: ASSET_TYPES },
                    position: vector,
                    rotation: vector,
                    scale: vector,
                    color: vector,
                },
            },
        },
        warnings: { type: "array", maxItems: 4, items: { type: "string", maxLength: 180 } },
    },
};

const INSTRUCTIONS =
    "You design compact robotics simulation scenes from natural-language requests. " +
    "Return only the requested structured scene. Use meaningful unique IDs. Interpret add/keep/replace wording carefully: " +
    "preserve useful current assets when the user says add, and create a fresh scene when they say build, create, or replace. " +
    "Use the user's language for the scene name, summary, and warnings. Colors are RGB values from 0 to 1. " +
    "Never emit executable code, paths, URLs, or assets outside the supplied catalog.";

type Vec3 = [number, number, number];
type SceneAsset = { id: string; asset: string; position: Vec3; rotation: Vec3; scale: Vec3; color: Vec3 };

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

function vec3(value: unknown): Vec3 | null {
    if (!Array.isArray(value) || value.length !== 3) return null;
    const numbers = value.map(Number);
    return numbers.every(Number.isFinite) ? (numbers as Vec3) : null;
}

/** Keep only supported assets and clamp every value into the simulation's safe ranges. */
function cleanScene(scene: Record<string, unknown>, engine: "mujoco" | "isaaclab") {
    const supported = new Set(engine === "isaaclab" ? ["box", "sphere", "cylinder", "kuka_allegro"] : ["box", "sphere", "cylinder", "hammer"]);
    const warnings = (Array.isArray(scene.warnings) ? scene.warnings : []).slice(0, 4).map((value) => String(value).slice(0, 180));
    const usedIds = new Set<string>();
    const assets: SceneAsset[] = [];
    for (const [index, raw] of (Array.isArray(scene.assets) ? scene.assets : []).slice(0, 16).entries()) {
        const item = (raw ?? {}) as Record<string, unknown>;
        const asset = String(item.asset ?? "");
        if (!supported.has(asset)) {
            warnings.push(`${asset || "Unknown asset"} is not available for ${engine} and was omitted.`);
            continue;
        }
        let id = String(item.id ?? `asset-${index + 1}`).replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 48);
        if (!/^[A-Za-z]/.test(id)) id = `asset-${index + 1}`;
        const baseId = id;
        for (let suffix = 2; usedIds.has(id); suffix++) id = `${baseId.slice(0, 44)}-${suffix}`;
        usedIds.add(id);
        let position = vec3(item.position);
        const rotationRaw = vec3(item.rotation);
        let scale = vec3(item.scale);
        const colorRaw = vec3(item.color);
        if (!position || !rotationRaw || !scale || !colorRaw) continue;
        const color = colorRaw.map((value) => clamp(value, 0, 1)) as Vec3;
        const rotation = rotationRaw.map((value) => clamp(value, -180, 180)) as Vec3;
        if (asset === "kuka_allegro") {
            position = [clamp(position[0], -1, 1.25), clamp(position[1], -1, 1), clamp(position[2], 0, 0.5)];
            scale = [1, 1, 1];
            if (!warnings.some((value) => value.includes("Franka"))) {
                warnings.push("The KUKA is added alongside the warm Franka task; replacing the task robot requires a separate task switch.");
            }
        } else if (engine === "isaaclab") {
            position = [clamp(position[0], 0.05, 0.95), clamp(position[1], -0.4, 0.4), clamp(position[2], 0.02, 0.5)];
            scale = scale.map((value) => clamp(value, 0.01, 0.18)) as Vec3;
        } else {
            position = [clamp(position[0], -0.8, 0.8), clamp(position[1], -0.8, 0.8), clamp(position[2], 0.02, 0.5)];
            scale = scale.map((value) => clamp(value, 0.01, 0.18)) as Vec3;
        }
        assets.push({ id, asset, position, rotation, scale, color });
    }
    if (!assets.length) throw new HttpError(503, "The scene proposal did not contain any supported assets.");
    const name = String(scene.name ?? "AI Scene").replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 48) || "AI Scene";
    return {
        name,
        summary: String(scene.summary ?? "AI-generated scene").slice(0, 300),
        assets,
        warnings: warnings.slice(0, 4),
    };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    try {
        const body = readBody(req);
        const model = resolveModel(body.model);
        const prompt = text(body.prompt, "prompt", 3, 2_000);
        const engine = engineOf(body.engine);
        const currentAssets = Array.isArray(body.current_assets) ? body.current_assets.slice(0, 16) : [];
        if (blockedLocally(prompt)) throw new HttpError(400, "This request cannot be processed by the public assistant.");
        const quota = claimRequest(req);
        await checkSafe(prompt, 400, "This request was blocked by the safety check.");

        const catalog =
            engine === "isaaclab"
                ? "box, sphere, cylinder, kuka_allegro. The KUKA asset is a KUKA LBR iiwa arm with an Allegro hand. " +
                  "Place ordinary props on the table around x=0.25..0.8, y=-0.3..0.3 and z near their half-height. " +
                  "Place the KUKA base near x=-0.35, y=0, z=0 with scale [1,1,1]."
                : "box, sphere, cylinder, hammer. Place objects around x=-0.25..0.25, y=-0.25..0.25 and z near their half-height.";
        const input =
            `Engine: ${engine === "isaaclab" ? "NVIDIA Isaac Lab" : "MuJoCo / DAPG"}\nAvailable asset catalog: ${catalog}\n` +
            `Current scene assets: ${JSON.stringify(currentAssets)}\nUser scene request: ${prompt}`;
        const answer = await ask(model, {
            system: INSTRUCTIONS,
            messages: [{ role: "user", content: input }],
            maxTokens: 8_000,
            effort: "low",
            schema: SCENE_SCHEMA,
        });
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(answer.text) as Record<string, unknown>;
        } catch {
            throw new HttpError(503, "The AI could not build this scene right now.");
        }
        const scene = cleanScene(parsed, engine);
        await checkSafe([scene.name, scene.summary, ...scene.warnings].join("\n"), 502, "The generated scene was withheld by the safety check.");
        res.status(200).json({ scene, model: answer.model, note: answer.note, quota });
    } catch (error) {
        sendError(res, error, "The AI could not build this scene right now.");
    }
}
