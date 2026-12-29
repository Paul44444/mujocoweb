// The website has one password, asked once per browser. Everything behind it works without any further sign-in.

import { waitMeter } from "./waitmeter";

const TOKEN_KEY = "mujocoweb-builder-token";
let token = "";
try { token = localStorage.getItem(TOKEN_KEY) ?? ""; } catch { /* private window: asked again next time */ }
let ask: () => void = () => undefined;

export const siteToken = (): string => token;

function setToken(value: string): void {
    token = value;
    try {
        if (value) localStorage.setItem(TOKEN_KEY, value);
        else localStorage.removeItem(TOKEN_KEY);
    } catch { /* private window */ }
}

/** The PC no longer knows this browser: ask for the password again. */
export function passwordNeeded(): void {
    setToken("");
    ask();
}

export function initGate(options: {page: HTMLElement; url: (path: string) => string; refreshBackend: () => Promise<void>; entered: () => void}): void {
    const gate = document.createElement("form");
    gate.className = "site-gate";
    gate.innerHTML = `
      <div class="site-gate-box">
        <h1>Virtual Robotics Lab</h1>
        <label for="siteGatePassword">Password</label>
        <div class="site-gate-row">
          <input id="siteGatePassword" type="password" autocomplete="current-password" required />
          <button type="submit">Enter</button>
        </div>
        <p class="site-gate-message" role="status"></p>
      </div>`;
    const field = gate.querySelector("input")!;
    const submit = gate.querySelector("button")!;
    const message = gate.querySelector<HTMLElement>(".site-gate-message")!;

    ask = () => {
        if (gate.isConnected) return;
        options.page.inert = true;
        document.body.append(gate);
        document.documentElement.classList.add("site-locked");
        field.focus();
    };
    const open = () => {
        options.page.inert = false;
        gate.remove();
        document.documentElement.classList.remove("site-locked");
        field.value = "";
        message.textContent = "";
        options.entered();
    };
    const check = async (): Promise<string> => {
        await options.refreshBackend().catch(() => undefined);
        const response = await fetch(options.url("/api/builder/login"), {
            method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({password: field.value}), cache: "no-store",
        });
        const answer = await response.json() as {token?: string; detail?: unknown};
        if (response.ok && answer.token) {
            setToken(answer.token);
            return "";
        }
        return typeof answer.detail === "string" ? answer.detail : `The password could not be checked (${response.status}).`;
    };
    gate.addEventListener("submit", (event) => {
        event.preventDefault();
        submit.disabled = true;
        const meter = waitMeter({title: "Checking the password", reason: "The simulation PC compares it.", since: Date.now(), seconds: 2});
        message.replaceChildren(meter);
        void check()
            .catch(() => "The simulation PC does not answer right now, so the password cannot be checked. It may be off or restarting; please try again in a minute.")
            .then((problem) => {
                submit.disabled = false;
                if (!problem) return open();
                message.textContent = problem;
                field.select();
            });
    });

    if (!token) return ask();
    // A stored token from before may no longer be valid.
    void options.refreshBackend().catch(() => undefined)
        .then(() => fetch(options.url("/api/builder/status"), {headers: {Authorization: `Bearer ${token}`}, cache: "no-store"}))
        .then(async (response) => { if (response.ok && !(await response.json() as {signed_in: boolean}).signed_in) passwordNeeded(); })
        .catch(() => undefined);
}
