import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");
const GEN_SCRIPT = resolve(PROJECT_ROOT, "scripts/gen-schema.js");

describe("schema/drift", () => {
  it("rust-kernel/src/schema_generated.rs is up-to-date with src/schema.js", () => {
    const result = spawnSync(process.execPath, [GEN_SCRIPT, "--check"], {
      encoding: "utf8",
      cwd: PROJECT_ROOT,
    });

    if (result.status !== 0) {
      throw new Error(
        `Schema drift detected. Run 'pnpm gen:schema'.\nstderr:\n${result.stderr}\nstdout:\n${result.stdout}`,
      );
    }

    expect(result.status).toBe(0);
  });
});
