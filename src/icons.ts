// Small stroke icons (24x24, Lucide style) for icon-only toolbar buttons.
const PATHS: Record<string, string> = {
    load: '<path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
    pin: '<path d="M12 17v5"/><path d="M9 3h6l-1 7 4 3v3H6v-3l4-3Z"/>',
    tree: '<circle cx="5" cy="12" r="2.5"/><circle cx="19" cy="5" r="2.5"/><circle cx="19" cy="19" r="2.5"/><path d="M7.5 12h3.5"/><path d="M16.5 5H14a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h2.5"/>',
    checkpoint: '<path d="M5 22V4"/><path d="M5 4h13l-3 4.5L18 13H5"/>',
    policy: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
    code: '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>',
    training: '<path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    record: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/>',
    monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    reset: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    maximize: '<path d="M8 3H3v5"/><path d="M16 3h5v5"/><path d="M21 16v5h-5"/><path d="M3 16v5h5"/>',
    minimize: '<path d="M3 8h5V3"/><path d="M21 8h-5V3"/><path d="M16 21v-5h5"/><path d="M8 21v-5H3"/>',
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    focus: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/>',
};

export function icon(name: keyof typeof PATHS | string): string {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] ?? ""}</svg>`;
}

// One shared tooltip for every element with data-tip. It appears quickly on hover
// or keyboard focus and is positioned in the viewport, so overflow never clips it.
export function initTooltips(): void {
    const tip = document.createElement("div");
    tip.className = "ui-tooltip";
    tip.setAttribute("role", "tooltip");
    tip.hidden = true;
    document.body.append(tip);
    let current: HTMLElement | null = null;
    let timer = 0;

    const show = (target: HTMLElement) => {
        const text = target.dataset.tip;
        if (!text) return;
        tip.textContent = text;
        (document.fullscreenElement ?? document.body).append(tip);
        tip.hidden = false;
        const r = target.getBoundingClientRect();
        const t = tip.getBoundingClientRect();
        let left = r.left + r.width / 2 - t.width / 2;
        left = Math.max(8, Math.min(left, window.innerWidth - t.width - 8));
        let top = r.bottom + 8;
        if (top + t.height > window.innerHeight - 8) top = r.top - t.height - 8;
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
    };
    const hide = () => {
        window.clearTimeout(timer);
        current = null;
        tip.hidden = true;
    };
    const enter = (event: Event) => {
        const target = (event.target as Element | null)?.closest<HTMLElement>("[data-tip]");
        if (!target || target === current) return;
        current = target;
        window.clearTimeout(timer);
        timer = window.setTimeout(() => current === target && show(target), 180);
    };
    document.addEventListener("pointerover", enter);
    document.addEventListener("focusin", enter);
    document.addEventListener("pointerout", (event) => {
        const to = (event as PointerEvent).relatedTarget as Element | null;
        if (current && (!to || !current.contains(to))) hide();
    });
    document.addEventListener("focusout", hide);
    document.addEventListener("pointerdown", hide);
    window.addEventListener("scroll", hide, true);
}
