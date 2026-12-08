import { Avatar, ListRow } from '@/components/ui';
import { formatNoid, shortAddress } from '@/lib/amount';
import type { HistoryItem } from '@/lib/api';
import { go } from '@/lib/nav';
import { fiat } from '@/lib/safety';
import type { Currency, PendingTx } from '@/lib/storage';
import { notListed, type SentEntry } from '@/lib/sentJournal';
import { colors } from '@/theme';
import type { IconName } from '@/components/Icon';
import { sentLabel } from '@/lib/sentItems';
import { itemLookup, useAssets } from '@/lib/assets';
import { arrivalKind, isArrival, receivedLabel } from '@/lib/receivedItems';

export const TX_LABEL: Record<HistoryItem['direction'], string> = {
  sent: 'Sent',
  received: 'Received',
  self: 'Combined pieces',
  mined: 'Mined',
  contract: 'Contract',
  token_in: 'Received a token',
  nft_in: 'Received an NFT',
};

const TX_ICON: Record<HistoryItem['direction'], IconName> = {
  sent: 'send',
  received: 'receive',
  self: 'merge',
  mined: 'mined',
  contract: 'shield',
  token_in: 'receive',
  nft_in: 'receive',
};

export function when(unixSeconds: number) {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Contact name for an address, or its short form. */
export type NameOf = (address: string) => string;
/** Value of an amount in the chosen currency ("≈ ₦755"), or null when off. */
export type FiatOf = (micro: number) => string | null;

export function makeFiatOf(price: { usd: number; ngn: number | null } | null, currency: Currency | undefined): FiatOf {
  return (micro) => fiat(micro, price, currency ?? 'none');
}

const HIDDEN = '••••';

interface RowOpts {
  nameOf: NameOf;
  fiatOf?: FiatOf;
  /** Balance hidden: amounts are masked too. */
  hidden?: boolean;
}

export function HistoryRow(props: RowOpts & { item: HistoryItem }) {
  return isArrival(props.item) ? <ArrivalRow {...props} /> : <PaymentRow {...props} />;
}

/** A token or NFT that arrived: no NOID moved, so no amount; the title says what came. */
function ArrivalRow({ item, nameOf, hidden }: RowOpts & { item: HistoryItem }) {
  const label = receivedLabel(item, itemLookup(useAssets()), { hidden });
  const who = item.counterparty ? nameOf(item.counterparty) : null;
  return (
    <ListRow
      leading={<Avatar icon="receive" tone="success" />}
      title={who ? `${label} · ${who}` : label}
      subtitle={`${arrivalKind(item)} · ${when(item.time)}`}
      onPress={() => go({ pathname: '/tx/[txid]', params: { txid: item.txid } })}
      accessibilityLabel={`${label}${who ? `, from ${who}` : ''}, ${when(item.time)}`}
    />
  );
}

function PaymentRow({ item, nameOf, fiatOf, hidden }: RowOpts & { item: HistoryItem }) {
  const outgoing = item.direction === 'sent' || item.direction === 'self' || item.direction === 'contract';
  // What left the wallet: amount, network fee and NOID wallet fee.
  const shown = item.direction === 'self' ? item.fee : item.amount + (item.direction === 'sent' ? item.fee + (item.walletFee ?? 0) : 0);
  const who = item.counterparty && item.direction !== 'self' ? nameOf(item.counterparty) : null;
  // A token or NFT this phone sent: say what went; the NOID shown is what it cost.
  const sentThing = item.direction === 'contract' ? sentLabel(item.txid) : null;
  const sign = sentThing ? '−' : item.direction === 'contract' ? '' : outgoing ? '−' : '+';
  const label = sentThing ?? TX_LABEL[item.direction];
  return (
    <ListRow
      leading={<Avatar icon={sentThing ? 'send' : TX_ICON[item.direction]} tone={outgoing ? 'neutral' : 'success'} />}
      title={who && item.direction !== 'mined' ? `${label} · ${who}` : label}
      subtitle={when(item.time)}
      value={hidden ? HIDDEN : `${sign}${formatNoid(shown)}`}
      valueSub={hidden ? null : fiatOf?.(shown)}
      valueColor={outgoing ? colors.text : colors.accent}
      onPress={() => go({ pathname: '/tx/[txid]', params: { txid: item.txid } })}
      accessibilityLabel={`${label}${hidden ? '' : ` ${formatNoid(shown)} NOID`}${who ? `, ${who}` : ''}, ${when(item.time)}`}
    />
  );
}

const PENDING_LABEL: Record<PendingTx['kind'], string> = {
  send: 'Sending',
  consolidate: 'Combining pieces',
  gift: 'Creating gift card',
  claim: 'Claiming gift',
  token: 'Sending token',
  nft: 'Sending NFT',
  collection: 'Creating collection',
  mint: 'Minting',
  burn: 'Burning',
};

/** Shown for the few seconds between "confirmed" and the history row arriving. */
const CONFIRMED_LABEL: Record<PendingTx['kind'], string> = {
  send: 'Sent',
  consolidate: 'Combined pieces',
  gift: 'Gift card',
  claim: 'Gift claimed',
  token: 'Token sent',
  nft: 'NFT sent',
  collection: 'Collection created',
  mint: 'Minted',
  burn: 'Burned',
};

/** Where a payment this phone signed went, in a few words. */
function whereOf(item: Pick<PendingTx, 'kind' | 'item' | 'to'>, nameOf: NameOf): string {
  return item.kind === 'claim'
    ? 'Into your wallet'
    : item.kind === 'gift'
      ? 'Gift card'
      : (item.kind === 'token' || item.kind === 'nft') && item.item
        ? `${item.item} to ${item.to ? nameOf(item.to) : 'someone'}`
        : (item.kind === 'collection' || item.kind === 'mint' || item.kind === 'burn') && item.item
          ? item.item
          : item.to
            ? nameOf(item.to)
            : 'To yourself';
}

const FAILED_LABEL: Record<PendingTx['kind'], string> = {
  send: 'Payment failed',
  consolidate: 'Combining failed',
  gift: 'Gift card failed',
  claim: 'Claim failed',
  token: 'Token send failed',
  nft: 'NFT send failed',
  collection: 'Collection failed',
  mint: 'Minting failed',
  burn: 'Burn failed',
};

/**
 * A payment from the phone's own journal (lib/sentJournal): one the server's
 * Activity leaves out, one that failed after being shown as sent, or one
 * whose confirmation did not hold.
 */
export function JournalRow({ item, nameOf, fiatOf, hidden }: RowOpts & { item: SentEntry }) {
  const micro = item.kind === 'consolidate' ? item.fee : item.amount + item.fee + (item.walletFee ?? 0);
  const where = whereOf(item, nameOf);
  const failed = item.fate === 'failed';
  // Just further down the server's list than the newest page shows: an ordinary row.
  const plain = !failed && !item.reopened && !notListed(item);
  const title = failed ? FAILED_LABEL[item.kind] : item.reopened ? `Not confirmed · ${where}` : `${CONFIRMED_LABEL[item.kind]} · ${where}`;
  const subtitle = failed
    ? `${where} · Your wallet server reports it was not sent.`
    : item.reopened
      ? 'Reported as confirmed, then its money showed in your balance again.'
      : plain
        ? when(Math.floor(item.createdAt / 1000))
        : 'Sent by this phone. Your wallet server does not list it.';
  return (
    <ListRow
      leading={<Avatar icon={failed ? 'close' : plain ? 'check' : 'warning'} tone={failed ? 'neutral' : plain ? 'success' : 'warn'} />}
      title={title}
      subtitle={subtitle}
      value={hidden ? HIDDEN : failed ? formatNoid(micro) : `−${formatNoid(micro)}`}
      valueSub={hidden ? null : fiatOf?.(micro)}
      valueColor={failed ? colors.muted : colors.text}
      onPress={() => go({ pathname: '/tx/[txid]', params: { txid: item.txid } })}
      accessibilityLabel={`${title}. ${subtitle}`}
    />
  );
}

export function PendingRow({ item, nameOf, fiatOf, hidden }: RowOpts & { item: PendingTx }) {
  const incoming = item.kind === 'claim';
  const micro = incoming ? item.amount : item.kind === 'consolidate' ? item.fee : item.amount + item.fee + (item.walletFee ?? 0);
  const value = `${incoming ? '+' : '−'}${formatNoid(micro)}`;
  const where = whereOf(item, nameOf);
  const state = item.confirmedAt ? 'Confirmed' : item.state === 'submitting' ? 'Checking with the network' : 'Waiting for a block';
  return (
    <ListRow
      leading={<Avatar icon={item.confirmedAt ? 'check' : 'clock'} tone={item.confirmedAt ? 'success' : 'warn'} />}
      title={`${(item.confirmedAt ? CONFIRMED_LABEL : PENDING_LABEL)[item.kind]} · ${where}`}
      subtitle={state}
      value={hidden ? HIDDEN : value}
      valueSub={hidden ? null : fiatOf?.(micro)}
      valueColor={incoming ? colors.accent : colors.text}
      onPress={() => go({ pathname: '/tx/[txid]', params: { txid: item.txid } })}
    />
  );
}

export function makeNameOf(contacts: { name: string; address: string }[]): NameOf {
  const map = new Map(contacts.map((c) => [c.address, c.name]));
  return (address) => map.get(address) ?? shortAddress(address, 4);
}
