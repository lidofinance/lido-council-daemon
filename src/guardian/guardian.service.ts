import {
  Inject,
  Injectable,
  LoggerService,
  OnModuleInit,
} from '@nestjs/common';
import { compare } from 'compare-versions';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { SchedulerRegistry } from '@nestjs/schedule';
import { DepositRegistryService } from 'contracts/deposits-registry';
import { SecurityService } from 'contracts/security';
import type { GuardianExecutionContext } from 'contracts/security';
import { RepositoryService } from 'contracts/repository';
import {
  GUARDIAN_DEPOSIT_JOB_DURATION_MS,
  GUARDIAN_DEPOSIT_JOB_NAME,
} from './guardian.constants';
import { OneAtTime } from 'common/decorators';
import { StakingModuleDataCollectorService } from 'staking-module-data-collector';

import { BlockDataCollectorService } from './block-data-collector';

import { StakingModuleGuardService } from './staking-module-guard';
import { GuardianMessageService } from './guardian-message';
import { GuardianMetricsService } from './guardian-metrics';
import { BlockData, StakingModuleData } from './interfaces';
import { SimpleFallbackJsonRpcBatchProvider } from '@lido-nestjs/execution';
import { KeysApiService } from 'keys-api/keys-api.service';
import {
  MIN_KAPI_VERSION,
  GUARDIAN_PING_BLOCKS_PERIOD,
  GUARDIAN_HANDLE_KEYS_TIMEOUT_MS,
} from './guardian.constants';
import { UnvettingService } from './unvetting/unvetting.service';
import { RegistryKey } from 'keys-api/interfaces/RegistryKey';
import { StakingRouterService } from 'contracts/staking-router';
import { ELBlockSnapshot } from 'keys-api/interfaces/ELBlockSnapshot';
import { SRModule } from 'keys-api/interfaces';
import { SigningKeysRegistryService } from 'contracts/signing-keys-registry';
import { InjectMetric } from '@willsoto/nestjs-prometheus';
import { METRIC_GUARDIAN_INFO, METRIC_JOB_DURATION } from 'common/prometheus';
import { Gauge, Histogram } from '@prometheus-io/client';
import { DeepReadonly } from 'common/ts-utils';
import { buildModuleWc } from './withdrawal-credentials';
import { WalletService } from 'wallet';
import { markReady } from 'health/readiness';

@Injectable()
export class GuardianService implements OnModuleInit {
  protected lastProcessedStateMeta?: { blockHash: string; blockNumber: number };
  private lastPingBlock?: number;
  private lastGuardianExecutionContext?: GuardianExecutionContext;
  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER)
    private logger: LoggerService,
    private repositoryService: RepositoryService,

    private schedulerRegistry: SchedulerRegistry,

    private depositService: DepositRegistryService,
    private securityService: SecurityService,
    private stakingModuleDataCollectorService: StakingModuleDataCollectorService,

    private blockDataCollectorService: BlockDataCollectorService,
    private stakingModuleGuardService: StakingModuleGuardService,
    private guardianMessageService: GuardianMessageService,
    private guardianMetricsService: GuardianMetricsService,

    private provider: SimpleFallbackJsonRpcBatchProvider,
    private keysApiService: KeysApiService,
    private signingKeysRegistryService: SigningKeysRegistryService,

    private unvettingService: UnvettingService,

    private stakingRouterService: StakingRouterService,
    private walletService: WalletService,

    @InjectMetric(METRIC_JOB_DURATION)
    private jobDurationMetric: Histogram<string>,
    @InjectMetric(METRIC_GUARDIAN_INFO)
    private guardianInfoMetric: Gauge<string>,
  ) {}

  public async onModuleInit(): Promise<void> {
    // Does not wait for completion, to avoid blocking the app initialization
    (async () => {
      try {
        // potentially very long await
        const block = await this.repositoryService.initOrWaitCachedContracts();
        const blockHash = block.hash;

        const stakingRouterModuleAddresses =
          await this.stakingRouterService.getStakingModulesAddresses(blockHash);

        const [, guardianContext] = await Promise.all([
          this.depositService.initialize(),
          this.securityService.initialize({ blockHash }),
          this.signingKeysRegistryService.initialize(
            stakingRouterModuleAddresses,
          ),
        ]);
        this.setGuardianExecutionContext(guardianContext);

        const network = await this.provider.getNetwork();
        const chainId = network.chainId;
        const keysApiStatus = await this.keysApiService.getKeysApiStatus();

        if (chainId !== keysApiStatus.chainId) {
          this.logger.warn('Wrong KAPI chainId', {
            chainId,
            keysApiChainId: keysApiStatus.chainId,
          });
          throw new Error(
            'The ChainId in KeysAPI must match the ChainId in EL Node',
          );
        }

        if (!compare(keysApiStatus.appVersion, MIN_KAPI_VERSION, '>=')) {
          this.logger.warn('Wrong KAPI version', {
            minKAPIVersion: MIN_KAPI_VERSION,
            keysApiVersion: keysApiStatus.appVersion,
          });
          throw new Error(
            `The KAPI version must be greater than or equal to ${MIN_KAPI_VERSION}`,
          );
        }

        this.subscribeToModulesUpdates();
        markReady();
      } catch (error) {
        this.logger.error(error);
        process.exit(1);
      }
    })();
  }

  /**
   * Subscribes to the staking router modules updates
   */
  public subscribeToModulesUpdates() {
    const interval = setInterval(
      () => this.handleNewBlock().catch((error) => this.logger.error(error)),
      GUARDIAN_DEPOSIT_JOB_DURATION_MS,
    );

    this.schedulerRegistry.addInterval(GUARDIAN_DEPOSIT_JOB_NAME, interval);

    this.logger.log('GuardianService subscribed to Ethereum events');
  }

  /**
   * Handles the appearance of a new block in the network
   */
  @OneAtTime()
  public async handleNewBlock(): Promise<void> {
    this.logger.log('Beginning of the processing of the new Guardian cycle');

    try {
      const endTimer = this.jobDurationMetric
        .labels({ jobName: 'handleNewBlock' })
        .startTimer();

      // Fetch the minimum required data fro Keys Api to make an early exit
      const { data: stakingModules, elBlockSnapshot: firstRequestMeta } =
        await this.keysApiService.getModules();

      const { blockHash, blockNumber } = firstRequestMeta;

      // Compare the block stored in memory from the previous iteration with the current block from the Keys API.
      const isNewBlock = this.isNeedToProcessNewState({
        blockHash,
        blockNumber,
      });

      if (!isNewBlock) {
        this.logGuardianExecutionMode();
        return;
      }

      const stakingModulesCount = stakingModules.length;

      this.logger.log('Staking modules loaded', {
        modulesCount: stakingModulesCount,
      });

      const endTimerKeysReq = this.jobDurationMetric
        .labels({ jobName: 'keysReq' })
        .startTimer();

      // fetch all lido keys
      const { data: lidoKeys } =
        await this.keysApiService.getKeys(firstRequestMeta);

      endTimerKeysReq();

      // contracts initialization
      await this.repositoryService.initCachedContracts({ blockHash });

      await this.depositService.handleNewBlock();

      const { stakingModulesData, blockData } = await this.collectData(
        stakingModules,
        firstRequestMeta,
        lidoKeys,
      );

      this.setGuardianExecutionContext(blockData.guardianContext);

      if (
        !blockData.alreadyPausedDeposits &&
        (blockData.hasFrontRunning ||
          blockData.hasWrongWCType ||
          blockData.hasInvalidSignatureDeposit)
      ) {
        await this.stakingModuleGuardService.handlePause(blockData);
        return;
      }

      // To avoid blocking the pause due to a potentially lengthy SigningKeyAdded
      // events cache update, which can occur when the modules list changes:
      // run key checks and send deposit messages to the queue without waiting.
      this.handleKeys(stakingModulesData, blockData, lidoKeys)
        .catch(this.logger.error)
        .finally(() => {
          this.logger.log(
            'End of unvetting and deposits processing by Guardian',
          );
          endTimer();
        });
    } catch (error) {
      this.logger.error('Guardian cycle processing error');
      this.logger.error(error);
    } finally {
      this.logger.log('End of pause processing by Guardian');
    }
  }

  private logGuardianExecutionMode(): void {
    const context = this.lastGuardianExecutionContext;
    if (!context) return;

    this.logger.log(`Guardian execution mode: ${context.mode}`, {
      delegateAddress: context.delegateAddress,
      dsmAddress: context.dsmAddress,
      dsmVersion: context.dsmVersion,
      guardianAddress: context.guardianAddress,
    });
  }

  private setGuardianExecutionContext(context: GuardianExecutionContext): void {
    this.lastGuardianExecutionContext = context;
    this.guardianInfoMetric.reset();

    for (const walletAddress of this.walletService.addresses) {
      this.guardianInfoMetric.set(
        {
          mode: context.mode,
          dsmVersion: context.dsmVersion.toString(),
          dsmAddress: context.dsmAddress,
          guardianAddress: context.guardianAddress,
          activeWalletAddress: context.delegateAddress,
          walletAddress,
          isActive: String(
            walletAddress.toLowerCase() ===
              context.delegateAddress.toLowerCase(),
          ),
        },
        1,
      );
    }

    this.logGuardianExecutionMode();
  }

  private async collectData(
    stakingModules: SRModule[],
    meta: ELBlockSnapshot,
    lidoKeys: DeepReadonly<RegistryKey[]>,
  ) {
    const { blockHash, blockNumber } = meta;

    // Fetch per-module withdrawal credentials once, pass to both services
    const moduleWCMap = await this.fetchModuleWithdrawalCredentials(
      stakingModules,
      blockHash,
    );

    const [blockData, stakingModulesData] = await Promise.all([
      this.blockDataCollectorService.getCurrentBlockData({
        blockHash,
        blockNumber,
        moduleWCMap,
        lidoKeys,
      }),
      // Construct the Staking Module data array using information fetched from the Keys API,
      // identifying vetted unused keys and checking the module pause status
      this.stakingModuleDataCollectorService.collectStakingModuleData({
        stakingModules,
        meta,
        lidoKeys,
        moduleWCMap,
      }),
    ]);

    this.logger.debug?.('Current block data loaded', {
      guardianIndex: blockData.guardianIndex,
      blockNumber: blockNumber,
      blockHash: blockHash,
      securityVersion: blockData.securityVersion,
    });

    return { blockData, stakingModulesData };
  }

  /**
   * This method check keys and if they are correct send deposit message in queue, another way send unvet transaction
   */
  @OneAtTime(GUARDIAN_HANDLE_KEYS_TIMEOUT_MS, { abortSignalIndex: 3 })
  private async handleKeys(
    stakingModulesData: StakingModuleData[],
    blockData: BlockData,
    lidoKeys: DeepReadonly<RegistryKey[]>,
    // argument 3: passed by OneAtTime and aborted on its timeout. After that the next run can start,
    // so this run must not write to the cache, act on its data or save its block as processed
    abortSignal?: AbortSignal,
  ) {
    const signal = abortSignal as AbortSignal;

    // check lido keys
    await this.checkKeys(stakingModulesData, blockData, lidoKeys, signal);
    signal.throwIfAborted();
    // unvet keys if need
    await this.handleUnvetting(stakingModulesData, blockData);
    signal.throwIfAborted();
    await this.handleDeposit(stakingModulesData, blockData);
    // a newer run may already have saved its block: this run must not move the state back
    signal.throwIfAborted();

    const { blockHash, blockNumber } = blockData;

    if (
      !this.lastPingBlock ||
      this.lastPingBlock + GUARDIAN_PING_BLOCKS_PERIOD <= blockNumber
    ) {
      this.lastPingBlock = blockNumber;
      this.guardianMessageService
        .pingMessageBroker(
          stakingModulesData.map(({ stakingModuleId }) => stakingModuleId),
          blockData,
        )
        .catch((error) => this.logger.error(error));
    }

    this.setLastProcessedStateMeta({
      blockHash,
      blockNumber,
    });
  }

  private async checkKeys(
    stakingModulesData: StakingModuleData[],
    blockData: BlockData,
    lidoKeys: DeepReadonly<RegistryKey[]>,
    signal: AbortSignal,
  ) {
    const stakingRouterModuleAddresses = stakingModulesData.map(
      (stakingModule) => stakingModule.stakingModuleAddress,
    );
    // update cache if needs
    await this.signingKeysRegistryService.handleNewBlock(
      stakingRouterModuleAddresses,
      signal,
    );

    // check keys on duplicates, attempts of front-run and check signatures
    await this.stakingModuleDataCollectorService.checkKeys(
      stakingModulesData,
      lidoKeys,
      blockData,
    );
  }

  private async handleUnvetting(
    stakingModulesData: StakingModuleData[],
    blockData: BlockData,
  ) {
    const firstInvalidModule = this.findFirstInvalidModule(stakingModulesData);

    if (!firstInvalidModule) {
      this.logger.log(
        'Keys of all modules are correct. No need in unvetting.',
        {
          blockHash: blockData.blockHash,
        },
      );
      return;
    }

    await this.unvettingService.handleUnvetting(firstInvalidModule, blockData);
  }

  private findFirstInvalidModule(
    stakingModulesData: StakingModuleData[],
  ): StakingModuleData | undefined {
    return stakingModulesData.find((moduleData) =>
      this.hasInvalidKeys(moduleData),
    );
  }

  private hasInvalidKeys(moduleData: StakingModuleData): boolean {
    const keys = moduleData.invalidKeys.concat(
      moduleData.duplicatedKeys,
      moduleData.frontRunKeys,
      moduleData.crossTypeKeys,
    );
    return keys.length > 0;
  }

  private async handleDeposit(
    stakingModulesData: StakingModuleData[],
    blockData: BlockData,
  ) {
    await Promise.all(
      stakingModulesData.map(async (stakingModuleData) => {
        this.guardianMetricsService.collectMetrics(
          stakingModuleData,
          blockData,
        );

        if (
          this.ignoreDeposits(
            stakingModuleData,
            blockData.hasFrontRunning,
            blockData.hasWrongWCType,
            blockData.hasInvalidSignatureDeposit,
            blockData.alreadyPausedDeposits,
            stakingModuleData.stakingModuleId,
          )
        ) {
          return;
        }

        await this.stakingModuleGuardService.handleCorrectKeys(
          stakingModuleData,
          blockData,
        );
      }),
    );
  }

  private ignoreDeposits(
    stakingModuleData: StakingModuleData,
    hasFrontRunning: boolean,
    hasWrongWCType: boolean,
    hasInvalidSignatureDeposit: boolean,
    alreadyPausedDeposits: boolean,
    stakingModuleId: number,
  ): boolean {
    const keysForUnvetting = stakingModuleData.invalidKeys.concat(
      stakingModuleData.frontRunKeys,
      stakingModuleData.duplicatedKeys,
      stakingModuleData.crossTypeKeys,
    );

    // if neither of this conditions is true, deposits are allowed for module
    const ignoreDeposits =
      keysForUnvetting.length > 0 ||
      stakingModuleData.unresolvedDuplicatedKeys.length > 0 ||
      alreadyPausedDeposits ||
      hasFrontRunning ||
      hasWrongWCType ||
      hasInvalidSignatureDeposit ||
      stakingModuleData.isModuleDepositsPaused;

    if (ignoreDeposits) {
      this.logger.warn('Deposits are not available', {
        keysForUnvetting: keysForUnvetting.length,
        duplicates: stakingModuleData.unresolvedDuplicatedKeys.length,
        alreadyPausedDeposits,
        hasFrontRunning,
        hasWrongWCType,
        hasInvalidSignatureDeposit,
        isModuleDepositsPaused: stakingModuleData.isModuleDepositsPaused,
        stakingModuleId,
      });
    }

    return ignoreDeposits;
  }

  public isNeedToProcessNewState(newMeta: {
    blockHash: string;
    blockNumber: number;
  }) {
    const lastMeta = this.lastProcessedStateMeta;
    if (!lastMeta) return true;
    if (lastMeta.blockNumber > newMeta.blockNumber) {
      this.logger.error('Keys API returns old state', { newMeta, lastMeta });
      return false;
    }
    const isSameBlock = lastMeta.blockHash === newMeta.blockHash;

    if (isSameBlock) {
      this.logger.log(`The block has not changed since the last cycle. Exit`, {
        newMeta,
      });
    }

    return !isSameBlock;
  }

  private setLastProcessedStateMeta(newMeta: {
    blockHash: string;
    blockNumber: number;
  }) {
    this.lastProcessedStateMeta = newMeta;
  }

  private async fetchModuleWithdrawalCredentials(
    stakingModules: SRModule[],
    blockHash: string,
  ): Promise<Record<string, string>> {
    // Each module's WC differs only in the first byte (withdrawalCredentialsType),
    // which is available from KAPI via SRModule.
    const baseWC = await this.stakingRouterService.getWithdrawalCredentials({
      blockHash,
    });

    return Object.fromEntries(
      stakingModules.map((m) => [
        m.stakingModuleAddress,
        buildModuleWc(m.withdrawalCredentialsType, baseWC),
      ]),
    );
  }
}
