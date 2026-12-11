import * as React from "react";

/** What the Discovery desktop app tells the page about itself (see the desktop's window-chrome.js). */
export interface DesktopShellState {
  readonly version: string;
  readonly autoUpdate: boolean;
  /** False in development builds, which never update themselves. */
  readonly canUpdate: boolean;
}

interface DesktopShell {
  readonly state: DesktopShellState | null;
  readonly setAutoUpdate: (on: boolean) => void;
  readonly checkForUpdates: () => void;
}

function shell(): DesktopShell | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { discoveryDesktop?: DesktopShell }).discoveryDesktop;
}

export function isDesktopShell(): boolean {
  return shell() !== undefined;
}

export function parseDesktopShellState(value: unknown): DesktopShellState | null {
  if (typeof value !== "object" || value === null) return null;
  const { version, autoUpdate, canUpdate } = value as Record<string, unknown>;
  if (typeof version !== "string" || typeof autoUpdate !== "boolean") return null;
  return { version, autoUpdate, canUpdate: canUpdate !== false };
}

/** The desktop app's state and controls, or null when the page isn't running inside it. */
export function useDesktopShell() {
  const [state, setState] = React.useState(() => parseDesktopShellState(shell()?.state));
  React.useEffect(() => {
    if (typeof window === "undefined" || !shell()) return;
    const onState = (event: Event) => setState(parseDesktopShellState((event as CustomEvent).detail));
    window.addEventListener("discovery-desktop", onState);
    setState(parseDesktopShellState(shell()?.state));
    return () => window.removeEventListener("discovery-desktop", onState);
  }, []);
  const desktop = shell();
  if (!desktop || !state) return null;
  return {
    state,
    setAutoUpdate: (on: boolean) => desktop.setAutoUpdate(on),
    checkForUpdates: () => desktop.checkForUpdates(),
  };
}
