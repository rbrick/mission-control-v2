/** What fills a rig's live stage: the latest frame, the pier camera, or both side by side. */
export type StageMode = "frame" | "camera" | "split";

export interface StagePref {
  readonly mode: StageMode;
  /** In split view, put the pier camera on the left. */
  readonly swapped: boolean;
}

export const DEFAULT_STAGE: StagePref = { mode: "frame", swapped: false };

const KEY = "discovery_stage_v1";
const MODES: ReadonlyArray<StageMode> = ["frame", "camera", "split"];
// Native has no localStorage; there the choice lasts until the app restarts.
let memory: Record<string, StagePref> = {};

function readAll(): Record<string, StagePref> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    if (raw) memory = JSON.parse(raw) as Record<string, StagePref>;
  } catch {
    // Unreadable or blocked storage: keep what's in memory.
  }
  return memory;
}

export function parseStagePref(value: unknown): StagePref {
  if (typeof value !== "object" || value === null) return DEFAULT_STAGE;
  const { mode, swapped } = value as { mode?: unknown; swapped?: unknown };
  return {
    mode: MODES.includes(mode as StageMode) ? (mode as StageMode) : DEFAULT_STAGE.mode,
    swapped: swapped === true,
  };
}

export function loadStagePref(rigId: string | undefined): StagePref {
  return parseStagePref(readAll()[rigId ?? "default"]);
}

export function saveStagePref(rigId: string | undefined, pref: StagePref): void {
  memory = { ...readAll(), [rigId ?? "default"]: pref };
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(memory));
  } catch {
    // Ignore quota or blocked storage.
  }
}
