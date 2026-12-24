import { useEffect, useState } from 'react';
import { useLocalSearchParams } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Text, View } from 'react-native';

import { makeFiatOf, makeNameOf, TX_LABEL, when } from '@/components/TxRow';
import { Avatar, Banner, Card, IconButton, KeyValue, Pill, Screen, Skeleton, toast } from '@/components/ui';
import { formatNoid } from '@/lib/amount';
import type { TxStatus } from '@/lib/api';
import { blockChecked, useChain } from '@/lib/chain';
import { actionLabel, sentLabel } from '@/lib/sentItems';
import { itemLookup, useAssets } from '@/lib/assets';
import { isArrival, receivedLabel } from '@/lib/receivedItems';
import { useCopied } from '@/lib/clip';
import { groupAddress } from '@/lib/safety';
import { useWallet } from '@/state/wallet';
import { colors, fonts, space, type } from '@/theme';

async function copy(text: string, what: string) {
  await Clipboard.setStringAsync(text);
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  toast(`${what} copied`);
}

export default function TxDetail() {
  const { txid } = useLocalSearchParams<{ txid: string }>();
  const { api, history, pending, addressBook, price, settings } = useWallet();
  const copied = useCopied();
  const [status, setStatus] = useState<TxStatus | null>(null);
  const [lookupDone, setLookupDone] = useState(false);
  const item = history.find((h) => h.txid === txid);
  const pend = pending.find((p) => p.txid === txid);
  const nameOf = makeNameOf(addressBook);
  const fiatOf = makeFiatOf(price, settings.currency);

  useEffect(() => {
    if (!txid) return;
    api
      .tx(txid)
      .then(setStatus, () => {})
      .finally(() => setLookupDone(true));
  }, [api, txid]);

  const confirmed = status?.status === 'confirmed' || (!!item && !pend);
  const pill = confirmed
    ? { text: 'Confirmed', tone: 'success' as const }
    : pend || status?.status === 'pending'
      ? { text: 'Pending', tone: 'warn' as const }
      : { text: 'Checking…', tone: 'neutral' as const };

  // A token or NFT that arrived: no NOID moved; say what came instead of an amount.
  const arrival = !!item && isArrival(item);
  const lookup = itemLookup(useAssets());
  const outgoing = item ? item.direction === 'sent' || item.direction === 'self' || item.direction === 'contract' : pend?.kind !== 'claim';
  // Same total as the activity row: what left the wallet, fee included.
  const base = arrival ? null : item ? (item.direction === 'self' ? 0 : item.amount) : pend ? (pend.kind === 'consolidate' ? 0 : pend.amount) : null;
  const feePart = item ? (item.direction === 'sent' || item.direction === 'self' ? item.fee : 0) : pend && pend.kind !== 'claim' ? pend.fee : 0;
  const walletPart = item ? (item.direction === 'sent' ? (item.walletFee ?? 0) : 0) : pend && pend.kind !== 'claim' ? (pend.walletFee ?? 0) : 0;
  const amount = base === null ? null : base + feePart + walletPart;
  const fiatValue = amount !== null ? fiatOf(amount) : null;
  const sentThing = item?.direction === 'contract' ? sentLabel(item.txid) : null;
  const label = arrival && item ? receivedLabel(item, lookup, { hidden: !!settings.hideBalance }) : sentThing ? sentThing : item ? TX_LABEL[item.direction] : pend
      ? pend.kind === 'claim'
        ? 'Gift claim'
        : pend.kind === 'gift'
          ? 'Gift card'
          : (pend.kind === 'collection' || pend.kind === 'mint' || pend.kind === 'burn') && pend.item
            ? pend.confirmedAt
              ? actionLabel(pend.kind, pend.item)
              : `${pend.kind === 'collection' ? 'Creating collection' : pend.kind === 'mint' ? 'Minting' : 'Burning'} ${pend.item}`
          : pend.kind === 'token' || pend.kind === 'nft'
            ? pend.confirmedAt
              ? `${pend.kind === 'nft' ? 'NFT' : 'Token'} sent`
              : `Sending ${pend.kind === 'nft' ? 'NFT' : 'token'}`
            : pend.kind === 'consolidate'
            ? pend.confirmedAt
              ? 'Combined pieces'
              : 'Combining pieces'
            : pend.confirmedAt
              ? 'Sent'
              : 'Sending'
      : 'Transaction';
  const chain = useChain();
  // The phone's own chain check: is the block the server named on the chain the phone verified?
  const blockHeight = item?.height ?? (status?.status === 'confirmed' ? status.height : null);
  const blockHash = item?.blockHash ?? (status?.status === 'confirmed' ? status.blockHash : null) ?? null;
  const checked = blockHeight !== null && chain.info ? blockChecked(blockHeight, blockHash) : null;
  const counterparty = item?.counterparty && item.direction !== 'self' ? item.counterparty : pend?.to ?? null;
  const partyLabel = item?.direction === 'received' || arrival || pend?.kind === 'claim' ? 'From' : 'To';

  return (
    <Screen header={{ title: 'Transaction' }}>
      <View style={{ alignItems: 'center', gap: space.sm, paddingVertical: space.md }}>
        <Avatar icon={outgoing ? 'send' : 'receive'} tone={outgoing ? 'neutral' : 'success'} size={56} />
        <Text style={type.title}>{label}</Text>
        {amount !== null ? (
          <Text adjustsFontSizeToFit numberOfLines={1} maxFontSizeMultiplier={1.3} style={[type.display, { color: outgoing ? colors.text : colors.accent }]}>
            {outgoing ? '−' : '+'}
            {formatNoid(amount)}
          </Text>
        ) : !lookupDone ? (
          <Skeleton width={160} height={40} />
        ) : null}
        {amount !== null ? <Text style={{ color: colors.accent, fontFamily: fonts.monoBold }}>NOID</Text> : null}
        {base !== null && base > 0 && feePart > 0 ? (
          <Text style={type.bodySm}>
            {formatNoid(base)} NOID + {formatNoid(feePart)} network fee
            {walletPart > 0 ? ` + ${formatNoid(walletPart)} wallet fee` : ''}
          </Text>
        ) : null}
        {amount !== null && fiatValue ? <Text style={type.bodySm}>{fiatValue} at today’s price</Text> : null}
        <Pill text={pill.text} tone={pill.tone} />
      </View>

      {!item && !pend && lookupDone && status?.status !== 'confirmed' && status?.status !== 'pending' ? (
        <Banner tone="neutral">This transaction isn’t on this wallet’s server yet. It may still be on its way.</Banner>
      ) : null}

      {counterparty ? (
        <Card>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Text style={type.caption}>{partyLabel}</Text>
            <IconButton
              icon={copied.isCopied('address') ? 'check' : 'copy'}
              label={copied.isCopied('address') ? 'Address copied' : 'Copy address'}
              size={36}
              onPress={() => {
                copied.mark('address');
                void copy(counterparty, 'Address');
              }}
            />
          </View>
          <Text style={type.title}>{nameOf(counterparty)}</Text>
          <Text selectable style={[type.monoSm, { lineHeight: 20 }]}>
            {groupAddress(counterparty)}
          </Text>
        </Card>
      ) : null}

      {item || pend?.fee || status?.status === 'confirmed' ? (
      <Card>
        {item ? <KeyValue label="Date" value={when(item.time)} mono={false} /> : null}
        {(item?.fee || pend?.fee) ? <KeyValue label="Network fee" value={`${formatNoid(item?.fee || pend?.fee || 0)} NOID`} /> : null}
        {walletPart > 0 ? <KeyValue label="NOID wallet fee" value={`${formatNoid(walletPart)} NOID`} /> : null}
        {item ? <KeyValue label="Block" value={item.height.toLocaleString()} /> : null}
        {status?.status === 'confirmed' ? <KeyValue label="Confirmations" value={String(status.confirmations)} /> : null}
        {checked !== null ? (
          <KeyValue label="Block id" value={checked ? 'Matches the chain your phone checked' : 'Not on the chain your phone checked'} mono={false} />
        ) : null}
      </Card>
      ) : null}
      {checked === true ? (
        <Text style={[type.bodySm, { fontSize: 13 }]}>
          The block the server named for this payment is on the chain your phone verified. The payment itself is not checked yet; that comes in a
          later update.
        </Text>
      ) : null}
      {checked === false ? (
        <Banner tone="danger">
          The server says this payment is in a block that is not on the chain your phone verified. Do not rely on this payment until that is resolved.
        </Banner>
      ) : null}

      {arrival && item?.itemId ? (
        <Card>
          <Text style={type.caption}>{item.direction === 'nft_in' ? 'Collection ID' : 'Token ID'}</Text>
          <Text selectable style={[type.monoSm, { lineHeight: 20 }]}>
            {item.itemId}
          </Text>
          {item.direction === 'nft_in' && item.itemUnits && (item.itemCount ?? 1) === 1 ? (
            <KeyValue label="Number" value={`#${item.itemUnits}`} />
          ) : null}
          <Text style={[type.bodySm, { fontSize: 13 }]}>
            Anyone can create a token or NFT with any name. Only this ID tells them apart.
          </Text>
        </Card>
      ) : null}

      <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={type.caption}>Transaction ID</Text>
          {txid ? <IconButton
              icon={copied.isCopied('txid') ? 'check' : 'copy'}
              label={copied.isCopied('txid') ? 'Transaction ID copied' : 'Copy transaction ID'}
              size={36}
              onPress={() => {
                copied.mark('txid');
                void copy(txid, 'Transaction ID');
              }}
            /> : null}
        </View>
        <Text selectable style={[type.monoSm, { lineHeight: 20 }]}>
          {txid}
        </Text>
      </Card>
    </Screen>
  );
}
