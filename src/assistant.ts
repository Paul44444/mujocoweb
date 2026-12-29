// The assistant: a Claude agent on the simulation PC that can do on this website what a person can,
// and, after the owner has signed in once in this browser, also build environments and change code.
// It works on the PC, so a conversation goes on while this page is closed.

import { markdown } from "./markdown";
import { waitMeter } from "./waitmeter";

type AssistantEvent = {
    n: number;
    type: "user" | "text" | "thinking" | "tool" | "tool_result" | "snapshot" | "note" | "error" | "done" | "status" | "usage";
    text?: string;
    tool?: string;
    detail?: string;
    error?: boolean;
    created?: {folder: string; commit: string}[];
};
type Activity = {title: string; reason: string; since: number; seconds: number | null; detail: string};
type BrowserCall = {id: string; action: string; args: Record<string, unknown>};
type Update = {
    running: boolean; cost: number; model: string | null; now: number; live: string; activity: Activity | null; sign_in: boolean;
    events: AssistantEvent[]; browser: BrowserCall | null;
};
type Status = {configured: boolean; setup_open: boolean; signed_in: boolean; claude_ready: boolean};
type Conversation = {id: string; title: string; cost?: number; running?: boolean};
type Snapshot = {folder: string; commit: string; time: number; label: string};
type Model = {id: string; label: string; hint: string};

export type AssistantOptions = {
    root: HTMLElement;
    launcher: HTMLElement;
    url: (path: string) => string;
    refreshBackend: () => Promise<void>;
    quickChat: () => void;
    /** What the person has open; goes along with every message. */
    page: () => Record<string, string>;
    /** What the assistant can do on this page; the text is its result. */
    actions: Record<string, (args: Record<string, unknown>) => Promise<string>>;
    screenshot: () => Promise<string | null>;
};

const TOKEN_KEY = "mujocoweb-builder-token";
const SESSION_KEY = "mujocoweb-assistant-conversation";
const OWN_KEY = "mujocoweb-assistant-conversations"; // conversations started in this browser
const MODEL_KEY = "mujocoweb-assistant-model";
const EXAMPLES = [
    "Create a new task where a robot arm stacks two cubes, train it and show me the result",
    "Train the cart-pole for one minute on this PC and play the best checkpoint",
    "Which RunPod GPU is the cheapest right now, and what would one hour of training cost?",
    "Look at the simulation and explain what the robot is doing",
];
const TOOL_NAMES: Record<string, string> = {
    bash: "Run", edit: "Edit", website_api: "Website", start_training: "Train", wait: "Wait", look: "Look", browser: "Page",
    read_code: "Read", restart_backend: "Restart", web_search: "Search",
};
const tab = Math.random().toString(36).slice(2);

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}
function button(className: string, text: string, action: () => void): HTMLButtonElement {
    const node = element("button", className, text);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
}
function stored<T>(key: string, fallback: T): T {
    try { return JSON.parse(localStorage.getItem(key) ?? "") as T; } catch { return fallback; }
}
function keep(key: string, value: string): void {
    try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch { /* private mode */ }
}

class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** One line per tool call that says what it does, instead of raw parameters. */
function toolLine(tool: string, detail: string): string {
    if (tool === "bash" || tool === "edit") return detail.split("\n")[0];
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(detail || "{}") as Record<string, unknown>; } catch { return detail; }
    const text = (...keys: string[]): string => keys.map((key) => args[key]).filter((value) => value !== undefined && value !== "").map((value) => typeof value === "object" ? JSON.stringify(value) : String(value)).join(" · ");
    if (tool === "website_api") return `${args.method ?? "GET"} ${args.path ?? ""}`;
    if (tool === "start_training") return `${args.task ?? ""} on ${args.where === "runpod" ? "RunPod" : "this PC"} · ${text("name", "iterations")}`;
    if (tool === "wait") return `for ${String(args.kind ?? "").replace("_", " ")} ${text("id", "reason")}`;
    if (tool === "browser") return `${String(args.action ?? "").replace(/_/g, " ")} ${text("args")}`;
    if (tool === "look") return args.source === "page" ? "at the picture on your page" : args.source === "robot_camera" ? "through the robot's camera" : "at the live simulation";
    if (tool === "read_code") return text("search", "path") || "file list";
    if (tool === "restart_backend") return "simulation backend";
    return text("query") || detail;
}

export function initAssistant(options: AssistantOptions): {show: () => void} {
    const {root} = options;
    let token = localStorage.getItem(TOKEN_KEY) ?? "";
    let sessionId = localStorage.getItem(SESSION_KEY) ?? "";
    let status: Status | null = null;
    let models: Model[] = [];
    let conversations: Conversation[] = [];
    let lastEvent = -1;
    let sending = false;
    let opened = false;
    let pollTimer = 0;
    let lastToolLine: HTMLElement | null = null;
    const doneCalls = new Set<string>();

    // -- Fixed parts --------------------------------------------------------
    const toolbar = element("div", "builder-toolbar");
    const sessionSelect = element("select", "builder-sessions");
    sessionSelect.setAttribute("aria-label", "Conversation");
    const costLabel = element("span", "builder-cost");
    costLabel.title = "What Claude has cost in this conversation so far (Anthropic credit, separate from the GPU budget)";
    const menu = element("details", "as-menu");
    const menuButton = element("summary", "", "⋯");
    menuButton.setAttribute("aria-label", "More");
    const menuList = element("div", "as-menu-list");
    menu.append(menuButton, menuList);
    toolbar.append(sessionSelect, costLabel, menu);
    const backups = element("div", "builder-backups");
    backups.hidden = true;
    const feed = element("div", "builder-feed");
    feed.setAttribute("aria-live", "polite");
    const liveBubble = element("div", "ai-message as-live");
    liveBubble.hidden = true;
    const activityBox = element("div", "as-activity");
    activityBox.hidden = true;
    const signIn = element("div", "as-signin");
    signIn.hidden = true;
    const form = element("form", "builder-form");
    const input = element("textarea");
    input.rows = 2;
    input.maxLength = 20000;
    input.placeholder = "What should I do? For example: train a robot, build a new environment, explain a result…";
    input.setAttribute("aria-label", "Message to the assistant");
    const sendButton = element("button", "builder-primary", "Send");
    sendButton.type = "submit";
    const stopButton = button("builder-primary builder-stop", "Stop", () => void stopRun());
    stopButton.hidden = true;
    const buttons = element("div", "as-buttons");
    buttons.append(stopButton, sendButton);
    form.append(input, buttons);
    const footer = element("div", "as-footer");
    const modelSelect = element("select", "as-model");
    modelSelect.setAttribute("aria-label", "AI model");
    const access = button("as-access", "", () => { if (status?.signed_in) return; signIn.hidden = !signIn.hidden; if (!signIn.hidden) renderSignIn(); });
    footer.append(modelSelect, access);

    async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
        const headers: Record<string, string> = {"Content-Type": "application/json"};
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(options.url(`/api/builder${path}`), {...init, headers, cache: "no-store"});
        if (!response.ok) {
            let message = `Request failed (${response.status}).`;
            try {
                const error = await response.json() as {detail?: string};
                if (typeof error.detail === "string") message = error.detail;
            } catch { /* keep the status message */ }
            throw new HttpError(response.status, message);
        }
        return await response.json() as T;
    }
    const post = <T>(path: string, body: unknown = {}): Promise<T> => api<T>(path, {method: "POST", body: JSON.stringify(body)});

    // -- Sign-in ------------------------------------------------------------
    function renderAccess(): void {
        access.textContent = status?.signed_in ? "✓ Signed in: may build and change code" : "Sign in to let it build and change code";
        access.classList.toggle("on", Boolean(status?.signed_in));
        access.disabled = Boolean(status?.signed_in);
        menuList.replaceChildren(
            button("", "New conversation", () => { menu.open = false; choose(""); input.focus(); }),
            ...(status?.signed_in ? [
                button("", "Backups", () => { menu.open = false; backups.hidden = !backups.hidden; if (!backups.hidden) void renderBackups(backups); }),
                button("", "Restart backend", () => void restartBackend(menuList.children[2] as HTMLButtonElement)),
                button("", "Sign out", () => void signOut()),
            ] : []),
        );
    }
    function renderSignIn(error = "", go = false): void {
        const setup = !status?.configured && status?.setup_open;
        signIn.hidden = false;
        signIn.dataset.go = go || signIn.dataset.go === "1" ? "1" : "";
        const box = element("form");
        const field = element("input", "builder-password");
        field.type = "password";
        field.placeholder = setup ? "Choose a password (8+ characters)" : "Password";
        field.setAttribute("aria-label", "Password");
        field.autocomplete = setup ? "new-password" : "current-password";
        field.required = true;
        const submit = element("button", "builder-primary", setup ? "Set password" : "Sign in");
        submit.type = "submit";
        const row = element("div", "as-signin-row");
        row.append(field, submit);
        box.append(element("strong", "", "Owner sign-in"),
            element("p", "", "Building environments and changing code runs commands on the simulation PC, so only its owner may start that. Once per browser."), row);
        if (error) box.append(element("p", "builder-error", error));
        box.addEventListener("submit", (event) => {
            event.preventDefault();
            submit.disabled = true;
            void (async () => {
                try {
                    token = (await post<{token: string}>(setup ? "/setup" : "/login", {password: field.value})).token;
                    keep(TOKEN_KEY, token);
                    const go = signIn.dataset.go === "1";
                    signIn.hidden = true;
                    signIn.dataset.go = "";
                    await refreshStatus();
                    if (go && sessionId) await send("I have signed in. Please continue.");
                } catch (caught) {
                    renderSignIn(caught instanceof Error ? caught.message : "That did not work.");
                }
            })();
        });
        signIn.replaceChildren(box);
    }
    async function signOut(): Promise<void> {
        await post("/logout").catch(() => undefined);
        token = "";
        keep(TOKEN_KEY, "");
        backups.hidden = true;
        choose("");
        await refreshStatus();
    }
    async function refreshStatus(): Promise<void> {
        status = await api<Status>("/status");
        if (!status.signed_in && token) { token = ""; keep(TOKEN_KEY, ""); }
        const own = stored<Conversation[]>(OWN_KEY, []);
        const remote = status.signed_in ? (await api<{sessions: Conversation[]}>("/sessions").catch(() => ({sessions: []}))).sessions : [];
        conversations = [...remote, ...own.filter((item) => !remote.some((other) => other.id === item.id))];
        renderAccess();
        renderConversations();
    }

    // -- Conversations ------------------------------------------------------
    function renderConversations(): void {
        sessionSelect.replaceChildren(new Option("＋ New conversation", ""), ...conversations.map((item) => new Option(`${item.running ? "● " : ""}${item.title || "Untitled"}`, item.id)));
        if (sessionId && !conversations.some((item) => item.id === sessionId)) sessionSelect.add(new Option("This conversation", sessionId), 1);
        sessionSelect.value = sessionId;
    }
    function choose(id: string): void {
        window.clearTimeout(pollTimer);
        sessionId = id;
        keep(SESSION_KEY, id);
        sessionSelect.value = id;
        lastEvent = -1;
        lastToolLine = null;
        costLabel.textContent = "";
        signIn.hidden = true;
        signIn.dataset.go = "";
        feed.replaceChildren(liveBubble);
        showLive("");
        showActivity(null, 0);
        setRunning(false);
        if (id) void poll();
        else renderWelcome();
    }
    function forget(id: string): void {
        keep(OWN_KEY, JSON.stringify(stored<Conversation[]>(OWN_KEY, []).filter((item) => item.id !== id)));
        conversations = conversations.filter((item) => item.id !== id);
        renderConversations();
    }
    function renderWelcome(): void {
        const hint = element("div", "builder-hint");
        hint.append(element("strong", "", "What would you like to do?"),
            element("p", "", "I can use this whole website for you: load simulations, start and watch trainings here or on RunPod, pick GPUs, save and play checkpoints, arrange scenes, and build new environments and tasks. I keep working while this page is closed."));
        const examples = element("div", "as-examples");
        for (const example of EXAMPLES) examples.append(button("", example, () => { input.value = example; input.focus(); }));
        hint.append(examples);
        feed.prepend(hint);
    }
    function setRunning(value: boolean): void {
        stopButton.hidden = !value;
        options.launcher.classList.toggle("busy", value);
        input.placeholder = value ? "Add something while I work…" : "What should I do? For example: train a robot, build a new environment, explain a result…";
    }

    // -- Feed ---------------------------------------------------------------
    function bubble(kind: "user" | "assistant", text: string): HTMLElement {
        const node = element("div", `ai-message${kind === "user" ? " user" : ""}`);
        node.append(element("strong", "", kind === "user" ? "You" : "Assistant"), kind === "user" ? element("pre", "", text) : markdown(text));
        return node;
    }
    function addEvent(event: AssistantEvent): void {
        const add = (node: HTMLElement): void => { feed.insertBefore(node, liveBubble); };
        if (event.type === "user") { feed.querySelector(".builder-hint")?.remove(); add(bubble("user", event.text ?? "")); }
        else if (event.type === "text") add(bubble("assistant", event.text ?? ""));
        else if (event.type === "thinking") add(element("div", "as-progress", event.text ?? ""));
        else if (event.type === "tool") {
            const details = element("details", "builder-tool");
            const summary = element("summary");
            summary.append(element("span", "builder-tool-name", TOOL_NAMES[event.tool ?? ""] ?? event.tool ?? ""), element("code", "", toolLine(event.tool ?? "", event.detail ?? "").slice(0, 200)));
            details.append(summary, element("pre", "builder-command", event.detail ?? ""));
            add(details);
            lastToolLine = details;
        } else if (event.type === "tool_result") {
            if (!lastToolLine) return;
            lastToolLine.append(element("pre", event.error ? "builder-output builder-output-error" : "builder-output", event.text || "(no output)"));
            if (event.error) lastToolLine.classList.add("failed");
        } else if (event.type === "snapshot") add(element("div", "builder-snapshot", event.created?.length ? "✓ Backup saved" : "✓ Backup up to date"));
        else if (event.type === "note") add(element("div", "as-progress", event.text ?? ""));
        else if (event.type === "error") add(element("div", "builder-error", event.text ?? "Something went wrong."));
    }
    function showLive(text: string): void {
        liveBubble.hidden = !text;
        liveBubble.replaceChildren(...(text ? [element("strong", "", "Assistant"), markdown(text)] : []));
    }
    /** What takes time right now, why, and how long it usually takes. */
    function showActivity(activity: Activity | null, skew: number): void {
        activityBox.hidden = !activity;
        if (!activity) { activityBox.replaceChildren(); return; }
        const since = activity.since * 1000 + skew;
        const key = `${activity.title}|${activity.since}`;
        const long = activity.seconds !== null && activity.seconds > 20;
        let meter = activityBox.querySelector<HTMLElement>(".wait-meter");
        if (long && (!meter || activityBox.dataset.key !== key)) {
            meter = waitMeter({title: activity.title, reason: activity.reason, since, seconds: activity.seconds!});
            activityBox.replaceChildren(meter);
        } else if (long && meter) {
            meter.dataset.seconds = String(activity.seconds);
            meter.querySelector(".wait-reason")!.textContent = activity.reason;
        } else {
            const passed = Math.max(0, Math.round((Date.now() - since) / 1000));
            const clock = `${Math.floor(passed / 60)}:${String(passed % 60).padStart(2, "0")}`;
            const line = element("div", "as-line");
            line.append(element("b", "", activity.title), element("span", "as-clock", clock));
            if (activity.reason) line.append(element("span", "", activity.reason));
            if (activity.seconds) line.append(element("span", "", `usually about ${Math.max(1, Math.round(activity.seconds))} s`));
            activityBox.replaceChildren(line);
        }
        activityBox.querySelector(".as-detail")?.remove();
        if (activity.detail) activityBox.append(element("div", "as-detail", activity.detail));
        activityBox.dataset.key = key;
    }

    async function perform(call: BrowserCall): Promise<void> {
        if (doneCalls.has(call.id)) return;
        doneCalls.add(call.id);
        let answer: {ok: boolean; text: string; image?: string};
        try {
            if (call.action === "screenshot") {
                const image = await options.screenshot();
                answer = {ok: Boolean(image), text: image ? "" : "The page shows no simulation picture right now.", image: image ?? ""};
            } else if (call.action === "reload") answer = {ok: true, text: "The page reloads now."};
            else {
                const action = options.actions[call.action];
                if (!action) throw new Error("This page does not know that action; it may be an older version. Use reload.");
                answer = {ok: true, text: await action(call.args)};
            }
        } catch (caught) {
            answer = {ok: false, text: caught instanceof Error ? caught.message : "That did not work."};
        }
        await post(`/sessions/${sessionId}/browser`, {id: call.id, ...answer}).catch(() => undefined);
        if (call.action === "reload") window.setTimeout(() => window.location.reload(), 400);
    }

    async function poll(): Promise<void> {
        const id = sessionId;
        if (!id) return;
        window.clearTimeout(pollTimer);
        try {
            const result = await api<Update>(`/sessions/${id}?after=${lastEvent}&tab=${tab}`);
            if (id !== sessionId) return;
            const first = lastEvent === -1;
            const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
            for (const event of result.events) {
                addEvent(event);
                lastEvent = Math.max(lastEvent, event.n);
            }
            showLive(result.live);
            showActivity(result.running ? result.activity : null, Date.now() - result.now * 1000);
            if (result.cost) costLabel.textContent = `≈ $${result.cost < 0.1 ? result.cost.toFixed(3) : result.cost.toFixed(2)}`;
            if (first && result.model && models.some((model) => model.id === result.model)) modelSelect.value = result.model;
            if (result.sign_in && !status?.signed_in && signIn.dataset.go !== "1") renderSignIn("", true);
            if (nearBottom || first) feed.scrollTop = feed.scrollHeight;
            setRunning(result.running);
            if (result.browser) void perform(result.browser);
            if (result.running) pollTimer = window.setTimeout(() => void poll(), 1000);
        } catch (caught) {
            if (id !== sessionId) return;
            if (caught instanceof HttpError && caught.status === 401) {
                if (!opened) return;
                choose("");
                feed.prepend(element("div", "builder-error", "This conversation belongs to the owner. Sign in to open it."));
                renderSignIn();
            } else if (caught instanceof HttpError && caught.status === 404) {
                forget(id);
                choose("");
            } else {
                // The backend may be restarting: keep trying.
                showActivity({title: "Waiting for the simulation PC", reason: "It does not answer right now, for example because it restarts.", since: Date.now() / 1000, seconds: null, detail: ""}, 0);
                await options.refreshBackend().catch(() => undefined);
                pollTimer = window.setTimeout(() => void poll(), 4000);
            }
        }
    }

    async function send(prompt: string): Promise<void> {
        if (!prompt || sending) return;
        sending = true;
        sendButton.disabled = true;
        try {
            const result = await post<{session_id: string}>("/run", {prompt, session_id: sessionId || null, model: modelSelect.value || null, page: options.page()});
            if (input.value.trim() === prompt) input.value = "";
            signIn.hidden = true;
            signIn.dataset.go = "";
            if (result.session_id !== sessionId) {
                const item = {id: result.session_id, title: prompt.split("\n")[0].slice(0, 80)};
                keep(OWN_KEY, JSON.stringify([item, ...stored<Conversation[]>(OWN_KEY, [])].slice(0, 30)));
                conversations.unshift(item);
                sessionId = item.id;
                keep(SESSION_KEY, sessionId);
                lastEvent = -1;
                feed.replaceChildren(liveBubble);
                renderConversations();
            }
            setRunning(true);
            await poll();
            feed.scrollTop = feed.scrollHeight;
        } catch (caught) {
            feed.insertBefore(element("div", "builder-error", caught instanceof HttpError ? caught.message : "The simulation PC did not answer. Your message is still in the field; please try again."), liveBubble);
            feed.scrollTop = feed.scrollHeight;
            if (caught instanceof HttpError && (caught.status === 401 || (caught.status === 429 && status?.configured))) renderSignIn();
        } finally {
            sending = false;
            sendButton.disabled = false;
        }
    }
    async function stopRun(): Promise<void> {
        await post(`/sessions/${sessionId}/stop`).catch(() => undefined);
        window.clearTimeout(pollTimer);
        await poll();
    }

    form.addEventListener("submit", (event) => { event.preventDefault(); void send(input.value.trim()); });
    input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
        event.preventDefault();
        form.requestSubmit();
    });
    sessionSelect.addEventListener("change", () => choose(sessionSelect.value));
    modelSelect.addEventListener("change", () => keep(MODEL_KEY, modelSelect.value));

    async function renderBackups(container: HTMLElement): Promise<void> {
        container.replaceChildren(element("p", "builder-note", "Loading backups…"));
        try {
            const result = await api<{snapshots: Snapshot[]}>("/snapshots");
            container.replaceChildren();
            const head = element("div", "builder-backups-head");
            head.append(element("strong", "", "Backups"), element("span", "builder-note", "Saved before every task. Restoring keeps files created later."));
            const saveNow = element("button", "builder-secondary", "Save backup now");
            saveNow.type = "button";
            saveNow.addEventListener("click", () => void (async () => {
                saveNow.disabled = true;
                saveNow.textContent = "Saving…";
                try {
                    await api("/snapshots", {method: "POST", body: JSON.stringify({label: "Manual backup from the website"})});
                } finally {
                    await renderBackups(container);
                }
            })());
            head.append(saveNow);
            container.append(head);
            if (!result.snapshots.length) container.append(element("p", "builder-note", "No backups yet."));
            const list = element("ul");
            for (const snapshot of result.snapshots) {
                const item = element("li");
                const when = new Date(snapshot.time * 1000).toLocaleString(undefined, {dateStyle: "short", timeStyle: "short"});
                item.append(
                    element("span", "builder-backup-time", when),
                    element("span", "builder-backup-folder", snapshot.folder === "backend" ? "Backend" : "Website"),
                    element("span", "builder-backup-label", snapshot.label),
                );
                const restore = element("button", "builder-secondary", "Restore");
                restore.type = "button";
                restore.addEventListener("click", () => void (async () => {
                    const folder = snapshot.folder === "backend" ? "backend" : "website";
                    if (!window.confirm(`Restore the ${folder} files to the backup from ${when}? The current state is backed up first.`)) return;
                    restore.disabled = true;
                    try {
                        await api("/snapshots/restore", {method: "POST", body: JSON.stringify({folder: snapshot.folder, commit: snapshot.commit})});
                        window.alert(snapshot.folder === "backend"
                            ? "Restored. Use “Restart backend” so the simulation uses the restored code."
                            : "Restored. The website files are back; they go live after they are pushed.");
                    } catch (caught) {
                        window.alert(caught instanceof Error ? caught.message : "Restoring failed.");
                    } finally {
                        await renderBackups(container);
                    }
                })());
                item.append(restore);
                list.append(item);
            }
            container.append(list);
        } catch (caught) {
            container.replaceChildren(element("p", "builder-error", caught instanceof Error ? caught.message : "Backups could not be loaded."));
        }
    }

    async function restartBackend(button: HTMLButtonElement): Promise<void> {
        if (!window.confirm("Restart the simulation backend now? Running simulations on the website stop for about half a minute.")) return;
        button.disabled = true;
        button.textContent = "Restarting…";
        try {
            await post("/restart-backend");
            await new Promise((resolve) => window.setTimeout(resolve, 8000));
            for (let attempt = 0; attempt < 20; attempt++) {
                try {
                    await api<Status>("/status");
                    break;
                } catch {
                    await new Promise((resolve) => window.setTimeout(resolve, 3000));
                }
            }
            button.textContent = "Restarted ✓";
        } catch (caught) {
            window.alert(caught instanceof Error ? caught.message : "Restart failed.");
            button.textContent = "Restart backend";
        } finally {
            window.setTimeout(() => {
                button.disabled = false;
                button.textContent = "Restart backend";
            }, 4000);
        }
    }

    async function show(): Promise<void> {
        if (opened) { input.focus(); return; }
        root.replaceChildren(element("p", "builder-note builder-loading", "Connecting to the simulation PC…"));
        try {
            await options.refreshBackend();
            const [, list] = await Promise.all([refreshStatus(), api<{default: string; models: Model[]}>("/models")]);
            models = list.models;
            modelSelect.replaceChildren(...models.map((model) => { const option = new Option(model.label, model.id); option.title = model.hint; return option; }));
            const wanted = localStorage.getItem(MODEL_KEY);
            modelSelect.value = models.some((model) => model.id === wanted) ? wanted! : list.default;
        } catch {
            const box = element("div", "builder-welcome");
            box.append(element("strong", "", "The simulation PC is not reachable"),
                element("p", "", "The assistant works on the simulation PC, which seems to be off or restarting. The quick chat answers questions without it."),
                button("builder-primary", "Open quick chat", options.quickChat), button("builder-secondary", "Try again", () => void show()));
            root.replaceChildren(box);
            return;
        }
        opened = true;
        root.replaceChildren(toolbar, backups, feed, activityBox, signIn, form, footer);
        if (!status?.claude_ready) feed.append(element("div", "builder-error", "Claude is not configured on the simulation PC (ANTHROPIC_API_KEY)."));
        choose(sessionId);
        input.focus();
    }

    // A conversation that is still working gets this page's help even while the panel is closed.
    if (sessionId) window.setTimeout(() => {
        if (opened) return;
        void options.refreshBackend().then(() => api<Update>(`/sessions/${sessionId}?after=99999999`)).then((result) => { if (result.running) void show(); }).catch(() => undefined);
    }, 2500);
    return {show: () => void show()};
}
