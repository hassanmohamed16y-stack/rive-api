import { Module } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { PrismaModule } from "../prisma/prisma.module";
import { AdminUsersController } from "./admin-users.controller";
import { InternalAuthController } from "./internal-auth.controller";
import { AuthController } from "./auth.controller";
import { PermissionsController } from "./permissions.controller";
import { RolesController } from "./roles.controller";
import { UsersController } from "./users.controller";
import { AuthService } from "./auth.service";
import { PermissionsService } from "./permissions.service";
import { RolesService } from "./roles.service";
import { UsersService } from "./users.service";
import { JwtAuthGuard } from "./jwt-auth.guard";
import { FullAdminGuard } from "./full-admin.guard";
import { JWT_ALGORITHM, resolveJwtSecret } from "./jwt-secret.util";
import { RolesGuard } from "./roles.guard";
import { PermissionsGuard } from "./permissions.guard";
import { JwtStrategy } from "./jwt.strategy";
import { resolveAccessTokenTtlSeconds } from "./access-token-ttl.util";

// Resolved eagerly (and thrown on module load) so the app never boots without
// a real JWT_SECRET outside local development/test environments.
const jwtSecret = resolveJwtSecret();

@Module({
  imports: [
    PrismaModule,
    PassportModule,
    JwtModule.register({
      secret: jwtSecret,
      signOptions: {
        // Seconds, capped at 1 hour whatever JWT_EXPIRATION says (see access-token-ttl.util).
        expiresIn: resolveAccessTokenTtlSeconds(),
        algorithm: JWT_ALGORITHM,
      },
    }),
  ],
  controllers: [
    AuthController,
    InternalAuthController,
    AdminUsersController,
    UsersController,
    RolesController,
    PermissionsController,
  ],
  providers: [
    AuthService,
    UsersService,
    RolesService,
    PermissionsService,
    JwtStrategy,
    JwtAuthGuard,
    FullAdminGuard,
    RolesGuard,
    PermissionsGuard,
  ],
  exports: [
    AuthService,
    UsersService,
    RolesService,
    PermissionsService,
    JwtAuthGuard,
    FullAdminGuard,
    RolesGuard,
    PermissionsGuard,
  ],
})
export class AuthModule {}
