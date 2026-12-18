// 환경변수 검증. 기동 시 바로 실패하며 값은 로그에 남기지 않는다.
export interface AppConfig {
  databaseUrl: string;
  jwtSecret: string;
  analyzerAddr: string;
  httpPort: number;
  tcpPort: number;
  modelVersion: string;
  workerConcurrency: number;
  workerEnabled: boolean;
}

export const MODEL_VERSION = "demo-peak-v1";

function int(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return def;
  if (!/^\d+$/.test(raw)) throw new Error(`${name}은(는) 정수여야 함`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${name}은(는) [${min}, ${max}] 범위여야 함`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const errors: string[] = [];
  const need = (name: string, minLen = 1) => {
    const v = env[name];
    if (!v || v.length < minLen) errors.push(`${name} 필요${minLen > 1 ? ` (최소 ${minLen}자)` : ""}`);
    return v ?? "";
  };
  const databaseUrl = need("DATABASE_URL");
  const jwtSecret = need("JWT_SECRET", 32);
  const analyzerAddr = need("ANALYZER_ADDR");
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl)) errors.push("DATABASE_URL은 postgresql:// URL이어야 함");
  if (errors.length) throw new Error(`잘못된 환경변수: ${errors.join("; ")}`);
  return {
    databaseUrl,
    jwtSecret,
    analyzerAddr,
    httpPort: int(env, "HTTP_PORT", 18080, 1, 65535),
    tcpPort: int(env, "TCP_PORT", 19001, 1, 65535),
    modelVersion: MODEL_VERSION,
    workerConcurrency: int(env, "WORKER_CONCURRENCY", 2, 1, 16),
    workerEnabled: env.WORKER_ENABLED !== "false",
  };
}

export const APP_CONFIG = Symbol("APP_CONFIG");
