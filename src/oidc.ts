import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from 'jose';
import type { JSONWebKeySet } from 'jose';
import type { Authenticator } from './security.js';
import type { RequestContext } from './context.js';
import { HttpError } from './errors.js';
export function OIDCAuth(options: {
  issuer: string;
  audience: string | string[];
  jwksUri?: string;
  jwks?: JSONWebKeySet;
  algorithms?: string[];
  allowInsecureHTTP?: boolean;
}): Authenticator {
  const algorithms = options.algorithms ?? ['RS256', 'ES256'];
  if (
    !algorithms.length ||
    algorithms.some(
      (algorithm) =>
        ![
          'RS256',
          'RS384',
          'RS512',
          'PS256',
          'PS384',
          'PS512',
          'ES256',
          'ES384',
          'ES512',
          'EdDSA',
        ].includes(algorithm),
    )
  )
    throw new Error('OIDC requires supported asymmetric algorithms');
  const secure = (value: string) => {
    const url = new URL(value);
    if (
      url.username ||
      url.password ||
      url.hash ||
      (!options.allowInsecureHTTP && url.protocol !== 'https:') ||
      !['http:', 'https:'].includes(url.protocol)
    )
      throw new Error('OIDC endpoints must use HTTPS');
    return url;
  };
  secure(options.issuer);
  let keys:
    | ReturnType<typeof createLocalJWKSet>
    | ReturnType<typeof createRemoteJWKSet>
    | undefined = options.jwks ? createLocalJWKSet(options.jwks) : undefined;
  let loading: Promise<void> | undefined;
  const load = () =>
    (loading ??= (async () => {
      if (keys) return;
      let uri = options.jwksUri;
      if (!uri) {
        const response = await fetch(
          secure(
            options.issuer.replace(/\/$/, '') +
              '/.well-known/openid-configuration',
          ),
          { signal: AbortSignal.timeout(5000), redirect: 'error' },
        );
        if (!response.ok) throw new Error('OIDC discovery failed');
        const data = (await response.json()) as {
          issuer?: string;
          jwks_uri?: string;
        };
        if (data.issuer !== options.issuer || !data.jwks_uri)
          throw new Error('OIDC issuer mismatch');
        uri = data.jwks_uri;
      }
      keys = createRemoteJWKSet(secure(uri), { timeoutDuration: 5000 });
    })());
  return Object.assign(
    async (context: RequestContext) => {
      try {
        const match = /^Bearer\s+(\S+)$/i.exec(
          context.request.headers.get('authorization') ?? '',
        );
        if (!match) throw new Error('Missing token');
        await load();
        const result = await jwtVerify(match[1]!, keys!, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms,
          requiredClaims: ['sub', 'exp', 'iat'],
          clockTolerance: 5,
        });
        return result.payload;
      } catch {
        throw new HttpError(401, 'Authentication required', {
          'www-authenticate': 'Bearer',
        });
      }
    },
    {
      schemeName: 'OIDCAuth',
      scheme: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
  );
}
