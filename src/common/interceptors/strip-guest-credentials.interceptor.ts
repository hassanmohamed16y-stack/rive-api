import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { Observable } from "rxjs";
import { map } from "rxjs/operators";
import { stripGuestCredentials } from "../utils/strip-guest-credentials";

/** Removes guest order credentials from every response of the controller it decorates (RIV-REV-075). */
@Injectable()
export class StripGuestCredentialsInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body) => stripGuestCredentials(body)));
  }
}
