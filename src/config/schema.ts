/**
 * Configuration schema (SPEC §3.2). Validated at startup.
 *
 * Every object is strict: unknown keys are errors, so a typo (or a secret put
 * somewhere it doesn't belong) is caught instead of silently ignored.
 */
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import * as z from 'zod/v4';
import { LOG_LEVELS } from '../logging/logger.js';
import { classifySecretString } from './secrets.js';

// ---------------------------------------------------------------------------
// Enumerations

export const ENVIRONMENTS = ['development', 'test', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/** All permission tiers (SPEC §6.1). `read` is always on. */
export const TIERS = ['read', 'write', 'cmdb_write', 'elevated', 'ai', 'atf'] as const;
export type Tier = (typeof TIERS)[number];
/** Tiers that can be opted into. */
export type OptInTier = Exclude<Tier, 'read'>;

export const PROFILES = [
  'minimal',
  'service_desk',
  'standard',
  'itsm',
  'developer',
  'cmdb',
  'consultant',
  'admin',
] as const;
export type Profile = (typeof PROFILES)[number];

export const AUTH_MODES = [
  'basic',
  'oauth_password',
  'oauth_client_credentials',
  'oauth_user',
] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const CREDENTIAL_STORES = ['auto', 'keychain', 'file'] as const;

/** The role-aware tool list switch (SPEC §2.5 step 3, §4.5). */
export const ROLE_FILTER_MODES = ['on', 'off'] as const;
export type RoleFilterMode = (typeof ROLE_FILTER_MODES)[number];

/** Issue param that marks an inline secret, so the loader can raise `CONFIG_INLINE_SECRET`. */
export const INLINE_SECRET_PARAM = 'switchboardInlineSecret';

// ---------------------------------------------------------------------------
// Building blocks

const REF_HINT = 'use env:<VAR> or keychain:<account>';

/** A secret field: must be a reference, never a literal value. */
const secretRef = z.string().superRefine((value, ctx) => {
  const kind = classifySecretString(value);
  if (kind === 'malformed') {
    ctx.addIssue({ code: 'custom', message: `malformed secret reference; ${REF_HINT}` });
  } else if (kind === 'inline') {
    ctx.addIssue({
      code: 'custom',
      message: `inline secrets are not allowed; ${REF_HINT}`,
      params: { [INLINE_SECRET_PARAM]: true },
    });
  }
});

/** A non-secret identifier (username, client ID): a literal or a reference. */
const identifierOrRef = z
  .string()
  .min(1, 'must not be empty')
  .max(256, 'must be at most 256 characters')
  .superRefine((value, ctx) => {
    if (classifySecretString(value) === 'malformed') {
      ctx.addIssue({ code: 'custom', message: `malformed reference; ${REF_HINT}` });
    }
  });

const optInTier = z.enum(TIERS);
/** Tier list: deduplicated, `read` dropped (it is implicit), sorted. */
const tierList = z
  .array(optInTier)
  .default([])
  .transform((tiers) => [...new Set(tiers)].filter((t): t is OptInTier => t !== 'read').sort());

const SN_HOST = /^[a-z0-9-]+\.service-now\.com$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isDnsName(host: string): boolean {
  const labels = host.split('.');
  if (labels.length < 2 || host.length > 253) return false;
  if (!labels.every((l) => DNS_LABEL.test(l))) return false;
  // The top-level label must not be all digits (rules out IPv4 literals).
  return !/^\d+$/.test(labels[labels.length - 1] ?? '');
}

/**
 * Parses an instance URL: `https://<host>` with no port, path, query, fragment or userinfo.
 * Returns the normalised origin, or an error message.
 */
export function parseInstanceUrl(
  raw: string,
  allowCustomDomain: boolean,
): { ok: true; origin: string; host: string } | { ok: false; message: string } {
  const fail = (message: string) => ({ ok: false as const, message });
  if (/[\s?#@\\]/.test(raw)) {
    return fail('must be https://<host> with no path, query, fragment or credentials');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('is not a valid URL');
  }
  if (url.protocol !== 'https:') return fail('must use https');
  if (url.port !== '') return fail('must not include a port');
  if (url.pathname !== '/') return fail('must not include a path');
  const host = url.hostname;
  if (allowCustomDomain) {
    if (!isDnsName(host)) return fail('host must be a DNS name');
  } else if (!SN_HOST.test(host)) {
    return fail(
      'host must be <name>.service-now.com (set allowCustomDomain to use another domain)',
    );
  }
  return { ok: true, origin: url.origin, host };
}

/** An absolute http(s) origin, as browsers send in the `Origin` header. */
const originString = z.string().superRefine((value, ctx) => {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (
    url === undefined ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.origin !== value
  ) {
    ctx.addIssue({ code: 'custom', message: 'must be an origin such as https://example.com' });
  }
});

/**
 * SPEC §3.2 `telemetry.otlpEndpoint`: an http(s) base URL for OTLP/HTTP, with no credentials,
 * query or fragment (the exporter appends `/v1/traces`).
 */
const otlpEndpointString = z.string().superRefine((value, ctx) => {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (
    url === undefined ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'must be an http(s) URL such as http://localhost:4318, with no credentials or query',
    });
  }
});

const HOST_NAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * An extra `Host` header value for a loopback bind (SPEC 1.22 §2.4): `name:port`, `ipv4:port`
 * or `[ipv6]:port`. The port is required; no wildcards. Stored lower case, since the check
 * compares case-insensitively.
 */
const hostPortString = z
  .string()
  .transform((v) => v.toLowerCase())
  .superRefine((value, ctx) => {
    const match = /^(.+):(\d{1,5})$/.exec(value);
    const host = match?.[1] ?? '';
    const port = Number(match?.[2] ?? '0');
    const hostOk =
      host.startsWith('[') && host.endsWith(']')
        ? isIP(host.slice(1, -1)) === 6
        : host.length <= 253 && HOST_NAME.test(host);
    if (match === null || !hostOk || port < 1 || port > 65535) {
      ctx.addIssue({
        code: 'custom',
        message: 'must be host:port such as host.docker.internal:8765 (no wildcards)',
      });
    }
  });

// ---------------------------------------------------------------------------
// Auth (SPEC §4.1)

const basicAuth = z.strictObject({
  mode: z.literal('basic'),
  username: identifierOrRef,
  password: secretRef,
});

const oauthPasswordAuth = z.strictObject({
  mode: z.literal('oauth_password'),
  clientId: identifierOrRef,
  clientSecret: secretRef,
  username: identifierOrRef,
  password: secretRef,
});

const oauthClientCredentialsAuth = z.strictObject({
  mode: z.literal('oauth_client_credentials'),
  clientId: identifierOrRef,
  clientSecret: secretRef,
});

const oauthUserAuth = z.strictObject({
  mode: z.literal('oauth_user'),
  clientId: identifierOrRef,
  /** Omitted for public PKCE clients, if the OAuth entity allows it. */
  clientSecret: secretRef.optional(),
  /** Loopback port for the login callback; must match the registered redirect URI. */
  redirectPort: z.number().int().min(1024).max(65535).default(8766),
});

export const authSchema = z.discriminatedUnion('mode', [
  basicAuth,
  oauthPasswordAuth,
  oauthClientCredentialsAuth,
  oauthUserAuth,
]);
export type AuthConfig = z.output<typeof authSchema>;

// ---------------------------------------------------------------------------
// Instance

const ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;

const instanceSchema = z
  .strictObject({
    url: z.string(),
    environment: z.enum(ENVIRONMENTS),
    auth: authSchema,
    tiers: tierList,
    production: z.strictObject({ allowTiers: tierList }).prefault({}),
    updateSet: z.strictObject({ requireNonDefault: z.boolean().default(true) }).prefault({}),
    cmdb: z
      .strictObject({ discoverySource: z.string().min(1).max(100).default('ServiceNow') })
      .prefault({}),
    timeouts: z
      .strictObject({
        readMs: z.number().int().min(1000).max(600_000).default(30_000),
        writeMs: z.number().int().min(1000).max(600_000).default(60_000),
      })
      .prefault({}),
    allowCustomDomain: z.boolean().default(false),
  })
  .transform((instance, ctx) => {
    const parsed = parseInstanceUrl(instance.url, instance.allowCustomDomain);
    if (!parsed.ok) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: parsed.message });
      return z.NEVER;
    }
    return { ...instance, url: parsed.origin };
  });
export type InstanceConfig = z.output<typeof instanceSchema>;

// ---------------------------------------------------------------------------
// Root

const limitsSchema = z
  .strictObject({
    maxRecords: z.number().int().min(1).max(10_000).default(1000),
    defaultLimit: z.number().int().min(1).max(10_000).default(20),
    maxFieldChars: z.number().int().min(100).max(1_000_000).default(4000),
    maxResultBytes: z
      .number()
      .int()
      .min(4096)
      .max(16 * 1024 * 1024)
      .default(262_144),
  })
  .prefault({})
  .superRefine((limits, ctx) => {
    if (limits.defaultLimit > limits.maxRecords) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultLimit'],
        message: 'must not exceed maxRecords',
      });
    }
  });

export const configSchema = z
  .strictObject({
    $schema: z.string().optional(),
    defaultInstance: z.string().optional(),
    profiles: z
      .array(z.enum(PROFILES))
      .min(1, 'must list at least one profile')
      .default(['standard'])
      .transform((p) => [...new Set(p)]),
    instances: z
      .record(z.string().regex(ALIAS, 'alias must match ^[a-z][a-z0-9_-]{0,31}$'), instanceSchema)
      .refine((r) => Object.keys(r).length > 0, 'must define at least one instance'),
    http: z
      .strictObject({
        tokenHashes: z
          .array(z.string().regex(/^sha256:[0-9a-f]{64}$/, 'must be sha256:<64 lowercase hex>'))
          .default([]),
        allowedOrigins: z.array(originString).default([]),
        allowedHosts: z
          .array(hostPortString)
          .default([])
          .transform((h) => [...new Set(h)]),
      })
      .prefault({}),
    credentialStore: z.enum(CREDENTIAL_STORES).default('auto'),
    roleFilter: z.enum(ROLE_FILTER_MODES).default('on'),
    uploads: z
      .strictObject({
        allowedDirs: z
          .array(z.string().refine((p) => isAbsolute(p), 'must be an absolute path'))
          .default([]),
      })
      .prefault({}),
    limits: limitsSchema,
    logging: z
      .strictObject({
        level: z.enum(LOG_LEVELS).default('info'),
        file: z.string().min(1).nullable().default(null),
      })
      .prefault({}),
    telemetry: z
      .strictObject({
        otlpEndpoint: otlpEndpointString.nullable().default(null),
        includeInstanceHost: z.boolean().default(false),
      })
      .prefault({}),
  })
  .transform((config, ctx) => {
    const aliases = Object.keys(config.instances).sort();
    let defaultInstance = config.defaultInstance;
    if (defaultInstance === undefined) {
      if (aliases.length === 1) {
        defaultInstance = aliases[0];
      } else {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultInstance'],
          message: 'is required when more than one instance is configured',
        });
        return z.NEVER;
      }
    } else if (!aliases.includes(defaultInstance)) {
      ctx.addIssue({
        code: 'custom',
        path: ['defaultInstance'],
        message: `must be one of the configured instances (${aliases.join(', ')})`,
      });
      return z.NEVER;
    }
    return { ...config, defaultInstance: defaultInstance as string };
  });

export type SwitchboardConfig = z.output<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;
