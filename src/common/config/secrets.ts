/**
 * Config values that are secrets. An RPC URL carries the provider key, and a
 * Keys API URL counts as a secret too. Each value can also come from a file
 * named by `<NAME>_FILE`; the file wins over the env value.
 */
export const SECRET_ENVS = [
  'WALLET_PRIVATE_KEY',
  'WALLET_PRIVATE_KEY_2',
  'RPC_URL',
  'PROVIDERS_URLS',
  'EVM_CHAIN_DATA_BUS_PROVIDER_URL',
  'EVM_CHAIN_DATA_BUS_PROVIDERS_URLS',
  'KEYS_API_URL',
  'KEYS_API_HOST',
] as const;

/** Secrets that hold a list of URLs. */
export const URL_LIST_ENVS: readonly string[] = [
  'PROVIDERS_URLS',
  'EVM_CHAIN_DATA_BUS_PROVIDERS_URLS',
];

/**
 * Splits a comma-separated URL list. The env value and the file content of a
 * list go through this one function.
 */
export const parseUrlList = (value?: string) =>
  value?.split(',').map((url: string) => url.replace(/\/$/, '').trim());

/**
 * The secret values of a config for log masking. A wallet key is also
 * masked without the `0x` prefix, and in lower case with and without it.
 */
export const secretValues = (config: object): string[] => {
  const source = config as Record<string, unknown>;
  const values = SECRET_ENVS.flatMap((name) => source[name] ?? []).filter(
    (value): value is string => typeof value === 'string' && value !== '',
  );

  for (const name of ['WALLET_PRIVATE_KEY', 'WALLET_PRIVATE_KEY_2']) {
    const key = source[name];
    if (typeof key !== 'string' || key === '') continue;

    const lower = key.toLowerCase();
    const prefixed = lower.startsWith('0x');
    const bare = prefixed ? lower.slice(2) : lower;
    values.push(bare, `0x${bare}`, prefixed ? key.slice(2) : key);
  }

  return [...new Set(values)];
};

const KEY_MIN_LENGTH = 16;
const KEY_PREFIX_LENGTH = 8;
const URL_SCHEMES = ['http:', 'https:', 'ws:', 'wss:'];

const isKeyLike = (value: string) =>
  value.length >= KEY_MIN_LENGTH && /[0-9A-Z]/.test(value);

const decode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const parseUrl = (secret: string): URL | undefined => {
  try {
    const url = new URL(secret);
    return URL_SCHEMES.includes(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
};

/** The key-like values among URL parts, in the raw and decoded spelling. */
const keyLike = (parts: string[]) =>
  parts.flatMap((part) => [part, decode(part)]).filter(isKeyLike);

/**
 * The key-like parts of a URL secret. A URL without one among the decoded
 * values of its path and query is masked whole, so its host and path count
 * as a key. The raw spellings are keys too, because a log line holds the URL
 * as it was written. Another secret is a key as a whole.
 */
const secretKeys = (secret: string): string[] => {
  const url = parseUrl(secret);
  if (!url) return [secret];

  const path = url.pathname.split('/');
  const rawQuery = url.search
    .slice(1)
    .split('&')
    .map((pair) => pair.slice(pair.indexOf('=') + 1));
  const decoded = [...path, ...url.searchParams.values()]
    .map(decode)
    .filter(isKeyLike);
  const whole = decoded.length > 0 ? [] : [`${url.host}${url.pathname}`];

  return [
    ...decoded,
    ...whole,
    ...keyLike([...path, ...rawQuery, url.username, url.password]),
  ];
};

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The rest of a cut value, up to the next separator. */
const TAIL = '[^\\s"\'`,;)\\]}]*';

/**
 * The rest of a URL authority. A password can hold a separator of `TAIL`,
 * so the userinfo and the host are masked up to the first `/`.
 */
const AUTHORITY_TAIL = '[^\\s/]*';

/**
 * The start of the userinfo of a URL secret, in the shape it has inside the
 * URL. With a password it is `//<username>:`, so the username stays readable
 * as a plain word in other log lines. Without a password the username is the
 * credential, and it is `//<username>`.
 */
const userinfoStarts = (secret: string): string[] => {
  const url = parseUrl(secret);
  if (!url || (!url.username && !url.password)) return [];

  const end = url.password ? ':' : '';
  return [url.username, decode(url.username)].map(
    (username) => `//${username}${end}`,
  );
};

/**
 * Patterns for the start of each key. A library can cut a long error text
 * before the logger masks it, and the cut can split a key. These patterns
 * mask the piece that is left when it has at least 8 characters. A URL with
 * userinfo is masked from the userinfo on, because a cut URL can still hold
 * the whole password.
 */
export const secretPrefixPatterns = (config: object): RegExp[] => {
  const secrets = secretValues(config);
  const prefixes = secrets
    .flatMap(secretKeys)
    .map((key) => key.slice(0, KEY_PREFIX_LENGTH))
    .filter((prefix) => prefix.length === KEY_PREFIX_LENGTH);
  const userinfo = secrets.flatMap(userinfoStarts);

  return [
    ...[...new Set(prefixes)].map(
      (start) => new RegExp(`${escapeRegExp(start)}${TAIL}`),
    ),
    ...[...new Set(userinfo)].map(
      (start) => new RegExp(`${escapeRegExp(start)}${AUTHORITY_TAIL}${TAIL}`),
    ),
  ];
};

/** The `cleanSecrets` options for a config. */
export const logMaskOptions = (config: object) => ({
  secrets: secretValues(config),
  regex: secretPrefixPatterns(config),
});
