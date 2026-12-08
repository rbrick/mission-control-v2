export interface ParsedConnectLink {
  readonly baseUrl: string;
  readonly token: string;
}

function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

export function parseConnectHash(
  hash: string,
  fallbackOrigin?: string,
): ParsedConnectLink | null {
  const cleanHash = hash.replace(/^#/, "").trim();
  if (!cleanHash) return null;
  const params = new URLSearchParams(cleanHash);
  const token = params.get("token")?.trim();
  if (!token) return null;
  const rawUrl = params.get("url")?.trim() || fallbackOrigin?.trim() || "";
  const baseUrl = normalizeHttpUrl(rawUrl);
  if (!baseUrl) return null;
  return { baseUrl, token };
}

export function parsePastedConnectString(raw: string): ParsedConnectLink | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hash) return null;
    const base = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
    return parseConnectHash(parsed.hash, base);
  } catch {
    return null;
  }
}
