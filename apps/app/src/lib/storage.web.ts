import { parseSession, type SavedSession } from "./fleet";

export type { SavedServerConnection, SavedSession } from "./fleet";

const STORAGE_KEY = "mission_control_session_v2";
// Older builds paired with rig nodes directly; those links don't work against a server.
const RETIRED_KEYS = ["mission_control_fleet_v1", "mission_control_connection_v1"];

export async function loadSession(): Promise<SavedSession> {
  try {
    return parseSession(globalThis.localStorage?.getItem(STORAGE_KEY) ?? null);
  } catch {
    return parseSession(null);
  }
}

export async function saveSession(session: SavedSession): Promise<void> {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(session));
    for (const key of RETIRED_KEYS) globalThis.localStorage?.removeItem(key);
  } catch {
    // Ignore storage quota or SSR errors.
  }
}
