import { Test } from '@nestjs/testing';
import { LoggerModule } from 'common/logger';
import { DATA_BUS_PROVIDER_TOKEN, MockProviderModule } from 'provider';
import { GuardianService } from './guardian.service';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { LoggerService } from '@nestjs/common';
import { ConfigModule } from 'common/config';
import { PrometheusModule } from 'common/prometheus';
import { GuardianModule } from 'guardian';
import {
  DepositRegistryService,
  DepositsRegistryModule,
} from 'contracts/deposits-registry';
import { DEPOSIT_REGISTRY_FINALIZED_TAG } from 'contracts/deposits-registry/deposits-registry.constants';
import {
  GuardianExecutionContext,
  SecurityModule,
  SecurityService,
} from 'contracts/security';
import { RepositoryModule, RepositoryService } from 'contracts/repository';
import { MessagesModule } from 'messages';
import { TransportInterface } from 'transport';
import { isReady } from 'health/readiness';
import { StakingModuleDataCollectorModule } from 'staking-module-data-collector';
import { GuardianMetricsModule } from './guardian-metrics';
import { GuardianMessageModule } from './guardian-message';
import { StakingModuleGuardModule } from './staking-module-guard';
import { BlockDataCollectorModule } from './block-data-collector';
import { ScheduleModule } from 'common/schedule';
import { LocatorService } from 'contracts/repository/locator/locator.service';
import { mockLocator } from 'contracts/repository/locator/locator.mock';
import { mockRepository } from 'contracts/repository/repository.mock';
import { KeysApiService } from 'keys-api/keys-api.service';
import { UnvettingModule } from './unvetting/unvetting.module';
import { SimpleFallbackJsonRpcBatchProvider } from '@lido-nestjs/execution';
import { CHAINS } from '@lido-nestjs/constants';
import { providers } from 'ethers';
import { WalletService } from 'wallet';
import { StakingRouterService } from 'contracts/staking-router';
import { SigningKeysRegistryService } from 'contracts/signing-keys-registry';
import { BlockData } from './interfaces';

describe('GuardianService', () => {
  let keysApiService: KeysApiService;
  let guardianService: GuardianService;
  let loggerService: LoggerService;
  let walletService: WalletService;

  let repositoryService: RepositoryService;
  let locatorService: LocatorService;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot(),
        MockProviderModule.forRoot(),
        LoggerModule,
        PrometheusModule,
        GuardianModule,
        RepositoryModule,
        DepositsRegistryModule,
        SecurityModule,
        MessagesModule,
        StakingModuleDataCollectorModule,
        ScheduleModule,
        BlockDataCollectorModule,
        StakingModuleGuardModule,
        GuardianMessageModule,
        GuardianMetricsModule,
        UnvettingModule,
      ],
    })
      .overrideProvider(DEPOSIT_REGISTRY_FINALIZED_TAG)
      .useValue('latest')
      .overrideProvider(DATA_BUS_PROVIDER_TOKEN)
      .useValue({
        getNetwork: jest.fn(),
      })
      .overrideProvider(SimpleFallbackJsonRpcBatchProvider)
      .useValue(new providers.JsonRpcProvider('http://localhost:8545'))
      .overrideProvider(TransportInterface)
      .useValue({
        publish: jest.fn(),
        subscribe: jest.fn(),
        disconnect: jest.fn(),
      })
      .compile();

    const provider = moduleRef.get(SimpleFallbackJsonRpcBatchProvider);

    jest
      .spyOn(provider, 'detectNetwork')
      .mockImplementation(async () => providers.getNetwork(CHAINS.Mainnet));

    jest.spyOn(provider, 'getNetwork').mockImplementation(async () => ({
      chainId: CHAINS.Mainnet,
      name: 'mainnet',
    }));

    keysApiService = moduleRef.get(KeysApiService);

    repositoryService = moduleRef.get(RepositoryService);
    locatorService = moduleRef.get(LocatorService);

    guardianService = moduleRef.get(GuardianService);

    loggerService = moduleRef.get(WINSTON_MODULE_NEST_PROVIDER);
    walletService = moduleRef.get(WalletService);

    jest.spyOn(loggerService, 'log').mockImplementation(() => undefined);
    jest.spyOn(loggerService, 'warn').mockImplementation(() => undefined);
    jest.spyOn(loggerService, 'debug').mockImplementation(() => undefined);

    mockLocator(locatorService);
    await mockRepository(repositoryService);
  });

  // Runs before the successful start below: the readiness latch never resets.
  it('should stay not ready when the start fails', async () => {
    const startupService = guardianService as any;
    jest
      .spyOn(
        startupService.repositoryService as RepositoryService,
        'initOrWaitCachedContracts',
      )
      .mockResolvedValue({ hash: '0x1234' } as any);
    jest
      .spyOn(
        startupService.stakingRouterService as StakingRouterService,
        'getStakingModulesAddresses',
      )
      .mockResolvedValue([]);
    jest
      .spyOn(
        startupService.depositService as DepositRegistryService,
        'initialize',
      )
      .mockResolvedValue(undefined);
    jest
      .spyOn(startupService.securityService as SecurityService, 'initialize')
      .mockResolvedValue({} as GuardianExecutionContext);
    jest
      .spyOn(
        startupService.signingKeysRegistryService as SigningKeysRegistryService,
        'initialize',
      )
      .mockResolvedValue(undefined);
    jest
      .spyOn(startupService, 'setGuardianExecutionContext')
      .mockImplementation(() => undefined);
    jest
      .spyOn(
        startupService.provider as SimpleFallbackJsonRpcBatchProvider,
        'getNetwork',
      )
      .mockResolvedValue({ chainId: CHAINS.Mainnet, name: 'mainnet' });
    // The Keys API reports another chain, so the start stops.
    jest
      .spyOn(
        startupService.keysApiService as KeysApiService,
        'getKeysApiStatus',
      )
      .mockResolvedValue({ appVersion: '5.0.0', chainId: CHAINS.Holesky });
    const subscribe = jest.spyOn(guardianService, 'subscribeToModulesUpdates');
    const logError = jest
      .spyOn(loggerService, 'error')
      .mockImplementation(() => undefined);
    let exited: () => void = () => undefined;
    const exit = new Promise<void>((resolve) => (exited = resolve));
    const processExit = jest.spyOn(process, 'exit').mockImplementation(() => {
      exited();
      return undefined as never;
    });

    try {
      await guardianService.onModuleInit();
      await exit;

      expect(subscribe).not.toHaveBeenCalled();
      expect(isReady()).toBe(false);
    } finally {
      processExit.mockRestore();
      logError.mockRestore();
    }
  });

  it('should apply the guardian context returned during startup', async () => {
    const blockHash = '0x1234';
    const context: GuardianExecutionContext = {
      delegateAddress: '0x0000000000000000000000000000000000000001',
      dsmAddress: '0x0000000000000000000000000000000000000002',
      dsmVersion: 5,
      guardianAddress: '0x0000000000000000000000000000000000000003',
      guardianIndex: 0,
      mode: 'edf',
    };
    const startupRepositoryService = (guardianService as any)
      .repositoryService as RepositoryService;
    const startupStakingRouterService = (guardianService as any)
      .stakingRouterService as StakingRouterService;
    const startupDepositService = (guardianService as any)
      .depositService as DepositRegistryService;
    const startupSecurityService = (guardianService as any)
      .securityService as SecurityService;
    const startupSigningKeysRegistryService = (guardianService as any)
      .signingKeysRegistryService as SigningKeysRegistryService;
    const startupKeysApiService = (guardianService as any)
      .keysApiService as KeysApiService;
    const startupProvider = (guardianService as any)
      .provider as SimpleFallbackJsonRpcBatchProvider;
    jest
      .spyOn(startupRepositoryService, 'initOrWaitCachedContracts')
      .mockResolvedValue({ hash: blockHash } as any);
    jest
      .spyOn(startupStakingRouterService, 'getStakingModulesAddresses')
      .mockResolvedValue([]);
    jest
      .spyOn(startupDepositService, 'initialize')
      .mockResolvedValue(undefined);
    jest.spyOn(startupSecurityService, 'initialize').mockResolvedValue(context);
    jest
      .spyOn(startupSigningKeysRegistryService, 'initialize')
      .mockResolvedValue(undefined);
    jest.spyOn(startupKeysApiService, 'getKeysApiStatus').mockResolvedValue({
      appVersion: '5.0.0',
      chainId: CHAINS.Mainnet,
    });
    jest.spyOn(startupProvider, 'getNetwork').mockResolvedValue({
      chainId: CHAINS.Mainnet,
      name: 'mainnet',
    });
    const setGuardianExecutionContext = jest.spyOn(
      guardianService as any,
      'setGuardianExecutionContext',
    );
    let startupError: unknown;
    let finishStartup: (
      result: { status: 'subscribed' } | { status: 'exited'; error: unknown },
    ) => void = () => undefined;
    const startup = new Promise<
      { status: 'subscribed' } | { status: 'exited'; error: unknown }
    >((resolve) => {
      finishStartup = resolve;
    });
    const logError = jest
      .spyOn(loggerService, 'error')
      .mockImplementation((error) => {
        startupError = error;
      });
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {
      finishStartup({ status: 'exited', error: startupError });
      return undefined as never;
    });
    jest
      .spyOn(guardianService, 'subscribeToModulesUpdates')
      .mockImplementation(() => finishStartup({ status: 'subscribed' }));

    try {
      await guardianService.onModuleInit();
      const result = await startup;

      expect(result).toEqual({ status: 'subscribed' });
      expect(setGuardianExecutionContext).toHaveBeenCalledWith(context);
      expect(exit).not.toHaveBeenCalled();
      expect(isReady()).toBe(true);
    } finally {
      exit.mockRestore();
      logError.mockRestore();
    }
  });

  describe('ignoreDeposits', () => {
    const makeModuleData = (overrides = {}) => ({
      blockHash: '0x1234',
      vettedUnusedKeys: [],
      nonce: 1,
      stakingModuleId: 1,
      stakingModuleAddress: '0x1',
      lastChangedBlockHash: '0x1',
      duplicatedKeys: [],
      invalidKeys: [],
      frontRunKeys: [],
      crossTypeKeys: [],
      unresolvedDuplicatedKeys: [],
      isModuleDepositsPaused: false,
      ...overrides,
    });

    const ignoreDeposits = ({
      moduleData = {},
      hasFrontRunning = false,
      hasWrongWCType = false,
      hasInvalidSignatureDeposit = false,
      alreadyPausedDeposits = false,
    }: {
      moduleData?: Record<string, unknown>;
      hasFrontRunning?: boolean;
      hasWrongWCType?: boolean;
      hasInvalidSignatureDeposit?: boolean;
      alreadyPausedDeposits?: boolean;
    } = {}) =>
      (guardianService as any).ignoreDeposits(
        makeModuleData(moduleData),
        hasFrontRunning,
        hasWrongWCType,
        hasInvalidSignatureDeposit,
        alreadyPausedDeposits,
        1,
      );

    it('should not ignore deposits when no issues found', () => {
      const result = ignoreDeposits();
      expect(result).toBe(false);
    });

    it('should ignore deposits when module is paused', () => {
      const result = ignoreDeposits({
        moduleData: {
          isModuleDepositsPaused: true,
        },
      });
      expect(result).toBe(true);
    });

    it('should ignore deposits when hasFrontRunning is true', () => {
      const result = ignoreDeposits({ hasFrontRunning: true });
      expect(result).toBe(true);
    });

    it('should ignore deposits when hasWrongWCType is true', () => {
      const result = ignoreDeposits({ hasWrongWCType: true });
      expect(result).toBe(true);
    });

    it('should ignore deposits when hasInvalidSignatureDeposit is true', () => {
      const result = ignoreDeposits({ hasInvalidSignatureDeposit: true });
      expect(result).toBe(true);
    });

    it('should ignore deposits when alreadyPausedDeposits is true', () => {
      const result = ignoreDeposits({ alreadyPausedDeposits: true });
      expect(result).toBe(true);
    });

    it('should ignore deposits when there are invalid keys', () => {
      const result = ignoreDeposits({
        moduleData: { invalidKeys: [{ key: '0xk' }] },
      });
      expect(result).toBe(true);
    });

    it('should ignore deposits when there are front-run keys', () => {
      const result = ignoreDeposits({
        moduleData: { frontRunKeys: [{ key: '0xk' }] },
      });
      expect(result).toBe(true);
    });

    it('should ignore deposits when there are duplicated keys', () => {
      const result = ignoreDeposits({
        moduleData: { duplicatedKeys: [{ key: '0xk' }] },
      });
      expect(result).toBe(true);
    });

    it('should ignore deposits when there are cross-type keys', () => {
      const result = ignoreDeposits({
        moduleData: { crossTypeKeys: [{ key: '0xk' }] },
      });
      expect(result).toBe(true);
    });

    it('should ignore deposits when there are unresolved duplicated keys', () => {
      const result = ignoreDeposits({
        moduleData: { unresolvedDuplicatedKeys: [{ key: '0xk' }] },
      });
      expect(result).toBe(true);
    });
  });

  it('exports and logs the edf guardian mode', () => {
    const mode = 'edf';
    const dsmVersion = 5;
    const firstWallet = '0x0000000000000000000000000000000000000001';
    const secondWallet = '0x0000000000000000000000000000000000000004';
    const context = {
      delegateAddress: firstWallet,
      dsmAddress: '0x0000000000000000000000000000000000000002',
      dsmVersion,
      guardianAddress: '0x0000000000000000000000000000000000000003',
      guardianIndex: 0,
      mode,
    };

    jest
      .spyOn(walletService, 'addresses', 'get')
      .mockReturnValue([firstWallet, secondWallet]);
    const guardianInfoMetric = (guardianService as any).guardianInfoMetric;
    const reset = jest.spyOn(guardianInfoMetric, 'reset');
    const set = jest.spyOn(guardianInfoMetric, 'set');
    reset.mockClear();
    set.mockClear();

    (guardianService as any).setGuardianExecutionContext(context);

    expect(reset).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenNthCalledWith(
      1,
      {
        mode,
        dsmVersion: dsmVersion.toString(),
        dsmAddress: context.dsmAddress,
        guardianAddress: context.guardianAddress,
        activeWalletAddress: firstWallet,
        walletAddress: firstWallet,
        isActive: 'true',
      },
      1,
    );
    expect(set).toHaveBeenNthCalledWith(
      2,
      {
        mode,
        dsmVersion: dsmVersion.toString(),
        dsmAddress: context.dsmAddress,
        guardianAddress: context.guardianAddress,
        activeWalletAddress: firstWallet,
        walletAddress: secondWallet,
        isActive: 'false',
      },
      1,
    );

    expect(loggerService.log).toHaveBeenCalledWith(
      `Guardian execution mode: ${mode}`,
      {
        delegateAddress: context.delegateAddress,
        dsmAddress: context.dsmAddress,
        dsmVersion,
        guardianAddress: context.guardianAddress,
      },
    );
  });

  it('should exit if the previous call is not completed', async () => {
    // OneAtTime test
    const getOperatorsAndModulesMock = jest
      .spyOn(keysApiService, 'getModules')
      .mockImplementation(async () => ({
        data: [],
        elBlockSnapshot: {
          blockNumber: 0,
          blockHash: 'string',
          timestamp: 0,
          lastChangedBlockHash: '',
        },
      }));

    jest.spyOn(keysApiService, 'getKeys').mockImplementation(async () => ({
      data: [],
      meta: {
        elBlockSnapshot: {
          blockNumber: 0,
          blockHash: 'string',
          timestamp: 0,
          lastChangedBlockHash: '',
        },
      },
    }));

    const isNeedToProcessNewStatMock = jest
      .spyOn(guardianService, 'isNeedToProcessNewState')
      .mockImplementation(() => false);

    // run concurrently and check that second attempt
    await Promise.all([
      guardianService.handleNewBlock(),
      guardianService.handleNewBlock(),
    ]);

    expect(isNeedToProcessNewStatMock).toHaveBeenCalledTimes(1);
    expect(getOperatorsAndModulesMock).toHaveBeenCalledTimes(1);
  });

  describe('pause conditions', () => {
    const runCycle = async (flags: Partial<BlockData>) => {
      const meta = {
        elBlockSnapshot: {
          blockNumber: 1,
          blockHash: '0xhash',
          timestamp: 0,
          lastChangedBlockHash: '',
        },
      };
      jest
        .spyOn(keysApiService, 'getModules')
        .mockResolvedValue({ data: [], ...meta });
      jest
        .spyOn(keysApiService, 'getKeys')
        .mockResolvedValue({ data: [], meta });

      jest
        .spyOn(repositoryService, 'initCachedContracts')
        .mockResolvedValue(undefined);

      const service = guardianService as any;
      jest
        .spyOn(service.depositService, 'handleNewBlock')
        .mockResolvedValue(undefined);
      jest.spyOn(service, 'setGuardianExecutionContext').mockReturnValue(null);
      jest.spyOn(service, 'collectData').mockResolvedValue({
        stakingModulesData: [],
        blockData: {
          guardianContext: {},
          alreadyPausedDeposits: false,
          hasFrontRunning: false,
          hasWrongWCType: false,
          hasInvalidSignatureDeposit: false,
          ...flags,
        },
      });
      const handlePause = jest
        .spyOn(service.stakingModuleGuardService, 'handlePause')
        .mockResolvedValue(undefined);
      const handleKeys = jest
        .spyOn(service, 'handleKeys')
        .mockResolvedValue(undefined);

      await guardianService.handleNewBlock();

      return { handlePause, handleKeys };
    };

    it.each([
      'hasFrontRunning',
      'hasWrongWCType',
      'hasInvalidSignatureDeposit',
    ])('should pause and skip deposits when %s is true', async (flag) => {
      const { handlePause, handleKeys } = await runCycle({ [flag]: true });

      expect(handlePause).toHaveBeenCalledTimes(1);
      expect(handleKeys).not.toHaveBeenCalled();
    });

    it('should not pause when no condition is met', async () => {
      const { handlePause, handleKeys } = await runCycle({});

      expect(handlePause).not.toHaveBeenCalled();
      expect(handleKeys).toHaveBeenCalledTimes(1);
    });

    it('should not pause again when deposits are already paused', async () => {
      const { handlePause } = await runCycle({
        hasInvalidSignatureDeposit: true,
        alreadyPausedDeposits: true,
      });

      expect(handlePause).not.toHaveBeenCalled();
    });
  });

  /**
   * Captures the timeout timer that OneAtTime sets for a handleKeys run.
   * A test fires it by hand; every other timer stays real.
   */
  const captureTimeouts = (timeoutMs: number) => {
    const fire: Array<() => void> = [];
    const realSetTimeout = global.setTimeout;
    const spy = jest.spyOn(global, 'setTimeout').mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms !== timeoutMs) return realSetTimeout(callback, ms, ...args);

      fire.push(() => callback(...args));
      return realSetTimeout(() => undefined, 0);
    }) as typeof setTimeout);

    return { fire, restore: () => spy.mockRestore() };
  };

  describe('handleKeys and the OneAtTime timeout', () => {
    const HANDLE_KEYS_TIMEOUT_MS = 600_000;
    const blockData = { blockHash: '0x01', blockNumber: 1 };

    let service: any;
    let timeouts: ReturnType<typeof captureTimeouts>;
    let updateCache: jest.SpyInstance;
    let handleUnvetting: jest.SpyInstance;
    let handleDeposit: jest.SpyInstance;
    let setLastProcessedStateMeta: jest.SpyInstance;
    let logError: jest.SpyInstance;

    const hold = () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => (release = resolve));
      return { promise, release };
    };
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const signalOfRun = (run: number): AbortSignal =>
      updateCache.mock.calls[run][1];

    beforeEach(() => {
      timeouts = captureTimeouts(HANDLE_KEYS_TIMEOUT_MS);

      service = guardianService as any;
      logError = jest
        .spyOn(loggerService, 'error')
        .mockImplementation(() => undefined);
      updateCache = jest
        .spyOn(service.signingKeysRegistryService, 'handleNewBlock')
        .mockResolvedValue(undefined);
      jest
        .spyOn(service.stakingModuleDataCollectorService, 'checkKeys')
        .mockResolvedValue(undefined);
      jest
        .spyOn(service.guardianMessageService, 'pingMessageBroker')
        .mockResolvedValue(undefined);
      handleUnvetting = jest
        .spyOn(service, 'handleUnvetting')
        .mockResolvedValue(undefined);
      handleDeposit = jest
        .spyOn(service, 'handleDeposit')
        .mockResolvedValue(undefined);
      setLastProcessedStateMeta = jest.spyOn(
        service,
        'setLastProcessedStateMeta',
      );
    });

    afterEach(() => {
      timeouts.restore();
    });

    it('should pass an active signal to the cache update and finish in time', async () => {
      await service.handleKeys([], blockData, []);

      expect(updateCache).toHaveBeenCalledTimes(1);
      expect(signalOfRun(0)).toBeInstanceOf(AbortSignal);
      expect(signalOfRun(0).aborted).toBe(false);
      expect(handleUnvetting).toHaveBeenCalledTimes(1);
      expect(handleDeposit).toHaveBeenCalledTimes(1);
      expect(setLastProcessedStateMeta).toHaveBeenCalledTimes(1);
      expect(logError).not.toHaveBeenCalled();
    });

    it('should not unvet or deposit when the timeout comes during the cache update', async () => {
      const cacheUpdate = hold();
      updateCache.mockImplementationOnce(() => cacheUpdate.promise);

      const run = service.handleKeys([], blockData, []);
      timeouts.fire[0]();
      await run;

      expect(String(logError.mock.calls[0][0])).toContain(
        `Timeout: handleKeys took longer than ${HANDLE_KEYS_TIMEOUT_MS}ms`,
      );
      expect(signalOfRun(0).aborted).toBe(true);

      // the cache update of the old run ends after the timeout
      cacheUpdate.release();
      await flush();

      expect(handleUnvetting).not.toHaveBeenCalled();
      expect(handleDeposit).not.toHaveBeenCalled();
      expect(setLastProcessedStateMeta).not.toHaveBeenCalled();
    });

    it('should not deposit when the timeout comes during unvetting', async () => {
      const unvetting = hold();
      handleUnvetting.mockImplementationOnce(() => unvetting.promise);

      // the run reaches unvetting and waits there
      const run = service.handleKeys([], blockData, []);
      await flush();
      expect(handleUnvetting).toHaveBeenCalledTimes(1);

      timeouts.fire[0]();
      await run;
      expect(signalOfRun(0).aborted).toBe(true);

      unvetting.release();
      await flush();

      expect(handleUnvetting).toHaveBeenCalledTimes(1);
      expect(handleDeposit).not.toHaveBeenCalled();
      expect(setLastProcessedStateMeta).not.toHaveBeenCalled();
    });

    it('should not move the processed block back when the timeout comes during deposits', async () => {
      const deposit = hold();
      handleDeposit.mockImplementationOnce(() => deposit.promise);

      // the first run reaches deposits and waits there
      const firstRun = service.handleKeys([], blockData, []);
      await flush();
      expect(handleDeposit).toHaveBeenCalledTimes(1);

      timeouts.fire[0]();
      await firstRun;
      expect(signalOfRun(0).aborted).toBe(true);

      // the next run finishes with a newer block
      await service.handleKeys([], { blockHash: '0x02', blockNumber: 2 }, []);

      // the first run wakes up later and saves nothing
      deposit.release();
      await flush();

      expect(setLastProcessedStateMeta).toHaveBeenCalledTimes(1);
      expect(setLastProcessedStateMeta).toHaveBeenCalledWith({
        blockHash: '0x02',
        blockNumber: 2,
      });
    });

    it('should start the next run with its own signal after the timeout', async () => {
      const cacheUpdate = hold();
      updateCache.mockImplementationOnce(() => cacheUpdate.promise);

      // the first run passes its timeout inside the cache update
      const firstRun = service.handleKeys([], blockData, []);
      timeouts.fire[0]();
      await firstRun;

      // the next run is admitted and finishes
      await service.handleKeys([], { blockHash: '0x02', blockNumber: 2 }, []);

      expect(updateCache).toHaveBeenCalledTimes(2);
      expect(signalOfRun(0).aborted).toBe(true);
      expect(signalOfRun(1).aborted).toBe(false);
      expect(signalOfRun(1)).not.toBe(signalOfRun(0));
      expect(handleUnvetting).toHaveBeenCalledTimes(1);
      expect(handleDeposit).toHaveBeenCalledTimes(1);

      // the first run wakes up later and adds nothing
      cacheUpdate.release();
      await flush();

      expect(handleUnvetting).toHaveBeenCalledTimes(1);
      expect(handleDeposit).toHaveBeenCalledTimes(1);
      expect(setLastProcessedStateMeta).toHaveBeenCalledTimes(1);
      expect(setLastProcessedStateMeta).toHaveBeenCalledWith({
        blockHash: '0x02',
        blockNumber: 2,
      });
    });
  });

  describe('handleKeys with a real signing keys cache', () => {
    const HANDLE_KEYS_TIMEOUT_MS = 600_000;
    const FIRST_FINALIZED_BLOCK = 25_000;
    const SECOND_FINALIZED_BLOCK = 25_060;
    const MODULE_A = `0x${'11'.repeat(20)}`;
    const MODULE_B = `0x${'22'.repeat(20)}`;
    const KEY = `0x${'ab'.repeat(48)}`;
    const keyEvent = {
      operatorIndex: 1,
      key: KEY,
      moduleAddress: MODULE_A,
      logIndex: 3,
      blockNumber: 25_030,
      blockHash: `0x${'01'.repeat(32)}`,
    };
    const stakingModulesData = [
      { stakingModuleAddress: MODULE_A, stakingModuleId: 1 },
      { stakingModuleAddress: MODULE_B, stakingModuleId: 2 },
    ];
    const { signal } = new AbortController();

    let service: any;
    let store: any;
    let timeouts: ReturnType<typeof captureTimeouts>;

    beforeEach(async () => {
      service = guardianService as any;
      store = service.signingKeysRegistryService.store;
      store.cacheDir = 'leveldb-spec';
      store.cacheLayerDir = 'guardian-service-spec';
      await store.initialize();

      // only the timeout of OneAtTime is captured, the cache works with real I/O
      timeouts = captureTimeouts(HANDLE_KEYS_TIMEOUT_MS);
    });

    afterEach(async () => {
      timeouts.restore();

      try {
        await store.deleteCache(signal);
        await store.close();
      } catch (error) {}
    });

    it('should reject the cache write of a run that passed its timeout', async () => {
      const registry = service.signingKeysRegistryService;
      const logError = jest
        .spyOn(loggerService, 'error')
        .mockImplementation(() => undefined);
      const handleUnvetting = jest
        .spyOn(service, 'handleUnvetting')
        .mockResolvedValue(undefined);
      const handleDeposit = jest
        .spyOn(service, 'handleDeposit')
        .mockResolvedValue(undefined);
      jest
        .spyOn(service.stakingModuleDataCollectorService, 'checkKeys')
        .mockResolvedValue(undefined);
      jest
        .spyOn(service.guardianMessageService, 'pingMessageBroker')
        .mockResolvedValue(undefined);
      jest.spyOn(registry, 'getDeploymentBlockByNetwork').mockResolvedValue(0);
      jest
        .spyOn(registry.provider, 'getBlock')
        .mockResolvedValueOnce({ number: FIRST_FINALIZED_BLOCK })
        .mockResolvedValueOnce({ number: SECOND_FINALIZED_BLOCK });

      let requestStarted!: () => void;
      const firstRequestStarted = new Promise<void>(
        (resolve) => (requestStarted = resolve),
      );
      let finishFirstRequest!: () => void;
      const firstRequest = new Promise<void>(
        (resolve) => (finishFirstRequest = resolve),
      );

      // the last events request of the first run hangs, nothing can cancel it
      jest
        .spyOn(registry.fetcher, 'fetchEventsFallOver')
        .mockImplementation(async (...range: unknown[]) => {
          const [startBlock, endBlock] = range as [number, number];

          if (endBlock === FIRST_FINALIZED_BLOCK) {
            requestStarted();
            await firstRequest;
          }

          const events =
            keyEvent.blockNumber >= startBlock &&
            keyEvent.blockNumber <= endBlock
              ? [keyEvent]
              : [];

          return { events, startBlock, endBlock };
        });

      // the cache of a daemon that ran with one module
      await store.insertEventsCacheBatch(
        {
          headers: {
            stakingModulesAddresses: [MODULE_A],
            startBlock: 0,
            endBlock: 24_000,
          },
          data: [],
        },
        signal,
      );

      // the first run sees a new module, clears the cache and rebuilds it
      const firstRun = service.handleKeys(
        stakingModulesData,
        { blockHash: '0x01', blockNumber: 25_100 },
        [],
      );
      await firstRequestStarted;
      expect((await store.getHeader()).headers.endBlock).toEqual(20_000);

      // the timeout of the first run comes while its request hangs
      timeouts.fire[0]();
      await firstRun;
      expect(String(logError.mock.calls[0][0])).toContain(
        `Timeout: handleKeys took longer than ${HANDLE_KEYS_TIMEOUT_MS}ms`,
      );

      // the next run continues from the stored header and finishes
      await service.handleKeys(
        stakingModulesData,
        { blockHash: '0x02', blockNumber: 25_101 },
        [],
      );
      expect((await store.getHeader()).headers.endBlock).toEqual(
        SECOND_FINALIZED_BLOCK,
      );
      expect(handleUnvetting).toHaveBeenCalledTimes(1);

      // the request of the first run returns, and the run tries to write
      const write = jest.spyOn(store, 'insertEventsCacheBatch');
      finishFirstRequest();
      for (let i = 0; i < 100 && write.mock.calls.length === 0; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(write).toHaveBeenCalledTimes(1);
      await expect(write.mock.results[0].value).rejects.toThrow(
        `Timeout: handleKeys took longer than ${HANDLE_KEYS_TIMEOUT_MS}ms`,
      );

      // the cache keeps the state of the second run
      const cached = await store.getCachedEvents([KEY]);
      expect(cached.headers.endBlock).toEqual(SECOND_FINALIZED_BLOCK);
      expect(cached.data).toEqual([keyEvent]);
      expect(handleUnvetting).toHaveBeenCalledTimes(1);
      expect(handleDeposit).toHaveBeenCalledTimes(1);
    });
  });
});
