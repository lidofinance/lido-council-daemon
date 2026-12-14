import { Inject, Injectable, LoggerService } from '@nestjs/common';
import { Level } from 'level';
import { join } from 'path';
import { DB_DIR, DB_DEFAULT_VALUE, DB_LAYER_DIR } from './store.constants';
import { SimpleFallbackJsonRpcBatchProvider } from '@lido-nestjs/execution';
import { SigningKeyEvent } from '../interfaces/event.interface';
import { SigningKeyEventsCacheHeaders } from '../interfaces/cache.interface';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import {
  METRIC_SIGNING_KEYS_CACHE_BYTES,
  METRIC_SIGNING_KEYS_CACHE_COUNT,
} from 'common/prometheus';
import { Gauge } from '@prometheus-io/client';

@Injectable()
export class SigningKeysStoreService {
  private db!: Level<string, string>;
  private cacheSizeBytes = 0;
  private cacheEventCount = 0;

  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) private logger: LoggerService,
    private provider: SimpleFallbackJsonRpcBatchProvider,
    @InjectMetric(METRIC_SIGNING_KEYS_CACHE_BYTES)
    private signingKeysCacheBytesGauge: Gauge<string>,
    @InjectMetric(METRIC_SIGNING_KEYS_CACHE_COUNT)
    private signingKeysCacheCountGauge: Gauge<string>,
    @Inject(DB_DIR) private cacheDir: string,
    @Inject(DB_LAYER_DIR) private cacheLayerDir: string,
    @Inject(DB_DEFAULT_VALUE)
    private cacheDefaultValue: {
      data: SigningKeyEvent[];
      headers: SigningKeyEventsCacheHeaders;
    },
  ) {}

  public async initialize() {
    this.logger.log('Starting setupLevel...', 'SigningKeysStoreService');
    await this.setupLevel();
    this.logger.log('setupLevel completed', 'SigningKeysStoreService');
  }

  /**
   * Initializes LevelDB with JSON encoding at the cache directory path.
   *
   * @returns {Promise<void>} A promise that resolves when the database is successfully initialized.
   * @private
   */
  private async setupLevel() {
    this.logger.log('Getting DB dir path...', 'SigningKeysStoreService');
    const dbPath = await this.getDBDirPath();
    this.logger.log(
      `DB dir path obtained: ${dbPath}`,
      'SigningKeysStoreService',
    );

    this.logger.log('Creating Level instance...', 'SigningKeysStoreService');
    this.db = new Level(dbPath, {
      valueEncoding: 'json',
    });
    this.logger.log('Opening database...', 'SigningKeysStoreService');
    await this.db.open();
    this.logger.log('Database opened successfully', 'SigningKeysStoreService');
  }

  /**
   * Fetches and constructs the cache directory path for the current blockchain network.
   *
   * @returns {Promise<string>} A promise that resolves to the full path of the network-specific cache directory.
   * @private
   */
  private async getDBDirPath(): Promise<string> {
    this.logger.log(
      'Calling provider.getNetwork()...',
      'SigningKeysStoreService',
    );
    const network = await this.provider.getNetwork();
    this.logger.log(
      `provider.getNetwork() returned: ${JSON.stringify(network)}`,
      'SigningKeysStoreService',
    );
    const chainId = network.chainId;
    const networkDir = `chain-${chainId}`;

    return join(this.cacheDir, this.cacheLayerDir, networkDir);
  }

  /**
   * Asynchronously retrieves signing key events and headers from the database.
   * Iterates through entries starting with 'signingKey:' to collect data and fetches headers stored under 'header'.
   * Returns the default cache when no header is stored.
   *
   * @returns {Promise<{data: SigningKeyEvent[], headers: SigningKeyEventsCacheHeaders}>} Cache data and headers.
   * @public
   */
  public async getEventsCache(): Promise<{
    data: SigningKeyEvent[];
    headers: SigningKeyEventsCacheHeaders;
  }> {
    const stream = this.db.iterator({
      gte: 'signingKey:',
      lte: 'signingKey:\xFF',
    });

    const data: SigningKeyEvent[] = [];

    // Reset counters before loading
    this.cacheSizeBytes = 0;
    this.cacheEventCount = 0;

    for await (const [, value] of stream) {
      // Track size from DB value
      this.cacheSizeBytes += Buffer.byteLength(value, 'utf8');
      this.cacheEventCount++;
      data.push(this.parseSigningKeyEvent(value));
    }

    this.updateCacheMetrics();

    const storedHeaders = await this.db.get('headers');
    if (storedHeaders === undefined) return this.cacheDefaultValue;
    const headers: SigningKeyEventsCacheHeaders = JSON.parse(storedHeaders);

    return { data, headers };
  }

  /**
   * @param {string[]} keys - public keys list
   * @returns {Promise<{data: SigningKeyEvent[], headers: SigningKeyEventsCacheHeaders}>} Cache data and headers.
   * @public
   */
  public async getCachedEvents(keys: string[]): Promise<{
    data: SigningKeyEvent[];
    headers: SigningKeyEventsCacheHeaders;
  }> {
    const data: SigningKeyEvent[] = [];
    for (const key of keys) {
      const stream = this.db.iterator({
        gte: `signingKey:${key}`,
        lte: `signingKey:${key}\xFF`,
      });

      for await (const [, value] of stream) {
        data.push(this.parseSigningKeyEvent(value));
      }
    }

    const storedHeaders = await this.db.get('headers');
    if (storedHeaders === undefined) return this.cacheDefaultValue;
    const headers: SigningKeyEventsCacheHeaders = JSON.parse(storedHeaders);

    return {
      data,
      headers,
    };
  }

  /** Get header
   * @returns {Promise<{ headers: SigningKeyEventsCacheHeaders}>} Cache  headers.
   * @public
   */
  public async getHeader(): Promise<{
    headers: SigningKeyEventsCacheHeaders;
  }> {
    const storedHeaders = await this.db.get('headers');
    if (storedHeaders === undefined) return this.cacheDefaultValue;
    const headers: SigningKeyEventsCacheHeaders = JSON.parse(storedHeaders);

    return {
      headers,
    };
  }

  /**
   * Generates a signing key event key for storage.
   */
  private generateSigningKeyEventStorageKey({
    key,
    blockNumber,
    logIndex,
  }: SigningKeyEvent): string {
    return `signingKey:${key}:${blockNumber}:${logIndex}`;
  }

  /**
   * Parses a JSON string to a SigningKeyEvent.
   *
   * @param {string} dataString - The JSON string representing a signing key event.
   * @returns {SigningKeyEvent} The parsed signing key event.
   * @private
   */
  private parseSigningKeyEvent(dataString: string): SigningKeyEvent {
    return JSON.parse(dataString);
  }

  /**
   * Serializes a SigningKeyEvent into a JSON string.
   * Also tracks the serialized size for cache metrics.
   *
   * @param {SigningKeyEvent} signingKeyEvent - The signing key event to serialize.
   * @returns {string} The serialized JSON string of the signing key event.
   * @public
   */
  public serializeEventData(signingKeyEvent: SigningKeyEvent) {
    const serialized = JSON.stringify(signingKeyEvent);

    // Track size for metrics
    this.cacheSizeBytes += Buffer.byteLength(serialized, 'utf8');
    this.cacheEventCount++;
    this.updateCacheMetrics();

    return serialized;
  }

  /**
   * Updates the Prometheus cache metrics
   */
  private updateCacheMetrics(): void {
    this.signingKeysCacheBytesGauge.set(this.cacheSizeBytes);
    this.signingKeysCacheCountGauge.set(this.cacheEventCount);
  }

  /**
   * Inserts a batch of signing key events and a header into the database.
   *
   * @param {SigningKeyEvent[]} events - An array of signing key events to be inserted into the database.
   * @param {SigningKeyEventsCacheHeaders} header - The header information to be stored along with the events.
   * @param {AbortSignal} signal - The signal of the caller's run. The write is rejected when the signal is aborted.
   * @returns {Promise<void>} A promise that resolves when all operations have been successfully committed to the database.
   * @public
   */
  public async insertEventsCacheBatch(
    records: {
      data: SigningKeyEvent[];
      headers: SigningKeyEventsCacheHeaders;
    },
    signal: AbortSignal,
  ) {
    // a run that was aborted must not write: the next run may already write to the cache
    signal.throwIfAborted();

    if (!this.validateHeader(records.headers)) {
      throw new Error(
        'Invalid headers: Headers must contain exactly all SigningKeyEventsCacheHeaders keys.',
      );
    }

    const ops = records.data.map((event) => ({
      type: 'put' as const,
      key: this.generateSigningKeyEventStorageKey(event),
      value: this.serializeEventData(event),
    }));
    ops.push({
      type: 'put',
      key: 'headers',
      value: JSON.stringify(records.headers),
    });
    await this.db.batch(ops);
  }

  private validateHeader(
    headers: any,
  ): headers is SigningKeyEventsCacheHeaders {
    const requiredHeaders: (keyof SigningKeyEventsCacheHeaders)[] = [
      'stakingModulesAddresses',
      'startBlock',
      'endBlock',
    ];

    const headersKeys = Object.keys(
      headers,
    ) as (keyof SigningKeyEventsCacheHeaders)[];
    const hasNoExtraKey = headersKeys.every((key) =>
      requiredHeaders.includes(key),
    );
    const hasAllRequiredKeys = requiredHeaders.every((key) =>
      headersKeys.includes(key),
    );

    return hasNoExtraKey && hasAllRequiredKeys;
  }

  /**
   * Clears all entries from the database.
   *
   * @returns {Promise<void>}
   * @public
   */
  public async deleteCache(signal: AbortSignal): Promise<void> {
    // a run that was aborted must not write: the next run may already write to the cache
    signal.throwIfAborted();

    await this.db.clear();

    // Reset cache metrics
    this.cacheSizeBytes = 0;
    this.cacheEventCount = 0;
    this.updateCacheMetrics();
  }

  /**
   * Close the database connection.
   *
   * @returns {Promise<void>}
   * @public
   */
  public async close(): Promise<void> {
    await this.db.close();
  }
}
