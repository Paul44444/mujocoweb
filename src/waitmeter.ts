// One look for every wait: what is happening and why, how long it usually takes,
// a running clock and a bar for the part that has already passed.

export type Wait = {
    title: string;
    reason: string;
    since: number; // client clock, ms
    seconds: number; // expected total
    learn?: string; // name under which the real duration is remembered for the next estimate
};

const STORE = "mujocoweb-wait-times";

function remembered(): Record<string, number> {
    try { return JSON.parse(localStorage.getItem(STORE) ?? "{}") as Record<string, number>; } catch { return {}; }
}
/** How long this took here before, otherwise the given first guess (seconds). */
export function expected(name: string, guess: number): number {
    return remembered()[name] ?? guess;
}
export function learnDuration(name: string, seconds: number): void {
    if (!(seconds > 0 && seconds < 3600)) return;
    const all = remembered();
    all[name] = Math.round((all[name] === undefined ? seconds : (all[name] + seconds) / 2) * 10) / 10;
    try { localStorage.setItem(STORE, JSON.stringify(all)); } catch { /* the first guess stays */ }
}

function clock(seconds: number): string {
    const whole = Math.max(0, Math.round(seconds));
    const minutes = Math.floor(whole / 60);
    return minutes >= 60
        ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(whole % 60).padStart(2, "0")}`
        : `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

function update(meter: HTMLElement): void {
    const total = Math.max(1, Number(meter.dataset.seconds));
    const passed = Math.max(0, (Date.now() - Number(meter.dataset.since)) / 1000);
    const over = passed > total * 1.1 + 2;
    const share = Math.min(100, (passed / total) * 100);
    meter.classList.toggle("over", over);
    const bar = meter.querySelector<HTMLElement>(".wait-bar")!;
    bar.setAttribute("aria-valuenow", String(Math.round(share)));
    (bar.firstElementChild as HTMLElement).style.width = `${share}%`;
    meter.querySelector(".wait-time")!.textContent = over
        ? `${clock(passed)} so far · expected about ${clock(total)}, taking longer than usual`
        : `${clock(passed)} of about ${clock(total)} · ${total - passed < 1 ? "any moment now" : `about ${clock(total - passed)} left`}`;
}

export function waitMeter(wait: Wait): HTMLElement {
    const meter = document.createElement("div");
    meter.className = "wait-meter";
    meter.dataset.since = String(wait.since);
    meter.dataset.seconds = String(wait.seconds);
    const title = document.createElement("strong");
    title.textContent = wait.title;
    const reason = document.createElement("span");
    reason.className = "wait-reason";
    reason.textContent = wait.reason;
    const bar = document.createElement("div");
    bar.className = "wait-bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", wait.title);
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.append(document.createElement("i"));
    const time = document.createElement("span");
    time.className = "wait-time";
    meter.append(title, reason, bar, time);
    update(meter);
    return meter;
}
window.setInterval(() => document.querySelectorAll<HTMLElement>(".wait-meter").forEach(update), 1000);
