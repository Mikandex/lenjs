import './runtime.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from './app.js';
import { makeAPIKey, hashAPIKey } from './security.js';
import type { SecurityStore } from './services.js';
import type { RequestContext } from './context.js';
import { setCookie, deleteCookie } from './files.js';
import { HttpError } from './errors.js';
import type { UserService } from './auth.js';
type Provider = 'google' | 'github' | 'linkedin';
export interface SocialIdentity {
  provider: Provider;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
}
interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  cookieSecure?: boolean;
  pkce?: boolean;
}
const endpoints = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
    scope: 'openid email profile',
  },
  github: {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    userinfo: 'https://api.github.com/user',
    scope: 'read:user user:email',
  },
  linkedin: {
    authorize: 'https://www.linkedin.com/oauth/v2/authorization',
    token: 'https://www.linkedin.com/oauth/v2/accessToken',
    userinfo: 'https://api.linkedin.com/v2/userinfo',
    scope: 'openid profile email',
  },
};
export class SocialAuth {
  constructor(
    private readonly options: {
      providers: Partial<Record<Provider, ProviderConfig>>;
      store: SecurityStore;
      users?: UserService;
      autoRegister?: boolean;
      onLogin?: (
        identity: SocialIdentity,
        user: unknown,
        request: RequestContext,
      ) => Response | Promise<Response>;
      fetch?: typeof fetch;
    },
  ) {
    for (const [provider, config] of Object.entries(options.providers)) {
      if (
        !Object.hasOwn(endpoints, provider) ||
        !config.clientId ||
        !config.clientSecret
      )
        throw new Error('Invalid social provider configuration');
      const url = new URL(config.redirectUri);
      if (
        url.protocol !== 'https:' &&
        !(
          config.cookieSecure === false &&
          ['localhost', '127.0.0.1'].includes(url.hostname)
        )
      )
        throw new Error(
          'Social callbacks require HTTPS outside local development',
        );
    }
  }
  router(prefix = '/auth'): Router {
    const router = new Router({ prefix, tagName: 'Social Auth' });
    for (const [name, config] of Object.entries(this.options.providers)) {
      const provider = name as Provider,
        providerEndpoints = endpoints[provider],
        cookie = `${config.cookieSecure === false ? '' : '__Host-'}lenjs_social_${provider}_state`;
      router.get(`/${provider}/login`, { auth: null }, async () => {
        const state = makeAPIKey(),
          verifier = makeAPIKey(),
          usePKCE = config.pkce ?? provider === 'google';
        await this.options.store.set(
          `oauth:${hashAPIKey(state)}`,
          JSON.stringify({ provider, verifier }),
          600,
        );
        const url = new URL(providerEndpoints.authorize);
        for (const [key, value] of Object.entries({
          client_id: config.clientId,
          redirect_uri: config.redirectUri,
          response_type: 'code',
          scope: providerEndpoints.scope,
          state,
        }))
          url.searchParams.set(key, value);
        if (usePKCE) {
          url.searchParams.set(
            'code_challenge',
            createHash('sha256').update(verifier).digest('base64url'),
          );
          url.searchParams.set('code_challenge_method', 'S256');
        }
        return setCookie(
          new Response(null, {
            status: 302,
            headers: { location: url.href, 'cache-control': 'no-store' },
          }),
          cookie,
          state,
          {
            secure: config.cookieSecure ?? true,
            maxAge: 600,
            httpOnly: true,
            sameSite: 'Lax',
          },
        );
      });
      router.get(`/${provider}/callback`, { auth: null }, async (request) => {
        const state = request.query.state,
          expected = request.cookies[cookie];
        if (
          typeof state !== 'string' ||
          !/^[A-Za-z0-9_-]{43}$/.test(state) ||
          !expected ||
          Buffer.byteLength(state) !== Buffer.byteLength(expected) ||
          !timingSafeEqual(Buffer.from(state), Buffer.from(expected))
        )
          throw new HttpError(400, 'Invalid OAuth state');
        const stored = await this.options.store.take(
          `oauth:${hashAPIKey(state)}`,
        );
        if (!stored) throw new HttpError(400, 'Expired OAuth state');
        const saved = JSON.parse(stored) as {
          provider: string;
          verifier: string;
        };
        if (
          saved.provider !== provider ||
          typeof request.query.code !== 'string' ||
          request.query.error
        )
          throw new HttpError(400, 'Social authorization failed');
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          code: request.query.code,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
        });
        if (config.pkce ?? provider === 'google')
          form.set('code_verifier', saved.verifier);
        const send = this.options.fetch ?? fetch;
        const tokenResponse = await send(providerEndpoints.token, {
          method: 'POST',
          body: form,
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
        });
        if (!tokenResponse.ok)
          throw new HttpError(502, 'Social token exchange failed');
        const tokenData = (await tokenResponse.json()) as {
          access_token?: string;
        };
        if (!tokenData.access_token)
          throw new HttpError(502, 'Provider did not issue an access token');
        const headers = {
          authorization: `Bearer ${tokenData.access_token}`,
          accept:
            provider === 'github'
              ? 'application/vnd.github+json'
              : 'application/json',
          ...(provider === 'github'
            ? { 'x-github-api-version': '2022-11-28' }
            : {}),
        };
        const profileResponse = await send(providerEndpoints.userinfo, {
          headers,
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
        });
        if (!profileResponse.ok)
          throw new HttpError(502, 'Social profile lookup failed');
        const profile = (await profileResponse.json()) as Record<
          string,
          unknown
        >;
        if (provider === 'github') {
          profile.email = null;
          const emails = await send('https://api.github.com/user/emails', {
            headers,
            signal: AbortSignal.timeout(15000),
            redirect: 'error',
          });
          if (emails.ok) {
            const values = (await emails.json()) as {
              primary: boolean;
              verified: boolean;
              email: string;
            }[];
            const primary = values.find(
              (value) => value.primary && value.verified,
            );
            if (primary) {
              profile.email = primary.email;
              profile.email_verified = true;
            }
          }
        }
        const subject = provider === 'github' ? profile.id : profile.sub;
        if (typeof subject !== 'string' && typeof subject !== 'number')
          throw new HttpError(502, 'Provider identity is missing');
        const identity: SocialIdentity = {
          provider,
          subject: String(subject),
          email: typeof profile.email === 'string' ? profile.email : null,
          emailVerified: profile.email_verified === true,
          name: typeof profile.name === 'string' ? profile.name : '',
        };
        const user = this.options.users
          ? await this.options.users.social(
              identity,
              this.options.autoRegister ?? false,
            )
          : undefined;
        const original = this.options.onLogin
          ? await this.options.onLogin(identity, user, request)
          : Response.json({ identity, ...(user ? { user } : {}) });
        const response = new Response(original.body, {
          status: original.status,
          headers: original.headers,
        });
        response.headers.set('cache-control', 'no-store');
        return deleteCookie(response, cookie, {
          secure: config.cookieSecure ?? true,
        });
      });
    }
    return router;
  }
}
