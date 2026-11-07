// Burn tokens (NOID 1.3): the official redemption destroys the units and pays
// their NOID backing back from the token's reserve.
import { useState } from 'react';
import { useLocalSearchParams } from 'expo-router';
import { Text } from 'react-native';

import { ActionReview, type ActionJob } from '@/components/ActionReview';
import { Banner, Button, Field, Pill, Screen } from '@/components/ui';
import { posesAsNoid, shownAssets, tokenName, useAssets } from '@/lib/assets';
import { knownBlockId } from '@/lib/chain';
import { reviewNativeAction } from '@/lib/nativeActions';
import { hasUnresolvedSend } from '@/lib/send';
import { formatUnits, parseUnits, shortId } from '@/lib/tokenMath';
import { useWallet } from '@/state/wallet';
import { type } from '@/theme';

export default function BurnToken() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const w = useWallet();
  const shown = shownAssets(useAssets(), w.meta?.address);
  const token = shown?.tokens.find((t) => t.assetId === id);
  const [amountText, setAmountText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<ActionJob | null>(null);

  if (!w.meta) return null;
  const meta = w.meta;
  if (job) return <ActionReview job={job} onBack={() => setJob(null)} />;
  if (!token) {
    return (
      <Screen header={{ title: 'Burn tokens' }}>
        <Banner tone="neutral">This token is no longer at your address.</Banner>
      </Screen>
    );
  }

  const fake = posesAsNoid(token);
  const symbol = token.manifest?.symbol && !fake ? token.manifest.symbol : '';
  const spendable = BigInt(token.units) - BigInt(token.lockedUnits) - BigInt(token.reservedUnits);
  const units = parseUnits(amountText);
  const tooMuch = units !== null && BigInt(units) > spendable;
  const online = !!w.settings.apiUrl && !!w.status && !w.error;
  const blocker = !online
    ? 'Can’t reach your wallet server. Check your connection.'
    : !w.status?.features?.nativeActions
      ? 'Your wallet server can’t prepare burns yet.'
      : spendable <= 0n
        ? 'None of this token can be burned right now (locked or in a pending transaction).'
        : hasUnresolvedSend(w.pending)
          ? 'Your last transaction is still being checked with the network. Wait until it shows in Activity.'
          : null;
  const label = (u: string) => (symbol ? `${formatUnits(u)} ${symbol}` : `${formatUnits(u)} of token ${shortId(token.assetId)}`);

  async function toReview() {
    if (!units || !token) return;
    setBusy(true);
    setError(null);
    try {
      const action = { kind: 'burnToken' as const, assetId: token.assetId, units };
      const { review } = await reviewNativeAction(w.api, meta.address, w.pending, action, undefined, knownBlockId);
      setJob({
        action,
        review,
        itemLabel: label(units),
        verb: `Burn ${label(units)}`,
        rows: () => [
          { label: 'Burn', value: label(units) },
          { label: 'Token', value: tokenName(token) },
          { label: 'Token ID', value: shortId(token.assetId), mono: true },
        ],
        warning:
          'Burned tokens are destroyed forever. You get back only their NOID backing, shown above, which can be far less than what they sell for on the market.',
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      header={{ title: 'Burn tokens' }}
      footer={<Button title="Continue" busy={busy} disabled={!units || tooMuch || !!blocker} onPress={() => void toReview()} />}
    >
      <Text style={type.title}>{tokenName(token)}</Text>
      {fake ? <Pill text="Not the NOID coin" tone="danger" /> : null}
      {blocker ? <Banner tone="warn">{blocker}</Banner> : null}
      <Field
        label={`Amount to burn${symbol ? ` (${symbol})` : ''}`}
        big
        keyboardType="decimal-pad"
        value={amountText}
        onChangeText={setAmountText}
        placeholder="0"
        error={tooMuch ? 'More than you can burn.' : null}
        hint={spendable > 0n ? `You can burn ${formatUnits(spendable)}` : null}
        right={spendable > 0n ? <Button title="All" kind="tertiary" onPress={() => setAmountText(formatUnits(spendable).replace(/,/g, ''))} /> : null}
      />
      <Banner tone="neutral">
        Burning destroys the tokens and pays their NOID backing back to you. It costs a NOID wallet fee of 0.005 NOID plus the network fee. You’ll
        see what you get back and the exact fees before you confirm.
      </Banner>
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </Screen>
  );
}
