/** The release this app bundle was built from; CI stamps it, so dev builds have none. */
export const APP_VERSION: string | null = process.env.EXPO_PUBLIC_DISCOVERY_VERSION || null;

const parse = (raw: string) => {
  const parts = raw.trim().replace(/^v/, "").split(/[-+]/)[0]!.split(".").map(Number);
  return parts.length === 3 && parts.every(Number.isFinite) ? parts : null;
};

/** Whether `version` is an older release than `than`; false when either can't be read. */
export function isOlder(version: string | undefined | null, than: string | undefined | null): boolean {
  const a = version ? parse(version) : null;
  const b = than ? parse(than) : null;
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** "v0.1.21", or the fallback when there's no version to show. */
export const formatVersion = (version: string | undefined | null, fallback = "unknown") =>
  version ? `v${version.replace(/^v/, "")}` : fallback;
