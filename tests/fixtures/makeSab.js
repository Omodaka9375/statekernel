import { SAB_SIZE } from "../../src/schema.js";

/**
 * Create a fresh SharedArrayBuffer for testing
 * @returns {SharedArrayBuffer}
 */
export function makeSab() {
  return new SharedArrayBuffer(SAB_SIZE);
}
