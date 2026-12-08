import * as SecureStore from "expo-secure-store";

import { EMPTY_FLEET, parseFleet, type SavedFleet } from "./fleet";

export type { SavedFleet, SavedNodeConnection } from "./fleet";

const STORAGE_KEY = "mission_control_fleet_v1";
const LEGACY_KEY = "mission_control_connection_v1";
let memoryFallback: SavedFleet = EMPTY_FLEET;

export async function loadFleet(): Promise<SavedFleet> {
  try {
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    const legacy = raw ? null : await SecureStore.getItemAsync(LEGACY_KEY);
    if (!raw && !legacy) return memoryFallback;
    memoryFallback = parseFleet(raw, legacy);
    return memoryFallback;
  } catch {
    return memoryFallback;
  }
}

export async function saveFleet(fleet: SavedFleet): Promise<void> {
  memoryFallback = fleet;
  try {
    await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(fleet));
    await SecureStore.deleteItemAsync(LEGACY_KEY);
  } catch {
    // Keep memoryFallback when secure store is unavailable on a simulator/dev environment.
  }
}
