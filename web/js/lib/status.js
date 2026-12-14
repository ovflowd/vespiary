import { signal } from "@preact/signals";

import { api } from "./api.js";
import { subscribe } from "./live.js";

/**
 * @typedef {object} Status
 * @property {number} now
 * @property {{ id: string, name: string, mode: string, version: string, leader: boolean, draining: boolean }} node
 * @property {{ state: string, at: number | null, nodeId: string | null, [key: string]: any }} orchestrator
 * @property {Record<string, number>} jobs
 * @property {{ open: number }} requests
 * @property {{ pending: number }} approvals
 * @property {{ today: Record<string, number> }} usage
 * @property {{ total: number, draining: number, list: any[] }} nodes
 */

/** GET /status, shared by the navigation badges and the overview; kept fresh by live events. */
export const status = signal(/** @type {Status | null} */ (null));

let started = false;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let timer;

export async function refreshStatus() {
  try {
    const current = await api.get("/status");
    status.value = /** @type {Status} */ (current);
  } catch {
    // The overview shows its own error; the badges just keep their last value.
  }
}

export function trackStatus() {
  if (started) return;
  started = true;
  void refreshStatus();
  subscribe(["job.*", "queue.*", "request.*", "approval.*", "orchestrator.*", "node.*", "leader.changed"], () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refreshStatus(), 400);
  });
  setInterval(() => {
    if (document.visibilityState === "visible") void refreshStatus();
  }, 30_000);
}
