// The family tree of a checkpoint: every run is a chain of checkpoints, and a run
// that continued a checkpoint branches off from it. Opens as a window over the page.

import { expected, learnDuration, waitMeter } from "./waitmeter";

export type TreeCheckpoint = { name: string; x: number; reward: number | null; manual: boolean };
export type TreeRun = {
    id: string; // as in checkpoint ids: "<run>/<file>", for RunPod "cloud-<job>/<file>"
    name: string; task: string; where: string; status: string; live: boolean; startedAt: number;
    parent: string | null; demonstrations: number;
    checkpoints: TreeCheckpoint[];
    listed: boolean; // still known to the run list (a RunPod job may have been forgotten)
    playable: boolean; trainable: boolean;
};
export type TreeData = { runs: TreeRun[]; names: Record<string, string>; moved: Record<string, [number, number]>; note?: string;
    /** Every tree with a continued run, the one shown included: where it begins and what to call it. */
    trees: { root: string; label: string }[] };
export type TreeDeps = {
    /** All runs that belong to the family of this checkpoint. */
    load(id: string): Promise<TreeData>;
    save(change: { names?: Record<string, string | null>; moved?: Record<string, [number, number] | null> }): Promise<void>;
    play(run: TreeRun, name: string): void;
    trainFurther(run: TreeRun, name: string): void;
    showInList(run: TreeRun, name: string): void;
    format(value: number): string;
};

export function rootOf(runs: Map<string, TreeRun>, id: string): string {
    let root = id.split("/")[0];
    for (const seen = new Set<string>(); !seen.has(root);) {
        seen.add(root);
        root = runs.get(root)?.parent?.split("/")[0] ?? root;
    }
    return root;
}
/** The runs connected with one run through continued checkpoints, in either direction. */
export function familyOf(runs: TreeRun[], id: string): TreeRun[] {
    const byId = new Map(runs.map((run) => [run.id, run]));
    const children = new Map<string, string[]>();
    for (const run of runs) {
        const parent = run.parent?.split("/")[0];
        if (parent) children.set(parent, [...(children.get(parent) ?? []), run.id]);
    }
    const root = rootOf(byId, id);
    const family: TreeRun[] = [], open = [root], done = new Set<string>();
    while (open.length) {
        const next = open.shift()!;
        if (done.has(next)) continue;
        done.add(next);
        // A run that was deleted still holds its branches together.
        family.push(byId.get(next) ?? { id: next, name: next.replace(/^\d{8}-\d{6}-|-[0-9a-f]{6}$/g, ""), task: "", where: "deleted", status: "deleted", live: false,
            startedAt: 0, parent: null, demonstrations: 0, checkpoints: [], listed: false, playable: false, trainable: false });
        open.push(...(children.get(next) ?? []));
    }
    return family;
}

type Node = {
    id: string; run: TreeRun; kind: "start" | "checkpoint" | "none"; checkpoint?: TreeCheckpoint; deleted?: boolean;
    from: Node | null; branch: boolean; hidden: TreeCheckpoint[]; // left out between `from` and this one
    column: number; lane: number; x: number; y: number;
};

const CARD = { width: 172, height: 62 }, STEP = { x: 236, y: 118 }, MARGIN = 40, SHORT_RUN = 4;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}
function button(className: string, text: string, tip: string, action: () => void): HTMLButtonElement {
    const node = el("button", className, text);
    node.type = "button";
    node.dataset.tip = tip;
    node.addEventListener("click", action);
    return node;
}

export function initCheckpointTree(deps: TreeDeps): { open(id: string): void } {
    let data: TreeData = { runs: [], names: {}, moved: {}, trees: [] };
    let nodes: Node[] = [];
    let selected = "";
    let zoom = 1;
    let origin = { x: 0, y: 0 };
    let busy = false; // dragging: nothing may be redrawn underneath
    let timer = 0;
    let returnTo: HTMLElement | null = null;
    const shown = new Set<string>(); // checkpoints that stay visible in a shortened run
    const expanded = new Set<string>();

    const overlay = el("div", "ct-overlay");
    overlay.hidden = true;
    const panel = el("section", "ct-window");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-label", "Checkpoint tree");
    const head = el("header", "ct-head");
    const title = el("div");
    title.append(el("strong", "", "Checkpoint tree"), el("span", "", "Click a checkpoint for its actions. Drag it to move it, with Shift together with everything after it."));
    const tools = el("div", "ct-tools");
    const zoomText = el("span", "ct-zoom");
    const all = button("secondary-button", "All checkpoints", "Show every saved checkpoint, or only the first look: branches, named, own and newest ones", () => {
        const everything = data.runs.every((run) => expanded.has(run.id));
        expanded.clear();
        if (!everything) for (const run of data.runs) expanded.add(run.id);
        layout();
        draw();
    });
    const tidy = button("secondary-button", "Tidy up", "Put every checkpoint of this tree back to its automatic place", () => {
        const moved = nodes.filter((node) => data.moved[node.id]).map((node) => node.id);
        for (const id of moved) delete data.moved[id];
        layout();
        draw();
        fit();
        if (moved.length) void save({ moved: Object.fromEntries(moved.map((id) => [id, null])) });
    });
    const close = button("ct-close", "✕", "Close (Esc)", () => hide());
    close.setAttribute("aria-label", "Close the checkpoint tree");
    const picker = el("select", "tp-select ct-picker");
    picker.setAttribute("aria-label", "Which tree to show");
    picker.addEventListener("change", () => open(`${picker.value}/`));
    tools.append(picker, all, tidy, button("secondary-button", "−", "Zoom out", () => setZoom(zoom / 1.25)), zoomText,
        button("secondary-button", "+", "Zoom in", () => setZoom(zoom * 1.25)), button("secondary-button", "Fit", "Show the whole tree", () => fit()), close);
    head.append(title, tools);
    const status = el("div", "ct-status");
    status.setAttribute("aria-live", "polite");
    const scroller = el("div", "ct-scroll");
    const sheet = el("div", "ct-sheet");
    const plane = el("div", "ct-plane");
    const lines = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    lines.setAttribute("class", "ct-lines");
    lines.setAttribute("aria-hidden", "true");
    const cards = el("div");
    plane.append(lines, cards);
    sheet.append(plane);
    scroller.append(sheet);
    const detail = el("aside", "ct-detail");
    const main = el("div", "ct-main");
    main.append(scroller, detail);
    panel.append(head, status, main);
    overlay.append(panel);
    document.body.append(overlay);

    const nameOf = (id: string) => data.names[id] ?? "";
    const fileText = (name: string) => (name === "model_bc.pt" ? "imitation only" : name.replace(/\.(pt|pickle)$/, ""));

    /** Which checkpoints get a card, and where the cards go when nobody has moved them. */
    function layout(): void {
        nodes = [];
        const branches = new Map<string, TreeRun[]>();
        const known = new Set(data.runs.map((run) => run.id));
        for (const run of data.runs) if (run.parent && known.has(run.parent.split("/")[0])) branches.set(run.parent, [...(branches.get(run.parent) ?? []), run]);
        for (const list of branches.values()) list.sort((a, b) => a.startedAt - b.startedAt);
        let lanes = 0;
        const place = (run: TreeRun, from: Node | null, column: number, lane: number): void => {
            lanes = Math.max(lanes, lane + 1);
            const add = (node: Omit<Node, "x" | "y" | "lane">): Node => {
                const [dx, dy] = data.moved[node.id] ?? [0, 0];
                const added = { ...node, lane, x: node.column * STEP.x + dx, y: lane * STEP.y + dy };
                nodes.push(added);
                return added;
            };
            let previous = from ?? add({ id: `${run.id}/start`, run, kind: "start", from: null, branch: false, hidden: [], column: column++ });
            // A checkpoint that was continued but deleted since keeps its place in the tree.
            const list = [...run.checkpoints];
            for (const id of branches.keys()) {
                const [owner, name] = id.split("/");
                if (owner === run.id && !list.some((item) => item.name === name)) list.push({ name, x: Number(/\d+/.exec(name)?.[0] ?? 0), reward: null, manual: false });
            }
            const order = (item: TreeCheckpoint) => (item.name === "model_bc.pt" ? -1 : Number(/\d+/.exec(item.name)?.[0] ?? 0));
            list.sort((a, b) => order(a) - order(b));
            const full = expanded.has(run.id) || list.length <= SHORT_RUN;
            const own: Node[] = [];
            let hidden: TreeCheckpoint[] = [];
            list.forEach((checkpoint, index) => {
                const id = `${run.id}/${checkpoint.name}`;
                if (!full && index < list.length - 1 && !checkpoint.manual && !branches.has(id) && !nameOf(id) && !shown.has(id)) { hidden.push(checkpoint); return; }
                previous = add({ id, run, kind: "checkpoint", checkpoint, deleted: !run.checkpoints.includes(checkpoint), from: previous, branch: previous === from, hidden, column: column++ });
                hidden = [];
                own.push(previous);
            });
            if (!own.length && from) add({ id: `${run.id}/none`, run, kind: "none", from, branch: true, hidden: [], column });
            // From the newest back to the oldest, so branches never cross each other.
            for (const node of own.reverse()) {
                (branches.get(node.id) ?? []).forEach((child, index) => {
                    const straight = index === 0 && node === own[0];
                    place(child, node, node.column + 1, straight ? lane : lanes);
                });
            }
        };
        for (const run of data.runs) if (!run.parent || !known.has(run.parent.split("/")[0])) place(run, null, 0, lanes);
    }

    function draw(): void {
        const minX = Math.min(0, ...nodes.map((node) => node.x)), minY = Math.min(0, ...nodes.map((node) => node.y));
        const before = origin;
        origin = { x: MARGIN - minX, y: MARGIN - minY };
        const width = Math.max(...nodes.map((node) => node.x), 0) + CARD.width + origin.x + MARGIN;
        const height = Math.max(...nodes.map((node) => node.y), 0) + CARD.height + origin.y + MARGIN;
        plane.style.width = `${width}px`;
        plane.style.height = `${height}px`;
        plane.style.transform = `scale(${zoom})`;
        sheet.style.width = `${width * zoom}px`;
        sheet.style.height = `${height * zoom}px`;
        zoomText.textContent = `${Math.round(zoom * 100)} %`;
        const focused = (document.activeElement as HTMLElement | null)?.dataset.node;
        cards.replaceChildren(...nodes.map(card), ...nodes.filter((node) => node.hidden.length).map(moreChip));
        if (focused) cards.querySelector<HTMLElement>(`[data-node="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
        drawLines();
        // The sheet grew to the left or top: keep what is visible where it was.
        scroller.scrollLeft += (origin.x - before.x) * zoom;
        scroller.scrollTop += (origin.y - before.y) * zoom;
        all.hidden = data.runs.every((run) => run.checkpoints.length <= SHORT_RUN);
        all.textContent = data.runs.every((run) => expanded.has(run.id)) ? "Fewer checkpoints" : "All checkpoints";
        tidy.disabled = !nodes.some((node) => data.moved[node.id]);
    }
    function drawLines(): void {
        const path = (node: Node) => {
            const from = node.from!, x1 = from.x + CARD.width + origin.x, y1 = from.y + CARD.height / 2 + origin.y, x2 = node.x + origin.x, y2 = node.y + CARD.height / 2 + origin.y;
            const bend = Math.max(28, Math.abs(x2 - x1) / 2);
            return `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
        };
        lines.replaceChildren(...nodes.filter((node) => node.from).map((node) => {
            const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
            line.setAttribute("d", path(node));
            if (node.branch) line.setAttribute("class", "branch");
            return line;
        }));
        for (const more of cards.querySelectorAll<HTMLElement>(".ct-more")) {
            const node = nodes.find((item) => item.id === more.dataset.before)!;
            more.style.left = `${(node.from!.x + CARD.width + node.x) / 2 + origin.x}px`;
            more.style.top = `${(node.from!.y + node.y + CARD.height) / 2 + origin.y}px`;
        }
    }

    function moreChip(node: Node): HTMLElement {
        const count = node.hidden.length;
        const more = button("ct-more", `+${count}`, `Show ${count} more checkpoint${count === 1 ? "" : "s"} of “${node.run.name}”`, () => { expanded.add(node.run.id); layout(); draw(); });
        more.dataset.before = node.id;
        return more;
    }
    function card(node: Node): HTMLElement {
        const box = el("div", "ct-node");
        const move = () => { box.style.left = `${node.x + origin.x}px`; box.style.top = `${node.y + origin.y}px`; };
        move();
        const first = node.kind !== "checkpoint" || node.branch || node.from?.kind === "start";
        if (first && node.kind !== "start") {
            const label = el("span", `ct-run${node.run.live ? " live" : ""}`, `${node.run.live ? "● " : ""}${node.run.name}`);
            label.dataset.tip = `${node.run.name} · ${node.run.where}${node.run.status && node.run.status !== node.run.where ? ` · ${node.run.status}` : ""}${node.run.demonstrations ? ` · imitates ${node.run.demonstrations} demonstration${node.run.demonstrations === 1 ? "" : "s"}` : ""}`;
            box.append(label);
        }
        if (node.kind !== "checkpoint") {
            box.append(el("div", `ct-card ct-${node.kind}`, node.kind === "none" ? (node.run.live ? "no checkpoint yet" : `no checkpoint (${node.run.status})`)
                : node.run.demonstrations ? `Start with ${node.run.demonstrations} demonstration${node.run.demonstrations === 1 ? "" : "s"}` : "Start from scratch"));
            return box;
        }
        const checkpoint = node.checkpoint!, name = nameOf(node.id);
        const face = el("button", `ct-card${node.id === selected ? " selected" : ""}${node.deleted ? " deleted" : ""}`);
        face.type = "button";
        face.dataset.node = node.id;
        face.setAttribute("aria-pressed", String(node.id === selected));
        const facts = node.deleted ? "deleted" : checkpoint.reward !== null ? `reward ${deps.format(checkpoint.reward)}` : `iteration ${checkpoint.x}`;
        face.append(el("strong", "", `${checkpoint.manual ? "◆ " : ""}${name || fileText(checkpoint.name)}`), el("span", "", name ? `${fileText(checkpoint.name)} · ${facts}` : facts));
        face.addEventListener("keydown", (event) => {
            const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
            if (event.key === "F2") { event.preventDefault(); select(node.id); renameField()?.select(); }
            if (!direction) return;
            event.preventDefault();
            const next = neighbour(node, direction[0], direction[1]);
            if (next) { select(next.id); reveal(next.id, true); }
        });
        face.addEventListener("dblclick", () => { if (!node.deleted) renameField()?.select(); });
        face.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            const start = { x: event.clientX, y: event.clientY };
            const group = event.shiftKey ? [node, ...after(node)] : [node];
            const at = group.map((item) => ({ item, x: item.x, y: item.y }));
            let moved = false;
            face.setPointerCapture(event.pointerId);
            const drag = (next: PointerEvent) => {
                const dx = (next.clientX - start.x) / zoom, dy = (next.clientY - start.y) / zoom;
                if (!moved && Math.hypot(next.clientX - start.x, next.clientY - start.y) < 5) return;
                moved = busy = true;
                face.classList.add("dragging");
                for (const entry of at) { entry.item.x = entry.x + dx; entry.item.y = entry.y + dy; placeCard(entry.item); }
                drawLines();
            };
            const end = (last: PointerEvent) => {
                face.removeEventListener("pointermove", drag);
                face.removeEventListener("pointerup", end);
                face.removeEventListener("pointercancel", end);
                busy = false;
                if (!moved) { if (last.type === "pointerup") select(node.id); return; }
                const change: Record<string, [number, number]> = {};
                for (const { item } of at) change[item.id] = [Math.round(item.x - item.column * STEP.x), Math.round(item.y - item.lane * STEP.y)];
                Object.assign(data.moved, change);
                draw();
                void save({ moved: change });
            };
            face.addEventListener("pointermove", drag);
            face.addEventListener("pointerup", end);
            face.addEventListener("pointercancel", end);
        });
        // The keyboard has no pointer events; pointer clicks are handled above.
        face.addEventListener("click", (event) => { if (event.detail === 0) select(node.id); });
        box.append(face);
        return box;
    }
    function placeCard(node: Node): void {
        const box = cards.querySelector<HTMLElement>(`[data-node="${CSS.escape(node.id)}"]`)?.parentElement;
        if (box) { box.style.left = `${node.x + origin.x}px`; box.style.top = `${node.y + origin.y}px`; }
    }
    /** Every checkpoint that came from this one. */
    function after(node: Node): Node[] {
        return nodes.filter((item) => item.kind === "checkpoint" && item.from === node).flatMap((item) => [item, ...after(item)]);
    }
    function neighbour(node: Node, dx: number, dy: number): Node | null {
        let best: Node | null = null, distance = Number.POSITIVE_INFINITY;
        for (const other of nodes) {
            const along = (other.x - node.x) * dx + (other.y - node.y) * dy, across = Math.abs((other.x - node.x) * dy) + Math.abs((other.y - node.y) * dx);
            if (other === node || other.kind !== "checkpoint" || along <= 1) continue;
            if (along + 2 * across < distance) { distance = along + 2 * across; best = other; }
        }
        return best;
    }

    function select(id: string): void {
        selected = id;
        shown.add(id);
        for (const face of cards.querySelectorAll<HTMLElement>("[data-node]")) {
            face.classList.toggle("selected", face.dataset.node === id);
            face.setAttribute("aria-pressed", String(face.dataset.node === id));
        }
        drawDetail();
    }
    const renameField = () => detail.querySelector<HTMLInputElement>("input");
    function drawDetail(): void {
        const node = nodes.find((item) => item.id === selected && item.kind === "checkpoint");
        detail.replaceChildren();
        if (!node) { detail.append(el("p", "ct-hint", "Click a checkpoint in the tree.")); return; }
        const { run } = node, checkpoint = node.checkpoint!;
        detail.append(el("strong", "ct-detail-title", nameOf(node.id) || checkpoint.name));
        const form = el("form", "ct-rename");
        const input = el("input");
        input.maxLength = 60;
        input.value = nameOf(node.id);
        input.placeholder = checkpoint.name;
        input.setAttribute("aria-label", "Name of this checkpoint");
        const keep = el("button", "secondary-button", "Rename");
        keep.type = "submit";
        keep.disabled = true;
        input.addEventListener("input", () => { keep.disabled = input.value.trim() === nameOf(node.id); });
        input.addEventListener("keydown", (event) => { if (event.key === "Escape" && !keep.disabled) { event.stopPropagation(); input.value = nameOf(node.id); keep.disabled = true; } });
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            const name = input.value.trim().replace(/\s+/g, " "), old = nameOf(node.id);
            if (name === old) return;
            if (name) data.names[node.id] = name; else delete data.names[node.id];
            input.blur();
            draw();
            drawDetail();
            void save({ names: { [node.id]: name || null } }).then((done) => {
                if (done) return;
                if (old) data.names[node.id] = old; else delete data.names[node.id];
                draw();
                drawDetail();
            });
        });
        form.append(input, keep);
        if (!node.deleted) detail.append(form, el("p", "ct-hint", "The file keeps its name; leave the field empty to remove yours."));
        const facts = el("dl");
        const fact = (name: string, value: string) => { if (value) facts.append(el("dt", "", name), el("dd", "", value)); };
        const children = data.runs.filter((item) => item.parent === node.id);
        fact("Run", run.name);
        fact("Trained on", `${run.where}${run.status && run.status !== run.where ? ` · ${run.status}` : ""}`);
        fact("Started", run.startedAt ? new Date(run.startedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "");
        fact("File", checkpoint.name);
        fact("Iteration", node.deleted ? "" : `${checkpoint.x} of this run`);
        fact("Reward", checkpoint.reward === null ? "" : deps.format(checkpoint.reward));
        fact("Continues", run.parent ? nameOf(run.parent) || run.parent.split("/")[1] : "");
        fact("Continued by", children.map((item) => item.name).join(", "));
        detail.append(facts);
        if (node.deleted) { detail.append(el("p", "ct-hint", "This checkpoint has been deleted. It stays in the tree because other runs continued it.")); return; }
        const actions = el("div", "ct-actions");
        const act = (text: string, tip: string, run_: () => void, main = false) => {
            const item = button(main ? "apply-button" : "secondary-button", text, tip, () => { hide(); run_(); });
            item.disabled = !run.listed;
            actions.append(item);
        };
        if (run.trainable) act("Train further", "Fills in the training form so that a new run continues this checkpoint", () => deps.trainFurther(run, checkpoint.name), true);
        if (run.playable) act("Play in the simulation", "Loads this policy into the live simulation", () => deps.play(run, checkpoint.name));
        act("Show in the list", "Closes the tree and shows this run with its curve and checkpoints", () => deps.showInList(run, checkpoint.name));
        detail.append(actions);
        if (!run.listed) detail.append(el("p", "ct-hint", "The website no longer keeps this RunPod run, so it can only be looked at here."));
    }

    async function save(change: Parameters<TreeDeps["save"]>[0]): Promise<boolean> {
        try {
            await deps.save(change);
            status.replaceChildren();
            return true;
        } catch (error) {
            status.replaceChildren(el("span", "ct-error", error instanceof TypeError ? "Not saved: the home PC, which keeps names and positions, cannot be reached right now."
                : `Not saved: ${error instanceof Error ? error.message : "unknown error"}`));
            return false;
        }
    }
    function setZoom(next: number): void {
        const old = zoom;
        zoom = Math.min(2, Math.max(0.25, next));
        const middle = { x: (scroller.scrollLeft + scroller.clientWidth / 2) / old, y: (scroller.scrollTop + scroller.clientHeight / 2) / old };
        draw();
        scroller.scrollLeft = middle.x * zoom - scroller.clientWidth / 2;
        scroller.scrollTop = middle.y * zoom - scroller.clientHeight / 2;
    }
    function fit(): void {
        zoom = 1;
        draw();
        zoom = Math.min(1, Math.max(0.25, Math.min(scroller.clientWidth / plane.offsetWidth, scroller.clientHeight / plane.offsetHeight) * 0.99));
        draw();
    }
    function reveal(id: string, focus: boolean): void {
        const face = cards.querySelector<HTMLElement>(`[data-node="${CSS.escape(id)}"]`);
        if (!face) return;
        const box = face.getBoundingClientRect(), view = scroller.getBoundingClientRect();
        if (box.left < view.left + 20 || box.right > view.right - 20) scroller.scrollLeft += box.left + box.width / 2 - view.left - view.width / 2;
        if (box.top < view.top + 30 || box.bottom > view.bottom - 20) scroller.scrollTop += box.top + box.height / 2 - view.top - view.height / 2;
        if (focus) face.focus({ preventScroll: true });
    }

    // Dragging the empty background moves the view.
    scroller.addEventListener("pointerdown", (event) => {
        if (event.button !== 0 || event.pointerType === "touch" || (event.target as Element).closest("button")) return;
        const box = scroller.getBoundingClientRect();
        if (event.clientX > box.left + scroller.clientWidth || event.clientY > box.top + scroller.clientHeight) return; // the scroll bar
        const start = { x: event.clientX + scroller.scrollLeft, y: event.clientY + scroller.scrollTop };
        scroller.setPointerCapture(event.pointerId);
        scroller.classList.add("panning");
        const pan = (next: PointerEvent) => { scroller.scrollLeft = start.x - next.clientX; scroller.scrollTop = start.y - next.clientY; };
        const end = () => { scroller.classList.remove("panning"); scroller.removeEventListener("pointermove", pan); scroller.removeEventListener("pointerup", end); scroller.removeEventListener("pointercancel", end); };
        scroller.addEventListener("pointermove", pan);
        scroller.addEventListener("pointerup", end);
        scroller.addEventListener("pointercancel", end);
    });
    overlay.addEventListener("pointerdown", (event) => { if (event.target === overlay) hide(); });
    overlay.addEventListener("keydown", (event) => {
        event.stopPropagation(); // keys here are not meant for the simulation behind
        if (event.key === "Escape") hide();
    });

    function hide(): void {
        window.clearInterval(timer);
        overlay.hidden = true;
        const app = document.querySelector<HTMLElement>("#app");
        if (app) app.inert = false;
        returnTo?.focus({ preventScroll: true });
    }
    let round = 0;
    async function refresh(id: string, first: boolean): Promise<void> {
        const mine = first ? ++round : round, since = Date.now();
        if (first) status.replaceChildren(waitMeter({ title: "Loading the tree", reason: "Collecting all runs and what each one continued.", since, seconds: expected("tree:load", 2) }));
        try {
            const next = await deps.load(id);
            if (mine !== round || overlay.hidden || busy) return;
            if (first) learnDuration("tree:load", (Date.now() - since) / 1000);
            const changed = first || JSON.stringify([next.runs, next.names, next.moved]) !== JSON.stringify([data.runs, data.names, data.moved]);
            data = next;
            if (first || next.note) status.replaceChildren(...(next.note ? [el("span", "ct-error", next.note)] : []));
            if (!changed) return;
            const root = rootOf(new Map(data.runs.map((run) => [run.id, run])), data.runs[0]?.id ?? id);
            picker.replaceChildren(...data.trees.map((item) => new Option(item.label, item.root)));
            picker.value = root;
            layout();
            if (first) {
                fit();
                // A large tree starts readable at the chosen checkpoint instead of tiny.
                if (zoom < 0.6) { zoom = 0.8; draw(); }
                // Without a file name (its list was not loaded yet) the run's newest checkpoint is meant.
                const target = nodes.some((node) => node.id === id) ? id : nodes.filter((node) => node.kind === "checkpoint" && node.run.id === id.split("/")[0]).at(-1)?.id ?? "";
                select(target);
                reveal(target, true);
            } else {
                draw();
                if (document.activeElement !== renameField()) drawDetail();
            }
        } catch (error) {
            if (mine === round && first) status.replaceChildren(el("span", "ct-error", error instanceof Error ? error.message : "The tree could not be loaded."));
        }
    }
    function open(id: string): void {
        if (overlay.hidden) returnTo = document.activeElement as HTMLElement | null;
        const app = document.querySelector<HTMLElement>("#app");
        if (app) app.inert = true;
        data = { runs: [], names: {}, moved: {}, trees: [] };
        nodes = [];
        selected = id;
        shown.clear();
        shown.add(id);
        expanded.clear();
        cards.replaceChildren();
        lines.replaceChildren();
        detail.replaceChildren();
        overlay.hidden = false;
        close.focus({ preventScroll: true });
        void refresh(id, true);
        window.clearInterval(timer);
        // A running training adds checkpoints while the tree is open.
        timer = window.setInterval(() => { if (!busy && document.visibilityState === "visible" && data.runs.some((run) => run.live)) void refresh(id, false); }, 8000);
    }
    return { open };
}
