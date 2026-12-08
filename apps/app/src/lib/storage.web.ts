export interface SavedNodeConnection {
  readonly baseUrl: string;
  readonly token: string;
}

const STORAGE_KEY = "mission_control_connection_v1";

export async function loadNodeConnection(): Promise<SavedNodeConnection | null> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedNodeConnection> | null;
    if (
      parsed &&
      typeof parsed.baseUrl === "string" &&
      parsed.baseUrl.trim() !== "" &&
      typeof parsed.token === "string" &&
      parsed.token.trim() !== ""
    ) {
      return { baseUrl: parsed.baseUrl.trim(), token: parsed.token.trim() };
    }
    return null;
  } catch {
    return null;
  }
}

export async function saveNodeConnection(connection: SavedNodeConnection | null): Promise<void> {
  try {
    if (connection === null) {
      globalThis.localStorage?.removeItem(STORAGE_KEY);
      return;
    }
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(connection));
  } catch {
    // Ignore storage quota or SSR errors.
  }
}
