import Anthropic from "@anthropic-ai/sdk";
import type { VercelRequest, VercelResponse } from "@vercel/node";

// The simulation copilot, run as Vercel functions so it works without the GPU PC.
// Claude answers by default. GPT and OpenAI moderation are added only when the
// project also has OPENAI_API_KEY. The leading underscore keeps this file from
// becoming a function of its own.

export type ModelInfo = { id: string; label: string; hint: string; provider: "anthropic" | "openai" };

export const MODELS: ModelInfo[] = [
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", hint: "Newest and most capable, slower", provider: "anthropic" },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "Very capable, slower", provider: "anthropic" },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", hint: "Fast and capable", provider: "anthropic" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", hint: "Fastest, lightest", provider: "anthropic" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 mini", hint: "Small OpenAI model", provider: "openai" },
];
export const DEFAULT_MODEL = "claude-opus-5-5";
const OPENAI_FALLBACK = "gpt-5.4-mini";
// Server-side refusal fallback ("default" routing) exists for these Claude models only.
const SERVER_FALLBACK_MODELS = new Set(["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-5"]);

const LOCAL_BLOCK_PATTERN = /(?:child|minor|kind|minderj[aä]hrig).{0,40}(?:sexual|porn|nackt|nude|missbrauch|abuse)/i;

export class HttpError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

/** Claude cannot be used (no key, key revoked, no credit): GPT may answer instead. */
class ClaudeUnavailable extends Error {}

export function isAvailable(model: ModelInfo): boolean {
    return Boolean(model.provider === "anthropic" ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY);
}

export function resolveModel(requested: unknown): ModelInfo {
    const id = typeof requested === "string" && requested ? requested : DEFAULT_MODEL;
    const model = MODELS.find((candidate) => candidate.id === id);
    if (!model) throw new HttpError(400, "Unknown AI model.");
    return model;
}

// ---------------------------------------------------------------------------
// Limits. Serverless instances do not share memory, so these are best-effort;
// the hard cap on spending is the monthly limit set in the Anthropic Console.

const HOUR = 60 * 60 * 1000;
const PER_CLIENT_LIMIT = 12; // requests per client and hour
const DAILY_LIMIT = Number(process.env.PUBLIC_AI_DAILY_REQUEST_LIMIT ?? 40);
const perClient = new Map<string, number[]>();
let day = "";
let dayCount = 0;

export function claimRequest(req: VercelRequest): { day_remaining: number } {
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    const client = forwarded || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const recent = (perClient.get(client) ?? []).filter((time) => time > now - HOUR);
    if (recent.length >= PER_CLIENT_LIMIT) throw new HttpError(429, "AI assistant limit reached. Please try again later.");
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) {
        day = today;
        dayCount = 0;
    }
    if (dayCount >= DAILY_LIMIT) throw new HttpError(429, "The public AI assistant has reached its daily usage limit. Please return tomorrow.");
    recent.push(now);
    perClient.set(client, recent);
    dayCount += 1;
    if (perClient.size > 5000) perClient.clear();
    return { day_remaining: DAILY_LIMIT - dayCount };
}

// ---------------------------------------------------------------------------
// Safety checks

async function openaiJson(path: string, payload: object): Promise<Record<string, unknown>> {
    const response = await fetch(`https://api.openai.com/v1/${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`OpenAI request failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
    return (await response.json()) as Record<string, unknown>;
}

/** Local pattern always; OpenAI moderation when that key is configured. Claude also runs its own safety checks. */
export async function checkSafe(text: string, status: number, message: string): Promise<void> {
    if (LOCAL_BLOCK_PATTERN.test(text)) throw new HttpError(status, message);
    if (!process.env.OPENAI_API_KEY) return;
    const result = await openaiJson("moderations", { model: "omni-moderation-latest", input: text });
    const results = result.results as { flagged?: boolean }[] | undefined;
    if (results?.[0]?.flagged) throw new HttpError(status, message);
}

export function blockedLocally(text: string): boolean {
    return LOCAL_BLOCK_PATTERN.test(text);
}

// ---------------------------------------------------------------------------
// Model calls

let client: Anthropic | null = null;

type Conversation = { role: "user" | "assistant"; content: string }[];
type AskOptions = { system: string; messages: Conversation; maxTokens: number; effort: "low" | "medium" | "high"; schema?: Record<string, unknown> };

async function askClaude(model: string, options: AskOptions): Promise<string> {
    if (!process.env.ANTHROPIC_API_KEY) throw new ClaudeUnavailable("ANTHROPIC_API_KEY is not set.");
    client ??= new Anthropic();
    // The conversation must start with a user turn.
    const messages = [...options.messages];
    while (messages.length && messages[0].role !== "user") messages.shift();
    const serverFallback = SERVER_FALLBACK_MODELS.has(model);
    let response: Anthropic.Beta.BetaMessage;
    try {
        response = await client.beta.messages.create({
            model,
            max_tokens: options.maxTokens,
            system: options.system,
            messages,
            output_config: {
                effort: options.effort,
                ...(options.schema ? { format: { type: "json_schema" as const, schema: claudeSchema(options.schema) } } : {}),
            },
            // Should a safety check decline, a related model answers instead of nobody.
            ...(serverFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
        });
    } catch (error) {
        if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
            throw new ClaudeUnavailable(`Claude rejected the API key (${error.status}).`);
        }
        if (error instanceof Anthropic.BadRequestError && /credit balance|billing/i.test(error.message)) {
            throw new ClaudeUnavailable("The Anthropic account has no credit left.");
        }
        if (error instanceof Anthropic.RateLimitError) throw new Error("Claude is rate-limited right now.");
        if (error instanceof Anthropic.APIError) throw new Error(`Claude request failed (${error.status}): ${error.message.slice(0, 400)}`);
        throw error;
    }
    console.log(`Claude ${response.model}: in=${response.usage.input_tokens} out=${response.usage.output_tokens} stop=${response.stop_reason}`);
    if (response.stop_reason === "refusal") throw new HttpError(400, "The model declined this request.");
    let text = response.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n")
        .trim();
    if (!text) throw new Error(`Claude returned no visible text (stop=${response.stop_reason}).`);
    if (response.stop_reason === "max_tokens" && !options.schema) text += "\n\n[Answer cut off at the length limit.]";
    return text;
}

async function askOpenAI(options: AskOptions): Promise<string> {
    if (!process.env.OPENAI_API_KEY) throw new HttpError(503, "GPT is not configured for this website.");
    const result = await openaiJson("responses", {
        model: OPENAI_FALLBACK,
        store: false,
        max_output_tokens: options.schema ? 2_400 : 1_200,
        reasoning: { effort: "low" },
        instructions: options.system,
        input: options.messages,
        ...(options.schema ? { text: { format: { type: "json_schema", name: "robotics_scene", strict: true, schema: options.schema } } } : {}),
    });
    if (typeof result.output_text === "string" && result.output_text.trim()) return result.output_text.trim();
    const chunks: string[] = [];
    for (const item of (result.output as { content?: { type?: string; text?: string }[] }[] | undefined) ?? []) {
        for (const content of item.content ?? []) if (content.type === "output_text" && content.text) chunks.push(content.text);
    }
    const text = chunks.join("\n").trim();
    if (!text) throw new Error("GPT returned an empty response.");
    return text;
}

/** Ask the chosen model; if Claude is unavailable and GPT is configured, GPT answers and says so. */
export async function ask(model: ModelInfo, options: AskOptions): Promise<{ text: string; model: string; note: string | null }> {
    if (model.provider === "openai") return { text: await askOpenAI(options), model: model.id, note: null };
    try {
        return { text: await askClaude(model.id, options), model: model.id, note: null };
    } catch (error) {
        if (!(error instanceof ClaudeUnavailable)) throw error;
        console.error(`Claude unavailable: ${error.message}`);
        if (!process.env.OPENAI_API_KEY) {
            const reason = /credit/.test(error.message) ? "the website's Anthropic credit is used up. It works again as soon as the owner tops it up"
                : /API key|API_KEY/.test(error.message) ? "the website's Anthropic key is missing or no longer valid" : "Claude cannot be reached";
            throw new HttpError(503, `${model.label} cannot answer: ${reason}.`);
        }
        return {
            text: await askOpenAI(options),
            model: OPENAI_FALLBACK,
            note: `${model.label} is not available right now, so GPT-5.4 mini answered.`,
        };
    }
}

/** The schema without the constraints Claude's structured outputs do not accept; results are clamped afterwards. */
function claudeSchema(schema: unknown): Record<string, unknown> {
    const strip = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(strip);
        if (!node || typeof node !== "object") return node;
        const cleaned: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(node)) {
            if (key === "maxLength" || key === "minLength" || key === "maxItems") continue;
            if (key === "minItems" && value !== 0 && value !== 1) continue;
            cleaned[key] = strip(value);
        }
        return cleaned;
    };
    return strip(schema) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// HTTP helpers

export function sendError(res: VercelResponse, error: unknown, fallbackMessage: string): void {
    if (error instanceof HttpError) {
        res.status(error.status).json({ detail: error.message });
        return;
    }
    console.error(fallbackMessage, error);
    res.status(503).json({ detail: fallbackMessage });
}

export function readBody(req: VercelRequest): Record<string, unknown> {
    if (req.method !== "POST") throw new HttpError(405, "Use POST.");
    const body = typeof req.body === "string" ? (JSON.parse(req.body) as unknown) : req.body;
    if (!body || typeof body !== "object") throw new HttpError(400, "Invalid request.");
    return body as Record<string, unknown>;
}

export function text(value: unknown, field: string, min: number, max: number): string {
    if (typeof value !== "string" || value.trim().length < min || value.length > max) {
        throw new HttpError(400, `Invalid ${field}.`);
    }
    return value;
}

export function engineOf(value: unknown): "mujoco" | "isaaclab" {
    return value === "mujoco" ? "mujoco" : "isaaclab";
}
