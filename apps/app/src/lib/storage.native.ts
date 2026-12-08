import * as SecureStore from "expo-secure-store";

import { EMPTY_SESSION, parseSession, type SavedSession } from "./fleet";

export type { SavedServerConnection, SavedSession } from "./fleet";

const STORAGE_KEY = "mission_control_session_v2";
// Older builds paired with rig nodes directly; those links don't work against a server.
const RETIRED_KEYS = ["mission_control_fleet_v1", "mission_control_connection_v1"];
let memoryFallback: SavedSession = EMPTY_SESSION;

export async function loadSession(): Promise<SavedSession> {
  try {
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    if (!raw) return memoryFallback;
    memoryFallback = parseSession(raw);
    return memoryFallback;
  } catch {
    return memoryFallback;
  }
}

export async function saveSession(session: SavedSession): Promise<void> {
  memoryFallback = session;
  try {
    await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(session));
    for (const key of RETIRED_KEYS) await SecureStore.deleteItemAsync(key);
  } catch {
    // Keep memoryFallback when secure store is unavailable on a simulator/dev environment.
  }
}
