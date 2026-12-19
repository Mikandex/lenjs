import './runtime.js';
import { Entity, column, relation } from './db/index.js';
import type { MongoDatabase } from './mongodb.js';
import { AsyncDatabase } from './db/async.js';
import {
  hashPassword,
  verifyPassword,
  makeAPIKey,
  hashAPIKey,
  APIKeyAuth,
  BasicAuth,
  JWTAuth,
  OpaqueTokens,
  SessionAuth,
  createToken,
} from './security.js';
import type { Authenticator, JWTOptions } from './security.js';
import type { RequestContext } from './context.js';
import type { SecurityStore } from './services.js';
import { HttpError } from './errors.js';
export class User extends Entity {
  static override table = 'lenjs_users';
  static override columns = {
    id: column.id(),
    username: column.string().unique(),
    email: column.string().nullable().unique(),
    passwordHash: column.string(),
    isActive: column.boolean().default(true),
    isStaff: column.boolean().default(false),
    isSuperuser: column.boolean().default(false),
    apiKeyDigest: column.string().nullable().unique().default(null),
    permissions: column.json<Record<string, string[]>>().default({}),
    roles: column.json<string[]>().default([]),
    createdAt: column.dateTime().default(() => new Date()),
  };
}
export class AdminUser extends User {
  static override table = 'lenjs_admin_users';
}
export class SocialAccount extends Entity {
  static override table = 'lenjs_social_accounts';
  static override columns = {
    id: column.id(),
    userId: column.foreignKey(() => User, { onDelete: 'cascade' }),
    provider: column.string(),
    subject: column.string(),
    identityKey: column.string().unique(),
  };
}
export class APIKey extends Entity {
  static override table = 'lenjs_api_keys';
  static override columns = {
    id: column.id(),
    userId: column.foreignKey(() => User, { onDelete: 'cascade' }),
    keyDigest: column.string().unique(),
    createdAt: column.dateTime().default(() => new Date()),
  };
}
export interface PublicUser {
  id: number;
  username: string;
  email: string | null;
  isActive: boolean;
  isStaff: boolean;
  isSuperuser: boolean;
  permissions: Record<string, string[]>;
  roles: string[];
}
const publicUser = (user: Record<string, unknown>): PublicUser => ({
  id: Number(user.id),
  username: String(user.username),
  email: user.email === null ? null : String(user.email),
  isActive: Boolean(user.isActive),
  isStaff: Boolean(user.isStaff),
  isSuperuser: Boolean(user.isSuperuser),
  permissions: user.permissions as Record<string, string[]>,
  roles: user.roles as string[],
});
export class UserService {
  private readonly users;
  private dummy: Promise<string> | undefined;
  constructor(
    readonly database: AsyncDatabase | MongoDatabase,
    private readonly entity: typeof User = User,
  ) {
    this.users = database.repository(entity);
  }
  async get(id: number): Promise<PublicUser | undefined> {
    const row = await this.users.findById(id);
    return row?.isActive ? publicUser(row) : undefined;
  }
  async register(
    data: { username: string; password: string; email?: string | null },
    options: { apiKey?: boolean } = {},
  ): Promise<PublicUser & { apiKey?: string }> {
    if (
      !/^[A-Za-z0-9_.-]{3,128}$/.test(data.username) ||
      typeof data.password !== 'string' ||
      data.password.length < 8 ||
      data.password.length > 1024 ||
      (data.email != null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email))
    )
      throw new HttpError(422, 'Invalid registration data');
    const passwordHash = await hashPassword(data.password),
      key = options.apiKey ? makeAPIKey() : undefined;
    try {
      const row = await this.users.create({
        username: data.username,
        email: data.email ?? null,
        passwordHash,
        ...(key ? { apiKeyDigest: hashAPIKey(key) } : {}),
      });
      return { ...publicUser(row), ...(key ? { apiKey: key } : {}) };
    } catch (error) {
      const code = (error as { code?: string; errcode?: number }).code;
      if (
        ['23505', 'ER_DUP_ENTRY'].includes(code ?? '') ||
        [1555, 2067].includes((error as { errcode?: number }).errcode ?? 0) ||
        (error as { code?: number }).code === 11000
      )
        throw new HttpError(409, 'User already exists');
      throw error;
    }
  }
  async verify(
    username: string,
    password: string,
  ): Promise<PublicUser | undefined> {
    if (typeof username !== 'string' || typeof password !== 'string')
      return undefined;
    const user = await this.users.filter({ username }).first();
    this.dummy ??= hashPassword(makeAPIKey());
    const valid = await verifyPassword(
      password,
      user?.passwordHash ?? (await this.dummy),
    );
    return valid && user?.isActive ? publicUser(user) : undefined;
  }
  async createAdmin(data: {
    username: string;
    password: string;
    email?: string | null;
    superuser?: boolean;
    permissions?: Record<string, string[]>;
  }): Promise<PublicUser> {
    if (this.entity !== AdminUser)
      throw new Error('Admin accounts require an AdminUser service');
    return this.database.transaction(async () => {
      const created = await this.register(data);
      const user = await this.users.update(created.id, {
        isStaff: true,
        isSuperuser: data.superuser ?? false,
        permissions: data.permissions ?? {},
      });
      return publicUser(user!);
    });
  }
  async listAdmins(): Promise<PublicUser[]> {
    if (this.entity !== AdminUser)
      throw new Error('AdminUser service required');
    return (await this.users.all({}, { limit: 1000 })).map(publicUser);
  }
  async updateAdmin(
    id: number,
    data: {
      isActive?: boolean;
      isSuperuser?: boolean;
      permissions?: Record<string, string[]>;
    },
  ): Promise<PublicUser> {
    if (this.entity !== AdminUser)
      throw new Error('Admin accounts require an AdminUser service');
    return this.database.transaction(async () => {
      if (this.database instanceof AsyncDatabase) {
        const table = this.database.entity(AdminUser).table;
        await this.database.execute(`UPDATE "${table}" SET id=id`);
      } else {
        const guard = await this.database.collection<{
          _id: string;
          revision: number;
        }>('_lenjs_admin_guard');
        await guard.updateOne(
          { _id: 'accounts' },
          { $inc: { revision: 1 } },
          { upsert: true, ...this.database.session() },
        );
      }
      const current = await this.users.findById(id);
      if (!current) throw new HttpError(404, 'Admin not found');
      if (
        current.isActive &&
        current.isSuperuser &&
        (data.isActive === false || data.isSuperuser === false)
      ) {
        const active = await this.users
          .filter({ isActive: true, isSuperuser: true })
          .all();
        if (active.length <= 1)
          throw new HttpError(409, 'Cannot disable the last active superuser');
      }
      const user = await this.users.update(id, data);
      return publicUser(user!);
    });
  }
  async social(
    identity: {
      provider: string;
      subject: string;
      email?: string | null;
      emailVerified?: boolean;
      name?: string;
    },
    autoRegister = false,
  ): Promise<PublicUser> {
    const accounts = this.database.repository(SocialAccount),
      identityKey = hashAPIKey(identity.provider + '\n' + identity.subject);
    const existing = await accounts.filter({ identityKey }).first();
    if (existing) {
      const user = await this.get(existing.userId);
      if (!user) throw new HttpError(403, 'Account is inactive');
      return user;
    }
    if (!autoRegister)
      throw new HttpError(403, 'Social account is not registered');
    // A provider subject is the account key. Never silently link accounts by email alone.
    const username = `${identity.provider}_${hashAPIKey(identity.subject).slice(0, 24)}`,
      passwordHash = await hashPassword(makeAPIKey());
    return this.database.transaction(async () => {
      const retry = await accounts.filter({ identityKey }).first();
      if (retry) {
        const user = await this.get(retry.userId);
        if (!user) throw new HttpError(403, 'Account is inactive');
        return user;
      }
      const user = await this.users.create({
        username,
        passwordHash,
        email: identity.emailVerified ? (identity.email ?? null) : null,
      });
      await accounts.create({
        identityKey,
        userId: user.id,
        provider: identity.provider,
        subject: identity.subject,
      });
      return publicUser(user);
    });
  }
  authenticator(
    mode: 'jwt' | 'api_key' | 'basic_login' | 'session' | 'opaque_bearer',
    options: {
      jwt?: JWTOptions;
      store?: SecurityStore;
      cookieName?: string;
    } = {},
  ): Authenticator {
    if (mode === 'basic_login')
      return BasicAuth((username, password) => this.verify(username, password));
    if (mode === 'api_key')
      return APIKeyAuth({
        lookup: async (digest) => {
          const user = await this.users
            .filter({ apiKeyDigest: digest })
            .first();
          return user?.isActive ? publicUser(user) : undefined;
        },
      });
    if (mode === 'jwt') {
      if (!options.jwt)
        throw new Error('Configure JWT secret, issuer and audience');
      const verify = JWTAuth(options.jwt);
      return Object.assign(
        async (context: RequestContext) => {
          const claims = (await verify(context)) as { sub?: unknown };
          const id = Number(claims.sub);
          if (!Number.isSafeInteger(id))
            throw new HttpError(401, 'Authentication required');
          return this.get(id);
        },
        { schemeName: verify.schemeName!, scheme: verify.scheme! },
      ) as Authenticator;
    }
    if (!options.store)
      throw new Error(
        'Sessions and opaque tokens require a shared security store',
      );
    const auth =
      mode === 'session'
        ? SessionAuth({
            store: options.store,
            ...(options.cookieName ? { cookieName: options.cookieName } : {}),
          })
        : new OpaqueTokens(options.store).auth();
    return Object.assign(
      async (context: RequestContext) => {
        const identity = (await auth(context)) as { id?: number };
        return identity?.id ? this.get(identity.id) : undefined;
      },
      { schemeName: auth.schemeName!, scheme: auth.scheme! },
    ) as Authenticator;
  }
  async token(
    user: PublicUser,
    options: JWTOptions & { expiresIn?: number },
  ): Promise<string> {
    return createToken(String(user.id), options);
  }
}
export const frameworkEntities = [User, AdminUser, SocialAccount];
export function authentication(
  mode: Parameters<UserService['authenticator']>[0],
  options: {
    users: UserService;
    jwt?: JWTOptions;
    store?: SecurityStore;
    cookieName?: string;
  },
): Authenticator {
  return options.users.authenticator(mode, options);
}
