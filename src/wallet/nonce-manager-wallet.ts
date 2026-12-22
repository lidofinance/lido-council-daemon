import { providers, utils, Wallet } from 'ethers';
import { sleep } from 'utils';

/**
 * How long the outcome of a broadcast is awaited and then trusted. A node can
 * miss a fresh transaction in its `pending` nonce, so it is asked only later.
 */
const BROADCAST_SETTLE_MS = 5_000;
/** Older nonces are mined long ago and are forgotten. */
const REMEMBERED_NONCES = 100;

interface Send {
  startedAt: number;
  isSent: Promise<boolean>;
  /** The sender chose the nonce itself and may choose it again. */
  isExplicit: boolean;
}

/**
 * A wallet for senders that share one chain: their transactions never take a
 * nonce from each other.
 *
 * The nonce comes from the caller or, by default, from the node, as in a plain
 * wallet. It moves up only past the nonces that this wallet has in flight. One
 * exception: a transaction with an explicit nonce still replaces an earlier one
 * with an explicit nonce, as the Data Bus does with a stuck message.
 */
export class NonceManagerWallet extends Wallet {
  constructor(
    key: ConstructorParameters<typeof Wallet>[0],
    provider?: providers.Provider,
    private readonly sends = new Map<number, Send>(),
  ) {
    super(key, provider);
  }

  /** The wallets of all providers share one record of nonces. */
  connect(provider: providers.Provider): NonceManagerWallet {
    return new NonceManagerWallet(this, provider, this.sends);
  }

  async sendTransaction(
    transaction: utils.Deferrable<providers.TransactionRequest>,
  ): Promise<providers.TransactionResponse> {
    const isExplicit = transaction.nonce != null;
    const tx = await this.populateTransaction(transaction);
    let nonce = Number(tx.nonce);

    let send: Send | undefined;
    while ((send = this.sends.get(nonce))) {
      if (isExplicit && send.isExplicit) break;
      if (await this.isInFlight(send, nonce)) nonce++;
      // another transaction can take the free nonce during the check
      else if (this.sends.get(nonce) === send) break;
    }

    // no await between the choice of the nonce and its record
    const response = this.signTransaction({ ...tx, nonce }).then((signed) =>
      this.provider.sendTransaction(signed),
    );
    this.sends.set(nonce, {
      startedAt: Date.now(),
      isSent: response.then(
        () => true,
        () => false,
      ),
      isExplicit,
    });
    this.sends.delete(nonce - REMEMBERED_NONCES);

    return response;
  }

  private async isInFlight(
    { startedAt, isSent }: Send,
    nonce: number,
  ): Promise<boolean> {
    const settleTime = startedAt + BROADCAST_SETTLE_MS - Date.now();
    if (settleTime > 0) {
      const outcome = await Promise.race([isSent, sleep(settleTime)]);
      if (typeof outcome === 'boolean') return outcome;
    }
    return (await this.getTransactionCount('pending')) > nonce;
  }
}
