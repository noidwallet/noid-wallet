import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { Text, View } from 'react-native';

import { TokenIcon } from '@/components/AssetRows';
import { Banner, Button, Card, IconButton, KeyValue, Link, Pill, Screen, toast } from '@/components/ui';
import { formatNoid, shortAddress } from '@/lib/amount';
import { posesAsNoid, shownAssets, tokenName, tokenWorth, useAssets } from '@/lib/assets';
import { useCopied } from '@/lib/clip';
import { go } from '@/lib/nav';
import { openProjectWebsite, websiteHost } from '@/lib/openWebsite';
import { fiat } from '@/lib/safety';
import { formatUnits, unitPrice } from '@/lib/tokenMath';
import { useWallet } from '@/state/wallet';
import { colors, fonts, space, type } from '@/theme';

export default function TokenDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { api, settings, meta, status, price: noidPrice } = useWallet();
  const copied = useCopied();
  const shown = shownAssets(useAssets(), meta?.address);
  const token = shown?.tokens.find((t) => t.assetId === id);
  const hidden = !!settings.hideBalance;

  if (!token) {
    return (
      <Screen header={{ title: 'Token' }}>
        <Banner tone="neutral">This token is no longer at your address.</Banner>
      </Screen>
    );
  }

  const m = token.manifest;
  const info = token.info?.known ? token.info : null;
  const worth = tokenWorth(token);
  const worthFiat = worth !== null ? fiat(worth, noidPrice, settings.currency ?? 'none') : null;
  const price = info ? unitPrice(info.priceNumerator, info.priceDenominator) : null;
  const locked = BigInt(token.lockedUnits);
  const reserved = BigInt(token.reservedUnits);
  const symbol = m?.symbol ?? '';

  return (
    <Screen header={{ title: m?.symbol ?? 'Token' }}>
      <View style={{ alignItems: 'center', gap: space.sm, paddingVertical: space.md }}>
        <TokenIcon api={api} token={token} size={64} />
        <Text style={[type.title, { textAlign: 'center' }]}>{tokenName(token)}</Text>
        <Text adjustsFontSizeToFit numberOfLines={1} maxFontSizeMultiplier={1.3} style={type.display}>
          {hidden ? '••••••' : formatUnits(token.units)}
        </Text>
        {symbol ? <Text style={{ color: colors.accent, fontFamily: fonts.monoBold }}>{symbol}</Text> : null}
        {worth !== null && !hidden ? (
          <>
            <Text style={[type.h2, { textAlign: 'center' }]}>
              {worthFiat ? `${worthFiat} · ` : ''}
              {formatNoid(worth, { maxDecimals: 4 })} NOID
            </Text>
            <Text style={[type.bodySm, { textAlign: 'center' }]}>
              About what selling {locked > 0n || reserved > 0n ? 'the units you can sell now' : 'all of it'} on the{' '}
              {info?.phase === 'dex' ? 'DEX would pay now, after its fee and' : 'launchpad would pay now,'} before network fees, by the market
              your wallet server reports. Not a promise: the price moves.
            </Text>
          </>
        ) : null}
        {posesAsNoid(token) ? <Pill text="Not the NOID coin" tone="danger" /> : null}
        {locked > 0n ? <Pill text={hidden ? 'Some locked for now' : `${formatUnits(locked)} locked for now`} tone="warn" /> : null}
        {reserved > 0n ? <Pill text={hidden ? 'Some in a pending transaction' : `${formatUnits(reserved)} in a pending transaction`} tone="warn" /> : null}
      </View>

      {status?.features?.nativeSend ? (
        <Button title={`Send ${symbol && !posesAsNoid(token) ? symbol : 'token'}`} icon="send" onPress={() => go({ pathname: '/send', params: { asset: `token:${token.assetId}` } })} />
      ) : null}
      {status?.features?.nativeActions ? (
        <Button title="Burn for NOID backing" kind="tertiary" onPress={() => go({ pathname: '/token-burn', params: { id: token.assetId } })} />
      ) : null}
      {status?.features?.nativeSend ? null : (
        <Banner tone="neutral">
          Your wallet server can’t prepare token transfers yet. The token is safe at your address, and you can use it in the official Parano1d
          wallet by restoring your NOID secret there.
        </Banner>
      )}

      {m?.description || m?.website ? (
        <Card>
          {m.description ? <Text style={type.body}>{m.description}</Text> : null}
          {m.website && websiteHost(m.website) ? (
            <Link title={`Website: ${websiteHost(m.website)}`} onPress={() => openProjectWebsite(m.website!)} />
          ) : null}
        </Card>
      ) : null}

      <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={type.caption}>Token ID</Text>
          <IconButton
            icon={copied.isCopied('id') ? 'check' : 'copy'}
            label={copied.isCopied('id') ? 'Token ID copied' : 'Copy token ID'}
            size={36}
            onPress={async () => {
              copied.mark('id');
              await Clipboard.setStringAsync(token.assetId);
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              toast('Token ID copied');
            }}
          />
        </View>
        <Text selectable style={[type.monoSm, { lineHeight: 20 }]}>
          {token.assetId}
        </Text>
      </Card>

      {info ? (
        <Card>
          <KeyValue label="Market" value={info.phase === 'dex' ? 'DEX' : 'Launchpad'} mono={false} />
          {price ? <KeyValue label="Price" value={`${price} NOID`} /> : null}
          <KeyValue label="Supply" value={formatUnits(info.outstanding, { maxDecimals: 0 })} />
          <KeyValue label="Created by" value={shortAddress(info.issuer, 8)} />
          {token.issuedHere ? <KeyValue label="Creator" value="You" mono={false} /> : null}
        </Card>
      ) : null}

      <Banner tone="warn">
        Anyone can create a token with any name, ticker or picture. Only the token ID tells two tokens apart.
      </Banner>
    </Screen>
  );
}
