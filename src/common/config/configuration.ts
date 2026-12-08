import { createInterface } from '../di/functions/createInterface';
import { ethers } from 'ethers';

export type NonEmptyArray<T> = [T, ...T[]];

export const Configuration = createInterface<Configuration>('Configuration');

export type PubsubService = 'evm-chain';

export interface Configuration {
  NODE_ENV: string;
  PORT: number;
  LOG_LEVEL: string;
  LOG_FORMAT: string;
  RPC_URL: string;
  RPC_URL_FILE: string;
  // New array-based configuration with backward compatibility
  PROVIDERS_URLS?: NonEmptyArray<string>;
  PROVIDERS_URLS_FILE: string;
  CHAIN_ID: number;
  WALLET_PRIVATE_KEY: string;
  WALLET_PRIVATE_KEY_FILE: string;
  WALLET_PRIVATE_KEY_2: string;
  WALLET_PRIVATE_KEY_2_FILE: string;
  PUBSUB_SERVICE: PubsubService;
  BROKER_TOPIC: string;
  REGISTRY_KEYS_QUERY_BATCH_SIZE: number;
  REGISTRY_KEYS_QUERY_CONCURRENCY: number;
  KEYS_API_PORT: number;
  KEYS_API_HOST: string;
  KEYS_API_HOST_FILE: string;
  KEYS_API_URL: string;
  KEYS_API_URL_FILE: string;
  LOCATOR_DEVNET_ADDRESS: string;
  DELEGATION_CONTRACT_ADDRESS: string;
  DRY_RUN: boolean;
  WALLET_MIN_BALANCE: ethers.BigNumber;
  WALLET_CRITICAL_BALANCE: ethers.BigNumber;
  EVM_CHAIN_DATA_BUS_ADDRESS: string;
  EVM_CHAIN_DATA_BUS_PROVIDER_URL: string;
  EVM_CHAIN_DATA_BUS_PROVIDER_URL_FILE: string;
  // New array-based data bus configuration with backward compatibility
  EVM_CHAIN_DATA_BUS_PROVIDERS_URLS?: NonEmptyArray<string>;
  EVM_CHAIN_DATA_BUS_PROVIDERS_URLS_FILE: string;
  EVM_CHAIN_DATA_BUS_CHAIN_ID: number;
  EVM_CHAIN_DATA_BUS_WALLET_MIN_BALANCE: ethers.BigNumber;
  EVM_CHAIN_DATA_BUS_PRIORITY_FEE_GWEI?: ethers.BigNumber;
}
