import type { Accessor } from "solid-js";
import type { StateKernel } from "../store.js";

export function createWasmField(
  store: StateKernel,
  fieldName: string,
): Accessor<number | string | readonly number[]>;

export function createWasmFields<T extends string[]>(
  store: StateKernel,
  fields: T,
): Record<T[number], number | string | readonly number[]>;
