import type { Request, RequestHandler } from 'express';
import { REFRESH_COOKIE } from '../modules/auth/cookies.js';
import { ErrorCode } from '../shared/error-codes.js';
import { CORS_ALLOWED_HEADERS, CORS_MAX_AGE_SECONDS } from '../shared/security.js';

/**
 * Security headers on every response. The API serves JSON only, so the policy forbids loading
 * anything and being framed. HSTS only in production (it is sent over HTTPS there).
 */
export function securityHeaders(options: {
  production: boolean;
  graphiql: boolean;
}): RequestHandler {
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    // GraphiQL (development only) is a page with scripts: no policy for it.
    const graphiqlPage = options.graphiql && req.method === 'GET' && req.path === '/graphql';
    if (!graphiqlPage) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
    }
    if (options.production) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  };
}

/**
 * CORS for /graphql: only the listed origins (the storefront and the dashboard) get CORS headers,
 * with credentials (the refresh cookie). A preflight from any other origin is refused.
 */
export function corsAllowlist(
  origins: readonly string[],
  methods: readonly string[] = ['GET', 'POST', 'OPTIONS'],
): RequestHandler {
  const allowed = new Set(origins);
  return (req, res, next) => {
    const origin = req.get('origin');
    res.vary('Origin');
    const ok = origin !== undefined && allowed.has(origin);
    if (ok) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'x-request-id');
    }
    if (req.method === 'OPTIONS') {
      if (!ok) return void res.status(403).end();
      res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
      res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS.join(', '));
      res.setHeader('Access-Control-Max-Age', String(CORS_MAX_AGE_SECONDS));
      return void res.status(204).end();
    }
    next();
  };
}

const hasRefreshCookie = (req: Request) =>
  typeof (req.cookies as Record<string, unknown> | undefined)?.[REFRESH_COOKIE] === 'string';

/**
 * CSRF protection for requests that carry the refresh cookie (SameSite=None, so a browser sends it
 * from any site). Such a request (other than GET) must be JSON, and if it comes from a browser (an Origin
 * header, sent on every cross-site POST) the origin must be allowed. A JSON POST from another site
 * needs a CORS preflight, which only allowed origins pass. Clients without an Origin (Postman,
 * servers) hold no victim's cookie. Requests without the cookie are not affected.
 */
export function csrfGuard(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, res, next) => {
    // GET runs queries only (Yoga refuses mutations over GET); the cookie is read by mutations.
    if (!hasRefreshCookie(req) || req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.get('origin');
    const json = (req.get('content-type') ?? '').startsWith('application/json');
    if ((origin !== undefined && !allowed.has(origin)) || !json) {
      res.status(403).json({
        errors: [
          {
            message: 'Request refused: cross-site request with the session cookie',
            extensions: { code: ErrorCode.CSRF_REJECTED },
          },
        ],
      });
      return;
    }
    next();
  };
}
