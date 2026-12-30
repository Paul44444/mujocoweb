// The AI search field: a request in plain words, answered by Claude with the entries that fit.
// Used above the training runs and on the task board. Searches can be kept as buttons (in this browser).

import { icon } from "./icons";
import { expected, learnDuration, waitMeter } from "./waitmeter";

export type SearchField = {
    form: HTMLFormElement;
    status: HTMLElement; // what was found, a running search or an error
    pins: HTMLElement; // the saved searches
};

export type SearchContext = {
    /** Shows the running search with its reason. */
    wait(reason: string): void;
    /** False once another search or "clear" has replaced this one. */
    current(): boolean;
    /** Asks Claude which records fit; the same question over unchanged records is answered at once. */
    ask(records: object[]): Promise<{ matches: number[]; note: string }>;
};

export type SearchOptions = {
    mode: "runs" | "tasks";
    store: string; // localStorage key of the saved searches
    tip: string;
    /** Finds and shows the entries. Returns the summary: first the count, then further sentences. */
    search(query: string, context: SearchContext): Promise<string[]>;
    clear(): void;
    filtered(): boolean;
    onPins?(count: number): void;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

/** Date and time as the search reads it. */
export const searchTime = (ms: number) => new Date(ms).toLocaleString("en-GB", { weekday: "short", year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function createSearchField(options: SearchOptions): SearchField {
    const { mode, store } = options;
    const form = el("form", "tp-search");
    form.setAttribute("role", "search");
    const go = el("button", "tp-search-go");
    go.type = "submit";
    go.innerHTML = icon("search");
    go.dataset.tip = options.tip;
    go.setAttribute("aria-label", `Search ${mode} with AI`);
    const input = el("input");
    input.type = "text";
    input.maxLength = 1000;
    input.placeholder = "AI search …";
    input.setAttribute("aria-label", `AI search: describe which ${mode} to show`);
    const cross = el("button", "tp-search-clear", "✕");
    cross.type = "button";
    cross.dataset.tip = `Show all ${mode} again`;
    cross.setAttribute("aria-label", "Clear the search");
    const pin = el("button", "tp-search-pin");
    pin.type = "button";
    pin.innerHTML = icon("pin");
    form.append(go, input, pin, cross);
    const pins = el("div", "tp-pins");
    pins.setAttribute("role", "group");
    pins.setAttribute("aria-label", "Saved searches");
    const status = el("div", "tp-search-status");
    status.setAttribute("aria-live", "polite");

    let round = 0;
    let active = ""; // the search that is running or shown
    let pinned: string[] = [];
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(store) ?? "[]");
        if (Array.isArray(stored)) pinned = stored.filter((item): item is string => typeof item === "string");
    } catch { /* no saved searches */ }
    // The same search over unchanged records is answered at once, so switching between buttons is free.
    const answers = new Map<string, { at: number; records: string; matches: number[]; note: string }>();

    function setPinned(query: string, keep: boolean): void {
        pinned = pinned.filter((item) => item !== query);
        if (keep) pinned.push(query);
        try { localStorage.setItem(store, JSON.stringify(pinned)); } catch { /* kept until the page is closed */ }
        render();
    }
    function render(): void {
        const typed = input.value.trim();
        const isPinned = pinned.includes(typed);
        pin.hidden = !typed;
        pin.classList.toggle("active", isPinned);
        pin.setAttribute("aria-pressed", String(isPinned));
        pin.dataset.tip = isPinned ? "Remove the button for this search" : "Keep this search as a button";
        pin.setAttribute("aria-label", pin.dataset.tip);
        cross.hidden = !typed && !active && !options.filtered();
        pins.hidden = !pinned.length;
        options.onPins?.(pinned.length);
        pins.replaceChildren(el("div", "tp-pins-title", "Saved searches"), ...pinned.map((query) => {
            const chip = el("div", `tp-pin${query === active ? " active" : ""}`);
            const run = el("button", "tp-pin-run");
            run.type = "button";
            run.innerHTML = icon("pin");
            run.append(el("span", "", query));
            run.setAttribute("aria-pressed", String(query === active));
            // The tooltip would cover the next button, so it only appears when the text is cut off.
            const showCut = () => {
                const text = run.lastElementChild!;
                if (text.scrollHeight > text.clientHeight + 1) run.dataset.tip = query; else delete run.dataset.tip;
            };
            run.addEventListener("pointerover", showCut);
            run.addEventListener("focusin", showCut);
            run.addEventListener("click", () => {
                if (query === active) { clear(); return; }
                input.value = query;
                void search(query);
            });
            const remove = el("button", "tp-pin-remove", "✕");
            remove.type = "button";
            remove.dataset.tip = "Remove this button";
            remove.setAttribute("aria-label", `Remove the saved search “${query}”`);
            remove.addEventListener("click", () => setPinned(query, false));
            chip.append(run, remove);
            return chip;
        }));
    }
    function clear(): void {
        round += 1;
        active = "";
        input.value = "";
        status.replaceChildren();
        options.clear();
        render();
    }
    async function search(query: string): Promise<void> {
        const own = ++round, since = Date.now(), current = () => own === round;
        active = query;
        render();
        let fresh = false;
        const wait = (reason: string) => {
            if (current()) status.replaceChildren(waitMeter({ title: "AI search", reason, since, seconds: expected(`search:${mode}`, 6) }));
        };
        const ask = async (list: object[]) => {
            const records = JSON.stringify(list), known = answers.get(query);
            if (known && known.records === records && Date.now() - known.at < 10 * 60 * 1000 && new Date(known.at).getDate() === new Date().getDate()) return known;
            wait(`Claude Opus is going through ${list.length} ${mode}.`);
            const response = await fetch("/api/assistant/chat", { method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ mode, query, now: searchTime(Date.now()), records: list }) });
            const answer = await response.json().catch(() => ({})) as { matches?: number[]; note?: string; detail?: string };
            if (!response.ok || !answer.matches) throw new Error(answer.detail ?? `The AI search failed (${response.status}).`);
            fresh = true;
            const result = { at: Date.now(), records, matches: answer.matches, note: answer.note ?? "" };
            answers.set(query, result);
            return result;
        };
        try {
            const [count, ...notes] = await options.search(query, { wait, current, ask });
            if (!current()) return;
            if (fresh) learnDuration(`search:${mode}`, (Date.now() - since) / 1000);
            status.replaceChildren(el("strong", "", count), ...notes.filter(Boolean).map((note) => el("span", "", note)));
        } catch (error) {
            if (!current()) return;
            // The list still shows what it showed before; the button can be clicked again.
            active = "";
            render();
            status.replaceChildren(el("span", "tp-search-error", error instanceof Error ? error.message : "The AI search failed."));
        }
    }
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        const query = input.value.trim();
        if (query) void search(query); else if (options.filtered()) clear(); else input.focus();
    });
    input.addEventListener("input", render);
    input.addEventListener("keydown", (event) => { if (event.key === "Escape") { event.stopPropagation(); clear(); } });
    pin.addEventListener("click", () => {
        const query = input.value.trim();
        if (query) setPinned(query, !pinned.includes(query));
    });
    cross.addEventListener("click", () => { clear(); input.focus(); });
    render();
    return { form, status, pins };
}
