// 한 줄 JSON 로그. 키·토큰·비밀번호·샘플 배열은 절대 넘기지 않는다.
type Level = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, string | number | boolean | null | undefined>;

const FORBIDDEN = new Set(["key", "token", "password", "accessToken", "samples", "authorization"]);

export function log(level: Level, msg: string, fields: LogFields = {}): void {
  if (process.env.LOG_SILENT === "1") return;
  const entry: Record<string, unknown> = { time: new Date().toISOString(), level, service: "app", msg };
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && !FORBIDDEN.has(k)) entry[k] = v;
  const line = JSON.stringify(entry);
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}
