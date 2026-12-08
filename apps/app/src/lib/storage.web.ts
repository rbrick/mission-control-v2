import { parseFleet, type SavedFleet } from "./fleet";

export type { SavedFleet, SavedNodeConnection } from "./fleet";

const STORAGE_KEY = "mission_control_fleet_v1";
const LEGACY_KEY = "mission_control_connection_v1";

export async function loadFleet(): Promise<SavedFleet> {
  try {
    const storage = globalThis.localStorage;
    return parseFleet(storage?.getItem(STORAGE_KEY) ?? null, storage?.getItem(LEGACY_KEY) ?? null);
  } catch {
    return parseFleet(null, null);
  }
}

export async function saveFleet(fleet: SavedFleet): Promise<void> {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(fleet));
    globalThis.localStorage?.removeItem(LEGACY_KEY);
  } catch {
    // Ignore storage quota or SSR errors.
  }
}
