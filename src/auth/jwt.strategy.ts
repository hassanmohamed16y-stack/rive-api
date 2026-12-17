import { Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import { AuthService } from "./auth.service";
import { accessTokenFromCookie } from "./auth-cookies";
import { JWT_ALGORITHM, resolveJwtSecret } from "./jwt-secret.util";

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly logger = new Logger(JwtStrategy.name);

  constructor(private readonly authService: AuthService) {
    super({
      // Bearer header first (storefront, scripts); the HttpOnly cookie is the dashboard's way (auth-cookies.ts).
      jwtFromRequest: ExtractJwt.fromExtractors([ExtractJwt.fromAuthHeaderAsBearerToken(), accessTokenFromCookie]),
      ignoreExpiration: false,
      secretOrKey: resolveJwtSecret(),
      algorithms: [JWT_ALGORITHM],
    });
  }

  async validate(payload: {
    userId?: string;
    sub?: string;
    role?: string;
    email?: string;
    id?: string;
    purpose?: string;
    sid?: string;
  }) {
    if (payload.purpose && payload.purpose !== "access") {
      this.logger.warn(`Rejected JWT: invalid token purpose '${payload.purpose}'`);
      throw new UnauthorizedException("Invalid token payload");
    }

    const userId = payload.userId ?? payload.sub ?? payload.id;
    if (!userId) {
      this.logger.warn("Rejected JWT: payload is missing a user identifier");
      throw new UnauthorizedException("Invalid token payload");
    }

    // WHY: Looking up user status on each request guarantees deactivated or deleted accounts
    // cannot continue accessing protected routes before token expiry.
    const user = await this.authService.validateUser(userId);
    if (!user) {
      this.logger.warn(`Rejected JWT: user ${userId} no longer exists or is inactive`);
      throw new UnauthorizedException("User no longer exists or is inactive");
    }

    // sid = the login session (device) this access token belongs to. A signed-out device
    // (logout, "sign out this device", password reset) stops working at once, not at expiry.
    if (payload.sid && !(await this.authService.isSessionActive(userId, payload.sid))) {
      this.logger.warn(`Rejected JWT: session ${payload.sid} was signed out`);
      throw new UnauthorizedException("Session signed out");
    }
    // `userId` mirrors `id` (see AuthenticatedUser): customer routes read req.user.userId, and
    // without it a logged-in customer's order was saved as a guest order.
    const twoFactorSetupRequired =
      user.role === "ADMIN" && !user.twoFactorEnabledAt && (await this.authService.isTwoFactorEnforced());
    const authenticated = {
      ...user,
      userId: user.id,
      ...(twoFactorSetupRequired ? { twoFactorSetupRequired: true } : {}),
    };
    return payload.sid ? { ...authenticated, sid: payload.sid } : authenticated;
  }
}
