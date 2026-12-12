import type { StateKernel } from "../store.js";

type DevtoolsHandle = {
  host: HTMLElement;
  dispose(): void;
  toggle(): void;
};

export function mountDevtools(
  store: StateKernel,
  opts?: { autoMount?: boolean },
): DevtoolsHandle;
