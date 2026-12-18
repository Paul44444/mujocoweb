// Environment Builder: the owner's Claude agent that works in the project folders on the GPU PC.
// The owner chooses a password once; this browser then keeps a sign-in token.

type BuilderEvent = {
    n: number;
    type: "user" | "text" | "thinking" | "tool" | "tool_result" | "status" | "snapshot" | "error" | "usage" | "done";
    text?: string;
    tool?: string;
    detail?: string;
    error?: boolean;
    cost?: number;
    created?: {folder: string; commit: string}[];
};
type BuilderStatus = {configured: boolean; setup_open: boolean; signed_in: boolean; claude_ready: boolean; running: string | null};
type SessionSummary = {id: string; title: string; updated: number; cost: number};
type Snapshot = {folder: string; commit: string; time: number; label: string};

type BuilderOptions = {
    root: HTMLElement;
    url: (path: string) => string;
    refreshBackend: () => Promise<void>;
};

const TOKEN_KEY = "mujocoweb-builder-token";
const SESSION_KEY = "mujocoweb-builder-session";

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

export function initBuilder(options: BuilderOptions): {show: () => void} {
    const {root} = options;
    let token = localStorage.getItem(TOKEN_KEY) || "";
    let sessionId = localStorage.getItem(SESSION_KEY) || "";
    let lastEvent = -1;
    let running = false;
    let pollTimer = 0;
    let feed: HTMLElement | null = null;
    let statusLine: HTMLElement | null = null;
    let costLabel: HTMLElement | null = null;
    let sendButton: HTMLButtonElement | null = null;
    let input: HTMLTextAreaElement | null = null;
    let lastToolLine: HTMLElement | null = null;

    async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
        const headers: Record<string, string> = {"Content-Type": "application/json"};
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(options.url(`/api/builder${path}`), {...init, headers});
        if (!response.ok) {
            let message = `Request failed (${response.status}).`;
            try {
                const error = await response.json() as {detail?: string};
                if (error.detail) message = error.detail;
            } catch { /* keep the status message */ }
            throw new HttpError(response.status, message);
        }
        return await response.json() as T;
    }

    function signOutLocally(): void {
        token = "";
        localStorage.removeItem(TOKEN_KEY);
    }

    // -- Screens ------------------------------------------------------------

    function message(title: string, text: string): void {
        root.replaceChildren();
        const box = element("div", "builder-welcome");
        box.append(element("strong", "", title), element("p", "", text));
        const retry = element("button", "builder-secondary", "Try again");
        retry.type = "button";
        retry.addEventListener("click", () => void show());
        box.append(retry);
        root.append(box);
    }

    function passwordScreen(mode: "setup" | "login", error = ""): void {
        root.replaceChildren();
        const form = element("form", "builder-welcome");
        form.append(element("strong", "", mode === "setup" ? "Welcome to the Environment Builder" : "Sign in to the Environment Builder"));
        form.append(element("p", "", mode === "setup"
            ? "Describe an environment in your own words and Claude builds, tests and saves it in your project. Choose a password once: this browser stays signed in."
            : "Enter your Builder password. This browser stays signed in, so you only need to do this once."));
        const field = element("input", "builder-password");
        field.type = "password";
        field.placeholder = mode === "setup" ? "Choose a password (8+ characters)" : "Password";
        field.autocomplete = mode === "setup" ? "new-password" : "current-password";
        field.required = true;
        const button = element("button", "builder-primary", mode === "setup" ? "Set password and start" : "Sign in");
        button.type = "submit";
        form.append(field, button);
        if (error) form.append(element("p", "builder-error", error));
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            button.disabled = true;
            void (async () => {
                try {
                    const result = await api<{token: string}>(mode === "setup" ? "/setup" : "/login", {
                        method: "POST",
                        body: JSON.stringify({password: field.value}),
                    });
                    token = result.token;
                    localStorage.setItem(TOKEN_KEY, token);
                    await show();
                } catch (caught) {
                    passwordScreen(mode, caught instanceof Error ? caught.message : "That did not work.");
                }
            })();
        });
        root.append(form);
        window.setTimeout(() => field.focus(), 0);
    }

    // -- Workspace ----------------------------------------------------------

    function workspace(status: BuilderStatus): void {
        root.replaceChildren();
        const toolbar = element("div", "builder-toolbar");
        const sessionSelect = element("select", "builder-sessions");
        sessionSelect.setAttribute("aria-label", "Builder task");
        sessionSelect.append(new Option("＋ New task", ""));
        costLabel = element("span", "builder-cost", "");
        const backupButton = element("button", "builder-secondary", "Backups");
        backupButton.type = "button";
        const restartButton = element("button", "builder-secondary", "Restart backend");
        restartButton.type = "button";
        restartButton.title = "Restart the simulation backend so backend code changes take effect";
        toolbar.append(sessionSelect, costLabel, backupButton, restartButton);

        const backups = element("div", "builder-backups");
        backups.hidden = true;

        feed = element("div", "builder-feed");
        feed.setAttribute("aria-live", "polite");
        statusLine = element("div", "builder-status");
        statusLine.hidden = true;

        const form = element("form", "builder-form");
        input = element("textarea");
        input.rows = 3;
        input.maxLength = 20000;
        input.placeholder = "Describe the environment you want, e.g. “A new Isaac Lab task where the Franka puts a falcon tube into the centrifuge”…";
        input.setAttribute("aria-label", "Task for the Environment Builder");
        sendButton = element("button", "builder-primary", "Send");
        sendButton.type = "submit";
        form.append(input, sendButton);
        const note = element("p", "builder-note", status.claude_ready
            ? "Claude Opus 5.5 works directly in your project folders on the simulation PC. A backup is saved before every task."
            : "Claude is not configured on the simulation PC yet (ANTHROPIC_API_KEY in the backend's .env).");
        root.append(toolbar, backups, feed, statusLine, form, note);

        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) form.requestSubmit();
        });
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (running) void stopRun();
            else void sendTask();
        });
        sessionSelect.addEventListener("change", () => {
            sessionId = sessionSelect.value;
            if (sessionId) localStorage.setItem(SESSION_KEY, sessionId);
            else localStorage.removeItem(SESSION_KEY);
            openSession();
        });
        backupButton.addEventListener("click", () => {
            backups.hidden = !backups.hidden;
            if (!backups.hidden) void renderBackups(backups);
        });
        restartButton.addEventListener("click", () => void restartBackend(restartButton));

        void (async () => {
            try {
                const result = await api<{sessions: SessionSummary[]; running: string | null}>("/sessions");
                for (const session of result.sessions) {
                    const option = new Option(session.title || "Untitled task", session.id);
                    sessionSelect.append(option);
                }
                if (result.running) sessionId = result.running;
                if (sessionId && !result.sessions.some((session) => session.id === sessionId)) sessionId = "";
                sessionSelect.value = sessionId;
            } catch { /* show an empty workspace */ }
            openSession();
        })();
    }

    function openSession(): void {
        window.clearTimeout(pollTimer);
        lastEvent = -1;
        lastToolLine = null;
        running = false;
        if (feed) {
            feed.replaceChildren();
            if (!sessionId) {
                const hint = element("div", "builder-hint");
                hint.append(
                    element("strong", "", "What would you like to build?"),
                    element("p", "", "Describe a new environment, a change to an existing task, or a question about the project. Claude reads the code, makes the changes, runs the tests and tells you what you can try on the website."),
                );
                feed.append(hint);
            }
        }
        if (costLabel) costLabel.textContent = "";
        setRunning(false);
        if (sessionId) void poll();
    }

    function setRunning(value: boolean): void {
        running = value;
        if (sendButton) {
            sendButton.textContent = value ? "Stop" : "Send";
            sendButton.classList.toggle("builder-stop", value);
        }
        if (statusLine && !value) statusLine.hidden = true;
    }

    function addEvent(event: BuilderEvent): void {
        if (!feed) return;
        feed.querySelector(".builder-hint")?.remove();
        if (event.type === "user") {
            const bubble = element("div", "ai-message user");
            bubble.append(element("strong", "", "You"), element("pre", "", event.text ?? ""));
            feed.append(bubble);
        } else if (event.type === "text") {
            const bubble = element("div", "ai-message");
            bubble.append(element("strong", "", "Claude"), element("pre", "", event.text ?? ""));
            feed.append(bubble);
        } else if (event.type === "thinking") {
            const details = element("details", "builder-thinking");
            details.append(element("summary", "", "Thinking"), element("pre", "", event.text ?? ""));
            feed.append(details);
        } else if (event.type === "tool") {
            const details = element("details", "builder-tool");
            const summary = element("summary");
            summary.append(element("span", "builder-tool-name", event.tool === "bash" ? "Run" : "Edit"), element("code", "", (event.detail ?? "").split("\n")[0].slice(0, 160)));
            details.append(summary);
            if ((event.detail ?? "").includes("\n")) details.append(element("pre", "builder-command", event.detail ?? ""));
            feed.append(details);
            lastToolLine = details;
        } else if (event.type === "tool_result") {
            const output = element("pre", event.error ? "builder-output builder-output-error" : "builder-output", event.text || "(no output)");
            if (lastToolLine) {
                lastToolLine.append(output);
                if (event.error) lastToolLine.classList.add("failed");
            }
        } else if (event.type === "snapshot") {
            feed.append(element("div", "builder-snapshot", event.created?.length ? "✓ Backup saved" : "✓ Backup up to date"));
        } else if (event.type === "error") {
            feed.append(element("div", "builder-error", event.text ?? "Something went wrong."));
        } else if (event.type === "status" && statusLine) {
            statusLine.textContent = event.text ?? "";
            statusLine.hidden = false;
        } else if (event.type === "usage" && costLabel) {
            costLabel.textContent = `≈ $${(event.cost ?? 0).toFixed(2)}`;
        }
    }

    async function poll(): Promise<void> {
        if (!sessionId) return;
        const pollingId = sessionId;
        try {
            const result = await api<{running: boolean; cost: number; events: BuilderEvent[]}>(`/sessions/${pollingId}?after=${lastEvent}`);
            if (pollingId !== sessionId) return;
            const firstLoad = lastEvent === -1;
            const nearBottom = feed ? feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80 : false;
            for (const event of result.events) {
                addEvent(event);
                lastEvent = Math.max(lastEvent, event.n);
            }
            if (costLabel && result.cost) costLabel.textContent = `≈ $${result.cost.toFixed(2)}`;
            if (feed && result.events.length && (nearBottom || firstLoad)) feed.scrollTop = feed.scrollHeight;
            setRunning(result.running);
            if (result.running) pollTimer = window.setTimeout(() => void poll(), 1500);
        } catch (caught) {
            if (caught instanceof HttpError && caught.status === 401) {
                signOutLocally();
                passwordScreen("login");
                return;
            }
            if (caught instanceof HttpError && caught.status === 404) {
                sessionId = "";
                localStorage.removeItem(SESSION_KEY);
                openSession();
                return;
            }
            // The backend may be restarting: keep trying.
            pollTimer = window.setTimeout(() => void poll(), 4000);
        }
    }

    async function sendTask(): Promise<void> {
        if (!input || !sendButton) return;
        const prompt = input.value.trim();
        if (!prompt) return;
        sendButton.disabled = true;
        try {
            const result = await api<{session_id: string}>("/run", {
                method: "POST",
                body: JSON.stringify({prompt, session_id: sessionId || null}),
            });
            input.value = "";
            if (result.session_id !== sessionId) {
                sessionId = result.session_id;
                localStorage.setItem(SESSION_KEY, sessionId);
                const select = root.querySelector<HTMLSelectElement>(".builder-sessions");
                if (select) {
                    select.add(new Option(prompt.split("\n")[0].slice(0, 80), sessionId), 1);
                    select.value = sessionId;
                }
                feed?.replaceChildren();
                lastEvent = -1;
            }
            setRunning(true);
            window.clearTimeout(pollTimer);
            void poll();
        } catch (caught) {
            if (caught instanceof HttpError && caught.status === 401) {
                signOutLocally();
                passwordScreen("login");
                return;
            }
            feed?.append(element("div", "builder-error", caught instanceof Error ? caught.message : "The task could not be started."));
        } finally {
            sendButton.disabled = false;
        }
    }

    async function stopRun(): Promise<void> {
        if (!sessionId) return;
        try {
            await api(`/sessions/${sessionId}/stop`, {method: "POST"});
            if (statusLine) {
                statusLine.textContent = "Stopping…";
                statusLine.hidden = false;
            }
        } catch { /* polling shows the state */ }
    }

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
            await api("/restart-backend", {method: "POST"});
            await new Promise((resolve) => window.setTimeout(resolve, 8000));
            for (let attempt = 0; attempt < 20; attempt++) {
                try {
                    await api<BuilderStatus>("/status");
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
        window.clearTimeout(pollTimer);
        root.replaceChildren(element("p", "builder-note builder-loading", "Connecting to the simulation PC…"));
        let status: BuilderStatus;
        try {
            await options.refreshBackend();
            status = await api<BuilderStatus>("/status");
        } catch {
            message("The simulation PC is not reachable", "The Environment Builder works on the simulation PC, which seems to be offline or restarting right now.");
            return;
        }
        if (status.signed_in) workspace(status);
        else if (status.configured) {
            signOutLocally();
            passwordScreen("login");
        } else if (status.setup_open) passwordScreen("setup");
        else message("The Builder is not set up yet", "The owner of this website has not chosen a Builder password yet.");
    }

    return {show: () => void show()};
}
