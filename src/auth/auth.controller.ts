import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
  ForbiddenException,
} from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { AnyAdmin } from "./permissions.decorator";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Request, Response } from "express";
import {
  ACCESS_COOKIE,
  CSRF_COOKIE,
  REFRESH_COOKIE,
  allowedCookieSessionOrigins,
  clearAuthCookies,
  cookieFlags,
  cookiesOf,
  csrfMatchesSession,
  csrfTokenForSession,
  sessionIdOfAccessToken,
  setAuthCookies,
  wantsCookieMode,
} from "./auth-cookies";
import { AuthService } from "./auth.service";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { ConfirmEmailVerificationDto } from "./dto/confirm-email-verification.dto";
import { ForgotPasswordDto } from "./dto/forgot-password.dto";
import { LoginDto } from "./dto/login.dto";
import { RefreshTokenDto } from "./dto/refresh-token.dto";
import { RegisterDto } from "./dto/register.dto";
import { ResetPasswordDto } from "./dto/reset-password.dto";
import { TwoFactorDisableDto } from "./dto/two-factor-disable.dto";
import { TwoFactorEnableDto } from "./dto/two-factor-enable.dto";
import { TwoFactorSetupDto } from "./dto/two-factor-setup.dto";
import { TwoFactorVerifyDto } from "./dto/two-factor-verify.dto";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { Roles } from "./roles.decorator";
import { AllowDuringTwoFactorSetup } from "./two-factor-setup.decorator";
import { RolesGuard } from "./roles.guard";

/**
 * Dashboard mode (header X-Auth-Mode: cookie): the tokens go into HttpOnly cookies and are NOT in the body; the body carries the
 * user and the CSRF value. Without the header nothing changes (Bearer tokens in the body).
 */
function asCookieSession<T extends object>(
  req: Request | undefined,
  res: Response | undefined,
  result: T,
): T | (Omit<T, "accessToken" | "refreshToken"> & { csrfToken: string; authMode: "cookie" }) {
  const tokens = result as { accessToken?: string; refreshToken?: string };
  if (!req || !res || !wantsCookieMode(req) || !tokens.accessToken || !tokens.refreshToken) return result;
  const csrfToken = setAuthCookies(res, { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken });
  const {
    accessToken: _access,
    refreshToken: _refresh,
    ...rest
  } = result as T & { accessToken: string; refreshToken: string };
  void _access;
  void _refresh;
  return { ...rest, csrfToken, authMode: "cookie" as const };
}

/** Only the exact text "true" opens customer registration; unset, empty or anything else keeps it closed. */
export function isCustomerRegistrationEnabled(value: string | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === "true";
}

@ApiTags("auth")
@Controller("api/v1/auth")
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("register")
  @ApiOperation({ summary: "Register a new customer account" })
  @ApiResponse({ status: 201, description: "User registered successfully." })
  @ApiResponse({ status: 403, description: "Customer registration is closed (guest checkout only)." })
  @ApiResponse({ status: 409, description: "User already exists." })
  async register(@Body() dto: RegisterDto) {
    // Launch as guest-only: customer accounts stay closed until the owner sets CUSTOMER_REGISTRATION_ENABLED=true (docs/LAUNCH_PLAN.md).
    if (!isCustomerRegistrationEnabled(process.env.CUSTOMER_REGISTRATION_ENABLED)) {
      throw new ForbiddenException({
        message: "إنشاء الحسابات غير متاح حاليًا. يمكنك إتمام الطلب كضيف.",
        code: "REGISTRATION_CLOSED",
      });
    }
    return this.authService.register(dto);
  }

  @Throttle({ default: { limit: 5, ttl: 900000 } })
  @Post("login")
  @ApiOperation({ summary: "Log in and receive a JWT access token" })
  @ApiResponse({ status: 201, description: "Login successful." })
  @ApiResponse({ status: 401, description: "Invalid credentials." })
  async login(@Body() dto: LoginDto, @Req() req?: Request, @Res({ passthrough: true }) res?: Response) {
    const userAgent = req?.headers?.["user-agent"];
    const result = await this.authService.login(dto, {
      ip: req?.ip,
      userAgent: typeof userAgent === "string" ? userAgent : undefined,
    });
    return asCookieSession(req, res, result);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("session/refresh")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Dashboard session: rotate the refresh cookie and set fresh cookies (needs the CSRF header)",
  })
  @ApiResponse({ status: 200, description: "Cookies renewed; body has the user and the new CSRF value." })
  @ApiResponse({ status: 401, description: "No valid refresh cookie." })
  async sessionRefresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = cookiesOf(req)[REFRESH_COOKIE];
    if (!refreshToken) throw new UnauthorizedException("No session");
    try {
      const pair = await this.authService.refresh(refreshToken);
      const csrfToken = setAuthCookies(res, pair);
      return { user: pair.user, csrfToken, authMode: "cookie" as const };
    } catch (error) {
      clearAuthCookies(res);
      throw error;
    }
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("session/logout")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Dashboard session: revoke the refresh token and clear the cookies (needs the CSRF header)",
  })
  @ApiResponse({ status: 200, description: "Signed out." })
  async sessionLogout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const refreshToken = cookiesOf(req)[REFRESH_COOKIE];
    if (refreshToken) await this.authService.logout(refreshToken);
    clearAuthCookies(res);
    return { loggedOut: true };
  }

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get("session/csrf")
  @ApiOperation({ summary: "Dashboard session: the CSRF value of the current cookie session (after a page reload)" })
  @ApiResponse({ status: 200, description: "The CSRF value." })
  @ApiResponse({ status: 401, description: "No cookie session." })
  async sessionCsrf(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const cookies = cookiesOf(req);
    if (!cookies[CSRF_COOKIE] || !(cookies[ACCESS_COOKIE] || cookies[REFRESH_COOKIE]))
      throw new UnauthorizedException("No session");
    // Only the dashboard may read the CSRF value (P2b-S2-2): script on the store origin must not.
    const origin = req.headers.origin;
    if (typeof origin === "string" && !allowedCookieSessionOrigins().includes(origin))
      throw new ForbiddenException({ message: "Request origin is not allowed", code: "CSRF_ORIGIN" });
    res.setHeader("Cache-Control", "no-store");
    // A session older than this fix still holds a plain value: hand out (and store) one bound to the session (P2b-S2-17).
    const sid = sessionIdOfAccessToken(cookies[ACCESS_COOKIE]);
    if (sid && !csrfMatchesSession(cookies[CSRF_COOKIE], sid)) {
      const bound = csrfTokenForSession(sid);
      const { sameSite, secure } = cookieFlags();
      res.cookie(CSRF_COOKIE, bound, {
        httpOnly: true,
        secure,
        sameSite,
        path: "/api",
        maxAge: 30 * 24 * 60 * 60 * 1000,
      });
      return { csrfToken: bound };
    }
    return { csrfToken: cookies[CSRF_COOKIE] };
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("refresh")
  @ApiOperation({
    summary: "Rotate a refresh token and issue a new token pair",
  })
  @ApiResponse({
    status: 201,
    description: "Token pair refreshed successfully.",
  })
  @ApiResponse({
    status: 401,
    description: "Refresh token is invalid or expired.",
  })
  async refresh(@Body() dto: RefreshTokenDto) {
    return this.authService.refresh(dto.refreshToken);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("logout")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Revoke a refresh token" })
  @ApiResponse({ status: 200, description: "Logout completed successfully." })
  async logout(@Body() dto: RefreshTokenDto) {
    return this.authService.logout(dto.refreshToken);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("verify-email/request")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Generate an email verification token for the current user",
  })
  @ApiResponse({
    status: 201,
    description: "Verification token generated successfully.",
  })
  async requestEmailVerification(@Req() req: Request & { user: { id: string } }) {
    return this.authService.requestEmailVerification(req.user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("verify-email/confirm")
  @ApiOperation({ summary: "Confirm email verification using a token" })
  @ApiResponse({ status: 201, description: "Email verified successfully." })
  async confirmEmailVerification(@Body() dto: ConfirmEmailVerificationDto) {
    return this.authService.confirmEmailVerification(dto.token);
  }

  // Every dashboard page load asks "who am I"; 10/min blocked a busy admin
  // (the live robot hit it 35 times). Still needs a valid login token.
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Get("me")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get the authenticated user profile" })
  @ApiResponse({
    status: 200,
    description: "Current user profile returned successfully.",
  })
  @ApiResponse({ status: 401, description: "Unauthorized." })
  async me(@Req() req: Request & { user: { id: string } }) {
    return this.authService.me(req.user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("change-password")
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Change the authenticated user password and revoke all active refresh tokens",
  })
  @ApiResponse({ status: 200, description: "Password changed successfully." })
  @ApiResponse({ status: 401, description: "Current password is incorrect." })
  async changePassword(@Req() req: Request & { user: { id: string } }, @Body() dto: ChangePasswordDto) {
    return this.authService.changePassword(req.user.id, dto);
  }

  @Throttle({ default: { limit: 3, ttl: 3600000 } })
  @Post("forgot-password")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Request a password reset token via email" })
  @ApiResponse({
    status: 200,
    description: "A generic confirmation message is always returned.",
  })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Throttle({ default: { limit: 3, ttl: 3600000 } })
  @Post("reset-password")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: "Reset the password using a valid password reset token",
  })
  @ApiResponse({ status: 200, description: "Password reset successfully." })
  @ApiResponse({
    status: 400,
    description: "Invalid or expired password reset token.",
  })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.newPassword);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("2fa/setup")
  @AllowDuringTwoFactorSetup()
  @AnyAdmin("Own two-factor settings only: acts on req.user")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Initiate 2FA setup and get TOTP secret and URI" })
  @ApiResponse({
    status: 201,
    description: "2FA setup initiated successfully.",
  })
  @ApiResponse({ status: 409, description: "2FA is already enabled." })
  @ApiResponse({
    status: 503,
    description: "Two-factor authentication is not configured.",
  })
  async setupTwoFactor(@Req() req: Request & { user: { id: string } }, @Body() dto: TwoFactorSetupDto) {
    return this.authService.setupTwoFactor(req.user.id, dto);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("2fa/enable")
  @AllowDuringTwoFactorSetup()
  @AnyAdmin("Own two-factor settings only: acts on req.user")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Enable 2FA using a valid TOTP code" })
  @ApiResponse({
    status: 201,
    description: "2FA enabled successfully and recovery codes returned.",
  })
  @ApiResponse({
    status: 400,
    description: "Invalid code or setup not initiated.",
  })
  @ApiResponse({ status: 409, description: "2FA is already enabled." })
  @ApiResponse({
    status: 503,
    description: "Two-factor authentication is not configured.",
  })
  async enableTwoFactor(@Req() req: Request & { user: { id: string } }, @Body() dto: TwoFactorEnableDto) {
    return this.authService.enableTwoFactor(req.user.id, dto);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("2fa/disable")
  @HttpCode(HttpStatus.OK)
  @AnyAdmin("Own two-factor settings only: acts on req.user")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Disable 2FA requiring current password and code" })
  @ApiResponse({ status: 200, description: "2FA disabled successfully." })
  @ApiResponse({ status: 401, description: "Invalid password or 2FA code." })
  @ApiResponse({
    status: 503,
    description: "Two-factor authentication is not configured.",
  })
  async disableTwoFactor(@Req() req: Request & { user: { id: string } }, @Body() dto: TwoFactorDisableDto) {
    return this.authService.disableTwoFactor(req.user.id, dto);
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("2fa/regenerate-recovery-codes")
  @HttpCode(HttpStatus.OK)
  @AnyAdmin("Own two-factor settings only: acts on req.user")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Regenerate 2FA recovery codes requiring password and code",
  })
  @ApiResponse({
    status: 200,
    description: "New recovery codes generated successfully.",
  })
  @ApiResponse({ status: 401, description: "Invalid password or 2FA code." })
  @ApiResponse({
    status: 503,
    description: "Two-factor authentication is not configured.",
  })
  async regenerateRecoveryCodes(@Req() req: Request & { user: { id: string } }, @Body() dto: TwoFactorDisableDto) {
    return this.authService.regenerateRecoveryCodes(req.user.id, dto);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Get("2fa/status")
  @AllowDuringTwoFactorSetup()
  @AnyAdmin("Own two-factor settings only: acts on req.user")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get current user 2FA status" })
  @ApiResponse({
    status: 200,
    description: "2FA status returned successfully.",
  })
  @ApiResponse({
    status: 503,
    description: "Two-factor authentication is not configured.",
  })
  async getTwoFactorStatus(@Req() req: Request & { user: { id: string } }) {
    return this.authService.getTwoFactorStatus(req.user.id);
  }

  @Throttle({ default: { limit: 5, ttl: 900000 } })
  @Post("2fa/verify")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Verify 2FA login token and TOTP or recovery code" })
  @ApiResponse({
    status: 200,
    description: "2FA login verification successful, token pair returned.",
  })
  @ApiResponse({ status: 401, description: "Invalid 2FA token or code." })
  @ApiResponse({
    status: 403,
    description: "Account locked due to too many failed login attempts.",
  })
  @ApiResponse({
    status: 503,
    description: "Two-factor authentication is not configured.",
  })
  async verifyTwoFactorLogin(
    @Body() dto: TwoFactorVerifyDto,
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    const userAgent = req?.headers?.["user-agent"];
    const result = await this.authService.verifyTwoFactorLogin(dto, {
      ip: req?.ip,
      userAgent: typeof userAgent === "string" ? userAgent : undefined,
    });
    return asCookieSession(req, res, result);
  }

  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Get("sessions")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Devices currently signed in to my account" })
  async sessions(@Req() req: Request & { user: { id: string; sid?: string } }) {
    return this.authService.listSessions(req.user.id, req.user.sid);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("sessions/revoke-others")
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Sign out every other device" })
  async revokeOtherSessions(@Req() req: Request & { user: { id: string; sid?: string } }) {
    return this.authService.revokeOtherSessions(req.user.id, req.user.sid);
  }

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Delete("sessions/:sessionId")
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: "Sign out one device" })
  async revokeSession(
    @Req() req: Request & { user: { id: string; sid?: string } },
    @Param("sessionId") sessionId: string,
  ) {
    const result = await this.authService.revokeSession(req.user.id, sessionId);
    if (!result.revoked) throw new NotFoundException("Session not found");
    return result;
  }
}
