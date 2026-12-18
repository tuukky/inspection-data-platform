import { CanActivate, ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import bcrypt from "bcryptjs";
import type { Request } from "express";
import { Db } from "./db.js";
import { ApiError, unauthorized } from "./common/http.js";
import { UUID_RE } from "./common/validation.js";

export const TOKEN_TTL_SEC = 30 * 60;
export type Role = "VIEWER" | "OPERATOR";
export interface AuthUser {
  id: string;
  tenantId: string;
  role: Role;
}
export type AuthedRequest = Request & { user: AuthUser; requestId: string };

// 없는 이메일일 때 비교하는 값. 두 경로 모두 bcrypt 검사 1회로 비용을 맞춘다.
const DUMMY_HASH = bcrypt.hashSync("iidp-no-such-user", 10);

export class LoginRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const t = this.now();
    let w = this.windows.get(key);
    if (!w || t - w.start >= this.windowMs) {
      w = { start: t, count: 0 };
      this.windows.set(key, w);
    }
    w.count++;
    if (this.windows.size > 10_000) this.sweep(t);
    if (w.count <= this.limit) return { allowed: true };
    return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((w.start + this.windowMs - t) / 1000)) };
  }

  private sweep(t: number) {
    for (const [k, w] of this.windows) if (t - w.start >= this.windowMs) this.windows.delete(k);
  }
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(Db) private readonly db: Db,
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(LoginRateLimiter) private readonly limiter: LoginRateLimiter,
  ) {}

  checkRate(ip: string): void {
    const r = this.limiter.hit(ip);
    if (!r.allowed) {
      throw new ApiError(429, "RATE_LIMITED", "로그인 시도가 너무 많습니다. 잠시 후 다시 시도하세요.", {
        "Retry-After": String(r.retryAfterSec),
      });
    }
  }

  async login(email: string, password: string): Promise<{ accessToken: string; expiresIn: number }> {
    const { rows } = await this.db.pool.query<{ id: string; password_hash: string; role: Role }>(
      "SELECT id, password_hash, role FROM users WHERE email = $1",
      [email],
    );
    const ok = await bcrypt.compare(password, rows[0]?.password_hash ?? DUMMY_HASH);
    if (!rows[0] || !ok) throw new ApiError(401, "INVALID_CREDENTIALS", "이메일 또는 비밀번호가 올바르지 않습니다.");
    // `role`은 화면 표시용 정보일 뿐이며, 권한은 항상 DB에서 사용자를 다시 읽어 판단한다.
    const accessToken = await this.jwt.signAsync(
      { sub: rows[0].id, role: rows[0].role },
      { expiresIn: TOKEN_TTL_SEC, algorithm: "HS256" },
    );
    return { accessToken, expiresIn: TOKEN_TTL_SEC };
  }

  /** 토큰은 신원만 증명한다. 고객사와 역할은 매 요청 DB에서 새로 읽는다. */
  async resolve(authorization: string | undefined): Promise<AuthUser> {
    const m = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization ?? "");
    if (!m) throw unauthorized();
    let sub: unknown;
    try {
      sub = (await this.jwt.verifyAsync<{ sub: string }>(m[1], { algorithms: ["HS256"] })).sub;
    } catch {
      throw unauthorized();
    }
    if (typeof sub !== "string" || !UUID_RE.test(sub)) throw unauthorized();
    const { rows } = await this.db.pool.query<{ id: string; tenant_id: string; role: Role }>(
      "SELECT id, tenant_id, role FROM users WHERE id = $1",
      [sub],
    );
    if (!rows[0]) throw unauthorized();
    return { id: rows[0].id, tenantId: rows[0].tenant_id, role: rows[0].role };
  }
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    req.user = await this.auth.resolve(req.headers.authorization);
    return true;
  }
}
