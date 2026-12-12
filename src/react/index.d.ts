import type { StateKernel } from "../store.js";

export function useWasmField(
  store: StateKernel,
  fieldName: string,
): number | string | readonly number[];

export function useWasmFields<T extends string[]>(
  store: StateKernel,
  fields: T,
): Record<T[number], number | string | readonly number[]>;
