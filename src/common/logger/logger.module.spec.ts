import { randomBytes } from 'crypto';
import { Writable } from 'stream';
import { LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { plainToClass } from 'class-transformer';
import { validate } from 'class-validator';
import { Wallet } from 'ethers';
import {
  WINSTON_MODULE_NEST_PROVIDER,
  WINSTON_MODULE_PROVIDER,
} from 'nest-winston';
import * as winston from 'winston';
import {
  ConfigModule,
  Configuration,
  createConfigErrorLogger,
  dumpConfig,
} from 'common/config';
import { InMemoryConfiguration } from 'common/config/in-memory-configuration';
import { KeysApiService } from 'keys-api/keys-api.service';
import { LoggerModule } from './logger.module';

/** Keeps the final JSON line of every record. */
const captureTransport = () => {
  const lines: string[] = [];
  const transport = new winston.transports.Stream({
    format: winston.format.json(),
    stream: new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString().trim());
        callback();
      },
    }),
  });
  return { lines, transport };
};

// A capital letter makes the key look random to the masking rules.
const rpcKey = `K${randomBytes(16).toString('hex')}`;
const rpcUrl = `https://eth.example.com/v2/${rpcKey}`;
const keysApiUrl = 'http://keys-api.internal:3000';
// A provider whose key is the first part of the host name.
const hostKey = `h${randomBytes(8).toString('hex')}`;
const dataBusUrl = `http://${hostKey}-rpc.nodes.example.com`;
const walletKey = Wallet.createRandom().privateKey;
// A key with a percent-encoded character in its first 8 characters.
const encodedKeyHex = randomBytes(12).toString('hex');
const encodedKey = `A${encodedKeyHex.slice(0, 3)}%2B${encodedKeyHex.slice(3)}`;
const encodedKeyUrl = `https://eth.example.com/v2/${encodedKey}`;
// Basic-auth credentials that do not look random to the masking rules.
const username = 'user';
const password = Array.from(randomBytes(12), (byte) =>
  String.fromCharCode(97 + (byte % 26)),
).join('');
const shortPassword = `P${randomBytes(2).toString('hex')}`;
const loneUsername = `T${randomBytes(3).toString('hex')}`;
const authHost = 'auth-rpc.example.com';
// A password with a character that ends a masked piece outside a URL.
const separatorPassword = `${password.slice(0, 4)},${password.slice(4)}`;
// A token that looks random to the masking rules.
const keyLikeToken = `T${randomBytes(12).toString('hex')}`;
const authUrl = (userinfo: string, path: string) =>
  `https://${userinfo}@${authHost}/v2/${path}`;

const ENV = {
  CHAIN_ID: '1',
  LOG_FORMAT: 'json',
  LOG_LEVEL: 'debug',
  RPC_URL: rpcUrl,
  KEYS_API_URL: keysApiUrl,
  WALLET_PRIVATE_KEY: walletKey,
  EVM_CHAIN_DATA_BUS_ADDRESS: 'DATA_BUS_ADDRESS',
  EVM_CHAIN_DATA_BUS_PROVIDER_URL: dataBusUrl,
  EVM_CHAIN_DATA_BUS_CHAIN_ID: '100',
};

const createLogger = async (config: object) => {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot(), LoggerModule],
  })
    .overrideProvider(Configuration)
    .useValue(config)
    .compile();

  const capture = captureTransport();
  moduleRef
    .get<winston.Logger>(WINSTON_MODULE_PROVIDER)
    .clear()
    .add(capture.transport);

  return {
    logger: moduleRef.get<LoggerService>(WINSTON_MODULE_NEST_PROVIDER),
    capture,
  };
};

const expectNoSecrets = (lines: string[]) => {
  const text = lines.join('\n');
  expect(text).not.toContain(rpcKey);
  expect(text).not.toContain('keys-api.internal');
  expect(text).not.toContain(walletKey.slice(2).toLowerCase());
  expect(text).not.toContain(hostKey);
};

/** Cuts the text inside the secret, as a library does before logging. */
const cutInside = (text: string, secret: string, keep: number) =>
  text.slice(0, text.indexOf(secret) + keep) + '...[truncated]';

describe('LoggerModule secret masking', () => {
  const configWith = (env: object) =>
    plainToClass(InMemoryConfiguration, { ...ENV, ...env });
  const config = configWith({});

  it('masks an RPC key in an error record and writes JSON', async () => {
    const { logger, capture } = await createLogger(config);

    logger.error('Uncaught exception');
    logger.error(new Error(`request to ${rpcUrl} failed`));

    expectNoSecrets(capture.lines);
    const records = capture.lines.map((line) => JSON.parse(line));
    expect(records.map((record) => record.level)).toEqual(['error', 'error']);
    expect(capture.lines.join('\n')).toContain('eth.example.com');
  });

  it.each([
    ['an RPC path key', () => rpcUrl, () => rpcKey, {}],
    ['a host name key', () => dataBusUrl, () => hostKey, {}],
    [
      'a percent-encoded path key',
      () => encodedKeyUrl,
      () => encodedKey,
      { RPC_URL: encodedKeyUrl },
    ],
    [
      'a percent-encoded query key',
      () => `https://eth.example.com/rpc?apikey=${encodedKey}`,
      () => encodedKey,
      { RPC_URL: `https://eth.example.com/rpc?apikey=${encodedKey}` },
    ],
  ])(
    'masks %s cut by a library before logging',
    async (_name, url, key, env) => {
      const { logger, capture } = await createLogger(configWith(env));
      const error = `missing response (requestBody="${'x'.repeat(900)}", url="${url()}")`;

      for (let keep = 8; keep < key().length; keep++) {
        logger.error(cutInside(error, key(), keep));
      }

      const text = capture.lines.join('\n');
      expect(capture.lines).toHaveLength(key().length - 8);
      expect(text).not.toContain(key().slice(0, 8));
    },
  );

  it.each([
    [
      'a password, cut inside the key',
      () => authUrl(`${username}:${password}`, rpcKey),
      () => rpcKey,
      () => password,
    ],
    [
      'a password, cut inside the path',
      () => authUrl(`${username}:${password}`, 'main'),
      () => '/v2/main',
      () => password,
    ],
    [
      'a password, cut inside the host',
      () => authUrl(`${username}:${password}`, 'main'),
      () => authHost,
      () => password,
    ],
    [
      'a short password, cut inside the key',
      () => authUrl(`${username}:${shortPassword}`, rpcKey),
      () => rpcKey,
      () => shortPassword,
    ],
    [
      'a lone username, cut inside the host',
      () => authUrl(loneUsername, 'main'),
      () => authHost,
      () => loneUsername,
    ],
    [
      'a lone username, cut at its end',
      () => authUrl(loneUsername, 'main'),
      () => loneUsername,
      () => loneUsername,
    ],
    [
      'a username and an empty password, cut inside the host',
      () => authUrl(`${loneUsername}:`, 'main'),
      () => authHost,
      () => loneUsername,
    ],
    [
      'a password and no username, cut inside the host',
      () => authUrl(`:${password}`, 'main'),
      () => authHost,
      () => password,
    ],
    [
      'a password with a separator, cut inside the key',
      () => authUrl(`${username}:${separatorPassword}`, rpcKey),
      () => rpcKey,
      () => password.slice(4),
    ],
  ])(
    'masks the userinfo of a URL with %s',
    async (_name, url, cutAt, credential) => {
      const { logger, capture } = await createLogger(
        configWith({ RPC_URL: url() }),
      );
      const error = `missing response (requestBody="${'x'.repeat(900)}", url="${url()}")`;

      for (let keep = 1; keep <= cutAt().length; keep++) {
        logger.error(cutInside(error, cutAt(), keep));
      }

      expect(capture.lines).toHaveLength(cutAt().length);
      expect(capture.lines.join('\n')).not.toContain(credential());
    },
  );

  it('masks a URL password cut after 3 characters', async () => {
    const url = authUrl(`${username}:${password}`, rpcKey);
    const { logger, capture } = await createLogger(
      configWith({ RPC_URL: url }),
    );

    logger.error(cutInside(`request to ${url} failed`, password, 3));

    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).not.toContain(`:${password.slice(0, 3)}`);
  });

  it('masks the userinfo when a line holds the decoded username', async () => {
    const { logger, capture } = await createLogger(
      configWith({ RPC_URL: authUrl(`my%2Duser:${password}`, rpcKey) }),
    );
    const logged = authUrl(`my-user:${password}`, rpcKey);

    logger.error(cutInside(`request to ${logged} failed`, rpcKey, 4));

    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).not.toContain(password);
  });

  it('masks a key-like token of the userinfo outside the URL', async () => {
    const { logger, capture } = await createLogger(
      configWith({ RPC_URL: authUrl(keyLikeToken, 'main') }),
    );

    logger.error(`auth failed for token ${keyLikeToken.slice(0, 12)}...`);

    expect(capture.lines).toHaveLength(1);
    expect(capture.lines[0]).not.toContain(keyLikeToken.slice(0, 8));
  });

  it.each([
    [
      'a key-like token in the userinfo',
      () => authUrl(keyLikeToken, 'main'),
      () => authHost,
    ],
    [
      'a path that looks like a key only when percent-encoded',
      () => 'http://plain-rpc.example.com/my%2Dlong%2Dpath-name',
      () => 'plain-rpc.example.com',
    ],
    [
      'a query without a value',
      () => `https://query-rpc.example.com/rpc?${rpcKey}`,
      () => 'query-rpc.example.com',
    ],
  ])('masks the host of a URL with %s', async (_name, url, host) => {
    const { logger, capture } = await createLogger(
      configWith({ RPC_URL: url() }),
    );

    logger.error(`getaddrinfo ENOTFOUND ${host()}`);
    logger.error(
      cutInside(`request to ${url()} failed`, host(), host().length),
    );

    expect(capture.lines).toHaveLength(2);
    expect(capture.lines.join('\n')).not.toContain(host());
  });

  it.each([
    ['the username', () => `the ${username} request took 12 ms`],
    [
      'a word that starts like the password',
      () => `${password.slice(0, 8)} is a plain word`,
    ],
  ])('keeps a plain line with %s readable', async (_name, line) => {
    const { logger, capture } = await createLogger(
      configWith({ RPC_URL: authUrl(`${username}:${password}`, rpcKey) }),
    );

    logger.log(line());

    expect(JSON.parse(capture.lines[0]).message).toBe(line());
  });

  it('masks the second wallet key with and without 0x', async () => {
    const secondKey = Wallet.createRandom().privateKey;
    const { logger, capture } = await createLogger(
      configWith({ WALLET_PRIVATE_KEY_2: secondKey }),
    );

    logger.error(`signer ${secondKey} failed`);
    logger.error(`signer ${secondKey.slice(2)} failed`);

    expect(capture.lines).toHaveLength(2);
    expect(capture.lines.join('\n')).not.toContain(secondKey.slice(2));
  });

  it.each([
    ['as set', (key: string) => key],
    ['as set without 0x', (key: string) => key.slice(2)],
    ['in lower case without 0x', (key: string) => key.slice(2).toLowerCase()],
  ])(
    'masks a wallet key set in upper case and logged %s',
    async (_name, spell) => {
      const bare = Wallet.createRandom().privateKey.slice(2);
      const upperKey = `0x${bare.toUpperCase()}`;
      const { logger, capture } = await createLogger(
        configWith({ WALLET_PRIVATE_KEY: upperKey }),
      );

      logger.error(`signer ${spell(upperKey)} failed`);

      expect(capture.lines).toHaveLength(1);
      expect(capture.lines[0].toLowerCase()).not.toContain(bare);
    },
  );

  it.each(['PROVIDERS_URLS', 'EVM_CHAIN_DATA_BUS_PROVIDERS_URLS'])(
    'masks the key of every URL in %s',
    async (name) => {
      const keys = [0, 1].map(() => `K${randomBytes(16).toString('hex')}`);
      const urls = keys.map(
        (key, index) => `https://rpc${index}.example.com/v2/${key}`,
      );
      const { logger, capture } = await createLogger(
        configWith({ [name]: urls.join(',') }),
      );

      urls.forEach((url) => logger.error(`request to ${url} failed`));

      const text = capture.lines.join('\n');
      expect(capture.lines).toHaveLength(2);
      keys.forEach((key) => expect(text).not.toContain(key));
    },
  );

  it('masks an RPC key cut at the masking length limit', async () => {
    const { logger, capture } = await createLogger(config);
    // The masking walk cuts strings at 10 000 characters before matching.
    const padding = 'y'.repeat(10_000 - 'url='.length - rpcUrl.length + 20);

    logger.error(`${padding}url=${rpcUrl}`);

    expect(capture.lines.join('\n')).not.toContain(rpcKey.slice(0, 8));
  });

  it('masks secrets in an unhandled rejection reason', async () => {
    const { logger, capture } = await createLogger(config);

    logger.log('Unhandled rejection');
    logger.error({ reason: 'timeout', url: rpcUrl, key: walletKey });

    expect(capture.lines).toHaveLength(2);
    expectNoSecrets(capture.lines);
  });

  it('masks the Keys API URL in a Keys API error', async () => {
    const { logger, capture } = await createLogger(config);
    const fetchJson = jest
      .fn()
      .mockRejectedValue(new Error(`connect to ${keysApiUrl} failed`));
    const keysApi = new KeysApiService(logger, config, { fetchJson } as any);

    await expect(keysApi.getKeysApiStatus()).rejects.toThrow();

    expect(capture.lines.join('\n')).toContain('Keys API request error');
    expectNoSecrets(capture.lines);
  });

  it('masks secrets in config validation errors', async () => {
    const invalid = plainToClass(InMemoryConfiguration, {
      ...ENV,
      LOG_LEVEL: 'verbose',
    });
    const errors = await validate(invalid, {
      validationError: { target: false, value: false },
    });
    const logger = createConfigErrorLogger(invalid);
    const capture = captureTransport();
    logger.clear().add(capture.transport);

    errors.forEach((error) =>
      logger.error('Bad environment variable', {
        context: 'ConfigModule',
        error,
      }),
    );
    logger.error(`check ${rpcUrl}`);

    expect(errors.map((error) => error.property)).toEqual(['LOG_LEVEL']);
    expect(JSON.parse(capture.lines[0]).error.property).toBe('LOG_LEVEL');
    expectNoSecrets(capture.lines);
  });

  it.each([
    ['error', 'error', 'error', 'warn'],
    ['warning', 'warn', 'warn', 'log'],
    ['notice', 'log', 'info', 'debug'],
    ['info', 'log', 'info', 'debug'],
    ['debug', 'debug', 'debug', undefined],
  ] as const)(
    'writes records at LOG_LEVEL=%s and none below it',
    async (level, method, recordLevel, lowerMethod) => {
      const { logger, capture } = await createLogger({
        ...config,
        LOG_LEVEL: level,
      });

      if (lowerMethod) logger[lowerMethod]?.('a record below the level');
      logger[method]?.(`a ${level} record`);

      expect(capture.lines).toHaveLength(1);
      expect(JSON.parse(capture.lines[0]).level).toBe(recordLevel);
    },
  );

  it('dumps every config field with secrets masked', async () => {
    const withEnv = plainToClass(InMemoryConfiguration, {
      ...ENV,
      PATH: '/usr/bin',
    });
    const dump = dumpConfig(withEnv);
    const { logger, capture } = await createLogger(withEnv);

    logger.log('Config', dump);

    expect(Object.keys(dump)).toEqual(
      expect.arrayContaining([
        'CHAIN_ID',
        'PROVIDERS_URLS',
        'RPC_URL',
        'RPC_URL_FILE',
        'WALLET_PRIVATE_KEY',
        'WALLET_MIN_BALANCE',
        'EVM_CHAIN_DATA_BUS_CHAIN_ID',
      ]),
    );
    expect(Object.keys(dump)).not.toContain('PATH');
    expect(dump.WALLET_MIN_BALANCE).toBe(withEnv.WALLET_MIN_BALANCE.toString());
    expectNoSecrets(capture.lines);
    expect(JSON.parse(capture.lines[0]).context.CHAIN_ID).toBe(1);
  });
});
