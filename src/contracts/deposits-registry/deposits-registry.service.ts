import { Inject, Injectable, LoggerService } from '@nestjs/common';
import { performance } from 'perf_hooks';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';
import { SimpleFallbackJsonRpcBatchProvider } from '@lido-nestjs/execution';
import {
  DEPOSIT_EVENTS_STEP,
  DEPOSIT_EVENTS_STEP_DEFAULT,
  DEPOSIT_REGISTRY_FINALIZED_TAG,
} from './deposits-registry.constants';
import {
  VerifiedDepositEventsCache,
  VerifiedDepositedEventGroup,
  VerifiedDepositEvent,
  VerifiedDepositEventGroup,
} from './interfaces';
import { RepositoryService } from 'contracts/repository';
import { BlockTag } from '@lido-nestjs/execution';
import { DepositsRegistryStoreService } from './store';
import { DepositsRegistryFetcherService } from './fetcher/fetcher.service';
import { DepositRegistrySanityCheckerService } from './sanity-checker/sanity-checker.service';
import { toHexString } from './crypto';

@Injectable()
export class DepositRegistryService {
  constructor(
    @Inject(WINSTON_MODULE_NEST_PROVIDER) private logger: LoggerService,
    private provider: SimpleFallbackJsonRpcBatchProvider,
    private repositoryService: RepositoryService,

    private sanityChecker: DepositRegistrySanityCheckerService,
    private fetcher: DepositsRegistryFetcherService,
    private store: DepositsRegistryStoreService,

    @Inject(DEPOSIT_REGISTRY_FINALIZED_TAG) private finalizedTag: string,
  ) {}

  public async handleNewBlock(): Promise<void> {
    await this.updateEventsCache();
  }

  public async initialize() {
    await this.store.initialize();
    const cachedEvents = this.store.getEventsCache();
    await this.sanityChecker.initialize(cachedEvents);

    await this.updateEventsCache();
  }

  /**
   * Gets node operators data from cache
   * @returns event group
   */
  public async getCachedEvents(): Promise<VerifiedDepositEventsCache> {
    const { headers, ...rest } = this.store.getEventsCache();
    const deploymentBlock = await this.fetcher.getDeploymentBlockByNetwork();

    return {
      headers: {
        ...headers,
        startBlock: Math.max(headers.startBlock, deploymentBlock),
        endBlock: Math.max(headers.endBlock, deploymentBlock),
      },
      ...rest,
    };
  }

  private updateInFlight?: Promise<void>;

  /**
   * Updates deposit events cache. A guardian cycle that starts after the
   * OneAtTime timeout of the previous one joins the update in flight: two
   * updates must never write the tree and the store at the same time.
   */
  public updateEventsCache(): Promise<void> {
    if (!this.updateInFlight) {
      this.updateInFlight = this.runUpdateEventsCache().finally(() => {
        this.updateInFlight = undefined;
      });
    }
    return this.updateInFlight;
  }

  private async runUpdateEventsCache(): Promise<void> {
    const fetchTimeStart = performance.now();

    const [finalizedBlock, initialCache] = await Promise.all([
      this.provider.getBlock(this.finalizedTag),
      this.getCachedEvents(),
    ]);

    const { number: finalizedBlockNumber, hash: finalizedBlockHash } =
      finalizedBlock;
    const firstNotCachedBlock = initialCache.headers.endBlock + 1;

    const totalEventsCount = initialCache.data.length;
    let newEventsCount = 0;

    // check that the cache is written to a block less than or equal to the current block
    // otherwise we consider that the Ethereum node has started sending incorrect data
    const isCacheValid = this.sanityChecker.verifyCacheBlock(
      initialCache,
      finalizedBlockNumber,
    );

    if (!isCacheValid) return;

    let lastIndexedEvent: VerifiedDepositEvent | undefined = undefined;

    this.logger.log('Load new deposit events from blockchain', {
      lastSavedEventInDB: initialCache.data[initialCache.data.length - 1],
    });

    const depositEventsStep = await this.getDepositEventStep();

    for (
      let block = firstNotCachedBlock;
      block <= finalizedBlockNumber;
      block += depositEventsStep
    ) {
      const chunkStartBlock = block;
      const chunkToBlock = Math.min(
        finalizedBlockNumber,
        block + depositEventsStep - 1,
      );

      this.logger.log('Fetching deposit events', {
        chunkStartBlock,
        chunkToBlock,
        finalizedBlockNumber,
        blockDifference: chunkToBlock - chunkStartBlock,
        percentComplete:
          Math.round(
            ((chunkToBlock / finalizedBlockNumber) * 100 + Number.EPSILON) *
              100,
          ) / 100,
      });

      const chunkEventGroup = await this.fetcher.fetchEventsFallOver(
        chunkStartBlock,
        chunkToBlock,
      );

      const sortedEvents = this.sortEventsByDepositCount(chunkEventGroup);

      this.logger.log('Events from the blockchain have been received', {
        firstEventFromFreshGroup: sortedEvents[0],
        finalizedBlockNumber,
        startBlock: chunkStartBlock,
        endBlock: chunkToBlock,
      });

      try {
        await this.sanityChecker.addEventGroupToIndex(
          chunkStartBlock,
          chunkToBlock,
          sortedEvents,
        );
      } catch (error) {
        // The tree rejected the chunk, so an earlier response was incomplete.
        // Move the cursor back to the last cached event: the next cycle
        // reads the range again.
        try {
          await this.store.rewindHeadersToLastEvent();
        } catch (rewindError) {
          this.logger.error('Deposit cache cursor rewind failed', {
            error: String(rewindError),
          });
        }
        throw error;
      }

      // Even if the cache is not valid we can't help but write it down
      // because the delay in updating the cache will eventually cause
      // the getAllDepositedEvents method to take a very long time to process, as changes
      // will be accumulated and not processed.
      await this.store.insertEventsCacheBatch({
        headers: {
          ...initialCache.headers,
          endBlock: chunkEventGroup.endBlock,
        },
        data: sortedEvents,
      });

      newEventsCount += sortedEvents.length;

      const lastEventFromGroup = sortedEvents[sortedEvents.length - 1];

      if (lastEventFromGroup) lastIndexedEvent = lastEventFromGroup;

      this.logger.log('Historical events are fetched', {
        finalizedBlockNumber,
        startBlock: chunkStartBlock,
        endBlock: chunkToBlock,
      });
    }

    const fetchTimeEnd = performance.now();
    const fetchTime = Math.ceil(fetchTimeEnd - fetchTimeStart) / 1000;

    const isRootValid =
      await this.sanityChecker.verifyUpdatedEvents(finalizedBlockHash);

    // Store the last event from the list of updated events separately
    // Unfortunately, we cannot validate each event individually upon insertion
    // because this would require an archival node
    if (isRootValid && lastIndexedEvent) {
      await this.store.insertLastValidEvent(lastIndexedEvent);
    }

    if (!isRootValid) {
      this.logger.error('Integrity check failed on block', {
        finalizedBlock,
        finalizedBlockHash,
      });

      // Delete invalid cache only after full synchronization due to:
      // - we cannot check root at arbitrary times, only if the backlog is less than 120 blocks
      await this.store.clearFromLastValidEvent();
      // after deleting invalid data
      // it is necessary to restart the process
      // further, at reinitialisation a new
      // deposit tree and the work cycle will be resumed
      process.exit(1);
    }

    this.logger.log('Deposit events cache is updated', {
      newEventsCount,
      totalEventsCount: totalEventsCount + newEventsCount,
      fetchTime,
    });
  }

  /**
   * Returns all deposited events based on cache and fresh data
   */
  public async getAllDepositedEvents(
    blockNumber: number,
    blockHash: string,
  ): Promise<VerifiedDepositedEventGroup> {
    const endBlock = blockNumber;
    const cachedEvents = await this.getCachedEvents();

    const isCacheValid = this.sanityChecker.verifyCacheBlock(
      cachedEvents,
      blockNumber,
    );

    if (!isCacheValid) {
      throw new Error(
        `Deposit events cache is newer than the current block ${blockNumber}`,
      );
    }

    const firstNotCachedBlock = cachedEvents.headers.endBlock + 1;
    const freshEventGroup = await this.fetcher.fetchEventsFallOver(
      firstNotCachedBlock,
      endBlock,
    );
    const freshEvents = freshEventGroup.events;
    const lastEvent = freshEvents[freshEvents.length - 1];
    const lastEventBlockHash = lastEvent?.blockHash;

    const isValid = await this.sanityChecker.verifyFreshEvents(
      blockHash,
      freshEvents,
    );

    if (!isValid) {
      const { lastValidEvent } = cachedEvents;
      this.logger.warn('Integrity check failed on block', {
        currentBlockNumber: blockNumber,
        currentBlockHash: blockHash,
        lastValidBlockNumber: lastValidEvent?.blockNumber,
        lastValidBlockHash: lastValidEvent?.blockHash,
        lastValidEventIndex: lastValidEvent?.index,
        lastValidEventDepositDataRoot: lastValidEvent?.depositDataRoot
          ? toHexString(lastValidEvent?.depositDataRoot)
          : '',
        lastValidEventDepositCount: lastValidEvent?.depositCount,
      });

      throw new Error(`Integrity check failed on block ${blockNumber}`);
    }

    this.logger.debug?.('Fresh deposit events are fetched', {
      events: freshEvents.length,
      startBlock: firstNotCachedBlock,
      endBlock,
      blockHash,
      lastEventBlockHash,
    });

    const mergedEvents = cachedEvents.data.concat(freshEvents);
    const invalidEventsCount =
      this.store.getInvalidEventsCount() +
      freshEvents.filter(({ valid }) => !valid).length;

    return {
      events: mergedEvents,
      invalidEventsCount,
      startBlock: cachedEvents.headers.startBlock,
      endBlock,
    };
  }

  public async getDepositEventStep(): Promise<number> {
    const network = await this.provider.getNetwork();
    const chainId = network.chainId;
    const step = DEPOSIT_EVENTS_STEP[chainId] ?? DEPOSIT_EVENTS_STEP_DEFAULT;
    this.logger.log('Using deposit event step', { step });
    return step;
  }

  // Log sorting errors based on depositCount
  private logSortingErrors(chunkEventGroup: VerifiedDepositEventGroup): void {
    const { events } = chunkEventGroup;
    for (let i = 1; i < events.length; i++) {
      if (events[i - 1].depositCount > events[i].depositCount) {
        this.logger.warn(
          `Incorrect order: element at position ${i - 1} (depositCount: ${
            events[i - 1].depositCount
          }) is greater than element at position ${i} (depositCount: ${
            events[i].depositCount
          })`,
        );
      }
    }
  }

  // Sort events by depositCount from smallest to largest
  private sortEventsByDepositCount(
    chunkEventGroup: VerifiedDepositEventGroup,
  ): VerifiedDepositEvent[] {
    this.logSortingErrors(chunkEventGroup); // Log any pre-existing order errors
    return chunkEventGroup.events.sort(
      (a, b) => a.depositCount - b.depositCount,
    );
  }

  /**
   * Returns a deposit root
   */
  public async getDepositRoot(blockTag?: BlockTag): Promise<string> {
    const contract = await this.repositoryService.getCachedDepositContract();
    const depositRoot = await contract.get_deposit_root({
      blockTag: blockTag as any,
    });

    return depositRoot;
  }
}
