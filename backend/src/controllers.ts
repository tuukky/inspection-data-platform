import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req, Res, UseGuards } from "@nestjs/common";
import {
  ApiBearerAuth, ApiBody, ApiOkResponse, ApiOperation, ApiQuery, ApiResponse, ApiTags,
} from "@nestjs/swagger";
import type { Request, Response } from "express";
import { AuthGuard, AuthService, type AuthedRequest } from "./auth.js";
import { InspectionsService } from "./inspections.js";
import { parseListQuery, parseLogin, parseRetry, parseUuidParam } from "./common/validation.js";
import {
  ErrorResponse, EventPage, InspectionDetail, InspectionPage, ListQueryDoc, LoginBody, LoginResponse, RetryBody,
  RetryResponse, StatusResponse, SummaryResponse,
} from "./api.dto.js";
import { Readiness } from "./db.js";

const E401 = ApiResponse({ status: 401, type: ErrorResponse, description: "토큰 없음·만료·오류" });
const E400 = ApiResponse({ status: 400, type: ErrorResponse, description: "허용되지 않은 필드 또는 형식 오류" });
const E404 = ApiResponse({ status: 404, type: ErrorResponse, description: "자사 범위에 없음 (타사 리소스 포함)" });

@ApiTags("auth")
@Controller("api/v1/auth")
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post("login")
  @HttpCode(200)
  @ApiOperation({ summary: "로그인 (IP당 1분 10회 초과 시 429 + Retry-After)" })
  @ApiBody({ type: LoginBody })
  @ApiOkResponse({ type: LoginResponse })
  @ApiResponse({ status: 401, type: ErrorResponse, description: "계정 존재 여부와 무관한 동일 응답" })
  @ApiResponse({ status: 429, type: ErrorResponse })
  @E400
  async login(@Req() req: Request, @Body() body: unknown) {
    this.auth.checkRate(req.socket.remoteAddress ?? "unknown");
    const { email, password } = parseLogin(body);
    return this.auth.login(email, password);
  }
}

@ApiTags("inspections")
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller("api/v1")
export class InspectionsController {
  constructor(@Inject(InspectionsService) private readonly svc: InspectionsService) {}

  @Get("inspections")
  @ApiOperation({ summary: "검사 목록 (received_at, id 내림차순 커서)" })
  @ApiQuery({ type: ListQueryDoc })
  @ApiOkResponse({ type: InspectionPage })
  @E401 @E400
  list(@Req() req: AuthedRequest, @Query() query: unknown) {
    return this.svc.list(req.user, parseListQuery(query));
  }

  @Get("inspections/:id")
  @ApiOkResponse({ type: InspectionDetail })
  @E401 @E400 @E404
  detail(@Req() req: AuthedRequest, @Param("id") id: string) {
    return this.svc.detail(req.user, parseUuidParam(id));
  }

  @Get("inspections/:id/events")
  @ApiOperation({ summary: "상태 전이 이력 (seq 오름차순)" })
  @ApiOkResponse({ type: EventPage })
  @E401 @E400 @E404
  events(@Req() req: AuthedRequest, @Param("id") id: string) {
    return this.svc.events(req.user, parseUuidParam(id));
  }

  @Post("inspections/:id/retry")
  @HttpCode(202)
  @ApiOperation({ summary: "FAILED 작업 수동 재처리 (OPERATOR)" })
  @ApiBody({ type: RetryBody })
  @ApiResponse({ status: 202, type: RetryResponse })
  @ApiResponse({ status: 403, type: ErrorResponse, description: "자사 VIEWER" })
  @ApiResponse({ status: 409, type: ErrorResponse, description: "FAILED가 아니거나 cycle 불일치" })
  @E401 @E400 @E404
  retry(@Req() req: AuthedRequest, @Param("id") id: string, @Body() body: unknown) {
    const inspectionId = parseUuidParam(id);
    const { expectedCycle } = parseRetry(body);
    return this.svc.retry(req.user, inspectionId, expectedCycle, req.requestId);
  }

  @Get("summary")
  @ApiOperation({ summary: "고객사 전체 집계와 분석기 상태" })
  @ApiOkResponse({ type: SummaryResponse })
  @E401
  summary(@Req() req: AuthedRequest) {
    return this.svc.summary(req.user);
  }
}

@ApiTags("health")
@Controller("health")
export class HealthController {
  constructor(@Inject(Readiness) private readonly readiness: Readiness) {}

  @Get("live")
  @ApiOkResponse({ type: StatusResponse })
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  @ApiOkResponse({ type: StatusResponse, description: "DB·마이그레이션·HTTP·TCP 준비" })
  @ApiResponse({ status: 503, type: StatusResponse })
  async ready(@Res({ passthrough: true }) res: Response) {
    const ok = await this.readiness.check();
    res.status(ok ? 200 : 503);
    return { status: ok ? "ready" : "not_ready" };
  }
}
