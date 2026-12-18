import { loadConfig } from "./config.js";
import { buildRuntime } from "./app.js";
import { log } from "./common/logger.js";

async function main() {
  const config = loadConfig();
  const rt = await buildRuntime(config);
  const stop = async (signal: string) => {
    log("info", "종료 신호 수신", { signal });
    const force = setTimeout(() => process.exit(1), 9000);
    await rt.shutdown();
    clearTimeout(force);
    process.exit(0);
  };
  process.once("SIGTERM", () => void stop("SIGTERM"));
  process.once("SIGINT", () => void stop("SIGINT"));
}

main().catch((err) => {
  log("error", "기동 실패", { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
