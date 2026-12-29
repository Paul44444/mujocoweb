// The page's own controls as a list the assistant can read and use: everything a visitor
// can click, choose or type, without the assistant panel itself and without password fields.

const SELECTOR = "button, a[href], input, select, textarea, summary, [role=button], [role=tab]";
const known = new Map<number, HTMLElement>();
let next = 1;

const squash = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

function nameOf(node: HTMLElement): string {
    const label = "labels" in node ? (node as HTMLInputElement).labels?.[0]?.textContent : "";
    const own = node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement ? "" : node.textContent;
    return [node.getAttribute("aria-label"), label, own, node.getAttribute("placeholder"), node.dataset.tip, node.title].map(squash).find(Boolean)?.slice(0, 90) ?? "";
}
function placeOf(node: HTMLElement): string {
    const area = node.closest<HTMLElement>("[role=dialog], section, aside, form, header, main");
    return squash(area?.getAttribute("aria-label") || area?.querySelector("h1, h2, h3, h4, strong")?.textContent).slice(0, 50);
}
function usable(node: HTMLElement): boolean {
    if (node.closest("#aiAssistantPanel, #aiAssistantLauncher, [inert]")) return false;
    if (node instanceof HTMLInputElement && ["password", "file", "hidden"].includes(node.type)) return false;
    return node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && node.getBoundingClientRect().width > 0;
}
function stateOf(node: HTMLElement): string {
    const parts: string[] = [];
    if (node instanceof HTMLSelectElement) {
        const options = [...node.options].slice(0, 40).map((option) => option.label.trim());
        parts.push(`chosen "${node.selectedOptions[0]?.label.trim() ?? ""}"`, `options: ${options.join(" / ")}`);
    } else if (node instanceof HTMLInputElement && ["checkbox", "radio"].includes(node.type)) parts.push(node.checked ? "checked" : "not checked");
    else if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) parts.push(`value "${node.value.slice(0, 120)}"`);
    const pressed = node.getAttribute("aria-pressed") ?? node.getAttribute("aria-expanded") ?? node.getAttribute("aria-selected");
    if (pressed) parts.push(pressed === "true" ? "on" : "off");
    if ((node as HTMLButtonElement).disabled) parts.push("disabled");
    return parts.join(", ");
}

export function listControls(filter = ""): string {
    const refs = new Map([...known].map(([ref, node]) => [node, ref]));
    known.clear();
    const lines: string[] = [];
    for (const node of document.querySelectorAll<HTMLElement>(SELECTOR)) {
        if (!usable(node)) continue;
        const ref = refs.get(node) ?? next++;
        known.set(ref, node);
        const line = `${ref} | ${node.tagName.toLowerCase()} | ${nameOf(node)} | ${stateOf(node)} | in: ${placeOf(node)}`;
        if (!filter || line.toLowerCase().includes(filter.toLowerCase())) lines.push(line);
    }
    return lines.length ? `ref | kind | name | state | area\n${lines.join("\n")}` : "No visible control matches. Try without a filter.";
}

function find(ref: unknown): HTMLElement {
    const node = known.get(Number(ref));
    if (!node?.isConnected || !usable(node)) throw new Error("This control is not on the page any more. List the controls again.");
    return node;
}
const settle = (): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, 700));

export async function clickControl(ref: unknown): Promise<string> {
    const node = find(ref);
    if ((node as HTMLButtonElement).disabled) throw new Error(`“${nameOf(node)}” is disabled right now.`);
    const name = nameOf(node);
    node.click();
    await settle();
    return `Clicked “${name}”.${node.isConnected ? ` It is now: ${stateOf(node) || "unchanged"}.` : ""}`;
}

export async function setControl(ref: unknown, value: unknown): Promise<string> {
    const node = find(ref);
    if (node instanceof HTMLSelectElement) {
        const wanted = String(value).trim().toLowerCase();
        const option = [...node.options].find((item) => item.value.toLowerCase() === wanted || item.label.trim().toLowerCase() === wanted);
        if (!option) throw new Error(`There is no option “${String(value)}”. ${stateOf(node)}`);
        node.value = option.value;
    } else if (node instanceof HTMLInputElement && ["checkbox", "radio"].includes(node.type)) {
        const on = value === true || ["true", "on", "yes", "1"].includes(String(value).toLowerCase());
        if (node.checked !== on) node.click();
        await settle();
        return `“${nameOf(node)}” is now ${node.checked ? "checked" : "not checked"}.`;
    } else if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) node.value = String(value);
    else throw new Error("This is not a field. Use click.");
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    return `“${nameOf(node)}” is now: ${stateOf(node)}.`;
}
