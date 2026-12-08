import * as SecureStore from "expo-secure-store";

export interface SavedNodeConnection {
  readonly baseUrl: string;
  readonly token: string;
}

const STORAGE_KEY = "mission_control_connection_v1";
let memoryFallback: SavedNodeConnection | null = null;

export async function loadNodeConnection(): Promise<SavedNodeConnection | null> {
  try {
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    if (!raw) return memoryFallback;
    const parsed = JSON.parse(raw) as Partial<SavedNodeConnection> | null;
    if (
      parsed &&
      typeof parsed.baseUrl === "string" &&
      parsed.baseUrl.trim() !== "" &&
      typeof parsed.token === "string" &&
      parsed.token.trim() !== ""
    ) {
      const value = { baseUrl: parsed.baseUrl.trim(), token: parsed.token.trim() };
      memoryFallback = value;
      return value;
    }
    return memoryFallback;
  } catch {
    return memoryFallback;
  }
}

export async function saveNodeConnection(connection: SavedNodeConnection | null): Promise<void> {
  memoryFallback = connection;
  try {
    if (connection === null) {
      await SecureStore.deleteItemAsync(STORAGE_KEY);
      return;
    }
    await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(connection));
  } catch {
    // Keep memoryFallback when secure store is unavailable on a simulator/dev environment.
  }
}
