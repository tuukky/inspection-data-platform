import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { log } from "./logger.js";

type Req = Request & { requestId?: string };

/** X-Request-Id를 붙이고 요청마다 JSON 접근 로그 한 줄을 쓴다. */
export function requestContext(req: Req, res: Response, next: NextFunction): void {
  const requestId = randomUUID();
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  const started = performance.now();
  res.on("finish", () => {
    if (req.path.startsWith("/health/")) return;
    log("info", "http", {
      requestId, method: req.method, path: req.path, status: res.statusCode,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
    });
  });
  next();
}

const STATUS_CODES: Record<number, string> = {
  400: "INVALID_REQUEST", 401: "UNAUTHENTICATED", 403: "FORBIDDEN", 404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT", 413: "PAYLOAD_TOO_LARGE", 415: "UNSUPPORTED_MEDIA_TYPE", 429: "RATE_LIMITED",
};

/** 모든 오류를 {code, message, requestId}로 바꾼다. 내부 정보는 로그에만 남기고 응답에 넣지 않는다. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Req>();
    const res = ctx.getResponse<Response>();
    const requestId = req.requestId ?? randomUUID();
    let status = 500;
    let code = "INTERNAL";
    let message = "서버 오류가 발생했습니다.";
    if (err instanceof ApiError) {
      status = err.getStatus();
      code = err.code;
      message = (err.getResponse() as { message: string }).message;
      for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
    } else if (err instanceof HttpException) {
      status = err.getStatus();
      code = STATUS_CODES[status] ?? (status >= 500 ? "INTERNAL" : "HTTP_ERROR");
      message =
        status === 404 ? "대상을 찾을 수 없습니다." : status === 400 ? "요청 형식이 올바르지 않습니다." : status >= 500 ? message : "요청을 처리할 수 없습니다.";
    } else if (typeof err === "object" && err && "status" in err && (err as { status: number }).status === 400) {
      status = 400; // body-parser: 잘못된 JSON
      code = "INVALID_REQUEST";
      message = "JSON 본문이 올바르지 않습니다.";
    }
    if (status >= 500) log("error", "처리되지 않은 오류", { requestId, error: err instanceof Error ? err.message : String(err) });
    res.status(status).json({ code, message, requestId });
  }
}

/** 모든 API 오류는 {code, message, requestId} 형식. */
export class ApiError extends HttpException {
  constructor(status: number, readonly code: string, message: string, readonly headers: Record<string, string> = {}) {
    super({ code, message }, status);
  }
}

export const unauthorized = () => new ApiError(401, "UNAUTHENTICATED", "인증이 필요합니다.");
export const invalid = (message = "요청 형식이 올바르지 않습니다.") => new ApiError(400, "INVALID_REQUEST", message);
export const notFound = () => new ApiError(404, "NOT_FOUND", "대상을 찾을 수 없습니다.");
export const forbidden = () => new ApiError(403, "FORBIDDEN", "권한이 없습니다.");
export const notRetryable = () => new ApiError(409, "NOT_RETRYABLE", "재처리할 수 없는 상태입니다.");
