import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 이 모듈 위치(src 또는 dist)에서 위로 올라가며 처음 존재하는 상대 경로를 찾는다. */
export function findUp(relPaths: string[], from = dirname(fileURLToPath(import.meta.url))): string | null {
  let dir = resolve(from);
  for (;;) {
    for (const rel of relPaths) {
      const p = join(dir, rel);
      if (existsSync(p)) return p;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
