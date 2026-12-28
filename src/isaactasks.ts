// The Isaac Lab tasks the website offers. The list comes from the backend, which finds a task
// as soon as its file exists (task_catalog.py), so nothing here names a new task. The last list
// is remembered for the times the home PC is off; a first visit without it gets the list this page was built with.

import fallback from "./isaactasks.fallback.json";

export type TaskInfo = {
    id: string; title: string; name: string; detail: string; row: string; row_detail?: string;
    based_on?: string; tags?: string[]; seconds?: number; trainable: boolean; iterations: number; envs: number;
};

const STORAGE_KEY = "mjw-isaac-tasks";
const FALLBACK = fallback as TaskInfo[];

function valid(value: unknown): value is TaskInfo[] {
    return Array.isArray(value) && value.length > 0 && value.every((task) => typeof task?.id === "string" && typeof task?.title === "string" && typeof task?.name === "string");
}
function stored(): TaskInfo[] {
    try {
        const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
        if (valid(value)) return value;
    } catch { /* private mode or old data */ }
    return FALLBACK;
}

let tasks = stored();
const listeners = new Set<() => void>();

export const isaacTasks = (): readonly TaskInfo[] => tasks;
export const isaacTask = (id: unknown): TaskInfo | undefined => tasks.find((task) => task.id === id);
export function onIsaacTasks(listener: () => void): void { listeners.add(listener); }
export function setIsaacTasks(value: unknown): void {
    if (!valid(value) || JSON.stringify(value) === JSON.stringify(tasks)) return;
    tasks = value;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks)); } catch { /* private mode */ }
    for (const listener of listeners) listener();
}
