export const GUARDIAN_DEPOSIT_RESIGNING_BLOCKS = 10;
export const GUARDIAN_DEPOSIT_JOB_NAME = 'guardian-deposit-job';
export const GUARDIAN_DEPOSIT_JOB_DURATION_MS = 5000;
export const MIN_KAPI_VERSION = '5.0.0';
export const GUARDIAN_PING_BLOCKS_PERIOD = 300;
export const GUARDIAN_HANDLE_KEYS_TIMEOUT_MS = 600_000;

/**
 * Amount of a lido deposit: 32 ETH in gwei, as little-endian hex.
 * DepositEvent carries the amount in this format.
 */
export const LIDO_DEPOSIT_AMOUNT = '0x0040597307000000';
