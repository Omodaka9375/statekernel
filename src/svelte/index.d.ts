import type { StateKernel } from "../store.js";

type Readable<T> = {
  subscribe(run: (value: T) => void): () => void;
};

export function wasmField(
  store: StateKernel,
  fieldName: string,
): Readable<number | string | readonly number[]>;

export function wasmFields(
  store: StateKernel,
  fields: string[],
): Readable<Record<string, number | string | readonly number[]>>;
