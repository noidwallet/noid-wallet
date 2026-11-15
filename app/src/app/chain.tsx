import { useState } from 'react';
import { Text, View } from 'react-native';

import { Banner, Body, Button, Card, KeyValue, Pill, Screen } from '@/components/ui';
import { blockChecked, restartChain, STALE_AFTER_MS, syncChain, useChain } from '@/lib/chain';
import { summarize } from '@/lib/coinProofs';
import { useCoinProofs } from '@/lib/coinProofsStore';
import { ago, useNow } from '@/lib/nav';
import { useWallet } from '@/state/wallet';
import { colors, fonts, space, type } from '@/theme';

export default function Chain() {
  const { api, status, utxos, meta } = useWallet();
  const chain = useChain();
  const proofs = useCoinProofs();
  // Recomputed on every render: a coin counts once its block is checked.
  const now = useNow();
  const coins = proofs.address === meta?.address ? summarize(utxos, proofs.records, blockChecked, now) : null;
  const [busy, setBusy] = useState(false);
  const info = chain.info;
  const behind = info && chain.serverTip !== null ? Math.max(0, chain.serverTip - info.tipHeight) : null;
  const tipAge = info ? now - info.tipTimestamp * 1000 : null;
  const stale = chain.kind === 'ready' && tipAge !== null && tipAge > STALE_AFTER_MS;

  const pill =
    chain.kind === 'problem'
      ? { text: 'Problem', tone: 'danger' as const }
      : chain.kind === 'syncing'
        ? { text: 'Checking…', tone: 'neutral' as const }
        : chain.kind === 'ready'
          ? stale
            ? { text: 'Chain verified, behind', tone: 'warn' as const }
            : { text: 'Chain verified', tone: 'success' as const }
          : { text: 'Off', tone: 'neutral' as const };

  async function again(fresh: boolean) {
    if (!status) return;
    setBusy(true);
    try {
      await (fresh ? restartChain(api, status.height) : syncChain(api, status.height));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen header={{ title: 'Chain check' }}>
      <View style={{ alignItems: 'center', gap: space.sm, paddingVertical: space.md }}>
        <Pill text={pill.text} tone={pill.tone} />
        {info ? (
          <>
            <Text adjustsFontSizeToFit numberOfLines={1} style={type.display}>
              {info.tipHeight.toLocaleString()}
            </Text>
            <Text style={type.bodySm}>newest block that passed the checks on this phone{tipAge !== null ? `, mined ${ago(info.tipTimestamp * 1000, now)}` : ''}</Text>
          </>
        ) : null}
      </View>

      {chain.problem ? <Banner tone="danger">{chain.problem.message}</Banner> : null}
      {stale && !chain.problem ? (
        <Banner tone="warn">
          The last block your phone checked is over 30 minutes old. The server may be behind, or it may be holding back blocks. Pull to refresh on the
          home screen, and check again here.
        </Banner>
      ) : null}
      {chain.kind === 'off' && !chain.problem ? (
        <Banner tone="neutral">
          {status?.features?.headers === false || (status && !status.features?.headers)
            ? 'This wallet server does not serve block headers yet, so the phone cannot check its chain.'
            : 'The check runs after the wallet connects to its server.'}
        </Banner>
      ) : null}

      <Card>
        <KeyValue label="Server reports" value={chain.serverTip !== null ? `block ${chain.serverTip.toLocaleString()}` : '…'} />
        <KeyValue label="Checked on phone" value={info ? `block ${info.tipHeight.toLocaleString()}` : '…'} />
        {info ? (
          <KeyValue
            label="Counted as checked"
            value={info.checkedHeight > info.checkpointHeight ? `up to block ${info.checkedHeight.toLocaleString()}` : 'not yet'}
          />
        ) : null}
        {behind !== null ? <KeyValue label="Behind the server" value={`${behind.toLocaleString()} ${behind === 1 ? 'block' : 'blocks'}`} /> : null}
        <KeyValue label="Built-in checkpoint" value={info ? `block ${info.checkpointHeight.toLocaleString()}` : 'block 274,821'} />
        {info ? <KeyValue label="Blocks checked since" value={(info.tipHeight - info.checkpointHeight).toLocaleString()} /> : null}
        {chain.lastSyncAt ? <KeyValue label="Last check" value={ago(chain.lastSyncAt, now)} mono={false} /> : null}
      </Card>

      <View style={{ gap: space.sm }}>
        <Text style={type.title}>Your coins</Text>
        {proofs.problem ? <Banner tone="danger">{proofs.problem.message}</Banner> : null}
        {!proofs.problem && proofs.stuck && proofs.address === meta?.address ? (
          <Banner tone="warn">Some of your coins could not be proven for a while. Your balance includes coins this phone has not verified.</Banner>
        ) : null}
        {proofs.kind === 'off' || !coins ? (
          <Body>
            {status?.features?.slotProofs
              ? 'Your coins are checked after the next refresh.'
              : 'Not yet: this wallet server can’t prove coins. The Parano1d node gained coin proofs after v2.1.0; they turn on here once the server runs a release with them.'}
          </Body>
        ) : (
          <Card>
            <KeyValue label="Coins proven" value={`${coins.proven} of ${coins.coins}`} />
            {coins.waiting > 0 ? <KeyValue label="Waiting for blocks on top" value={String(coins.waiting)} /> : null}
            {coins.blocks ? (
              <KeyValue
                label="Proven in"
                value={coins.blocks[0] === coins.blocks[1] ? `block ${coins.blocks[0].toLocaleString()}` : `blocks ${coins.blocks[0].toLocaleString()} to ${coins.blocks[1].toLocaleString()}`}
              />
            ) : null}
            {proofs.kind === 'checking' ? <KeyValue label="Status" value="Checking…" mono={false} /> : null}
            {proofs.lastAt ? <KeyValue label="Last proof" value={ago(proofs.lastAt, now)} mono={false} /> : null}
          </Card>
        )}
      </View>

      <Button title={busy || chain.kind === 'syncing' ? 'Checking…' : 'Check again'} kind="secondary" disabled={busy || chain.kind === 'syncing' || !status} onPress={() => void again(false)} />
      {chain.kind === 'problem' ? (
        <>
          <Button title="Start over from the checkpoint" kind="secondary" disabled={busy || !status} onPress={() => void again(true)} />
          <Body>
            Checks the chain again from block 274,821, as a fresh install would. Use this if the problem stays after checking again, for
            example after switching servers. It does not touch your wallet or balance.
          </Body>
        </>
      ) : null}

      <View style={{ gap: space.sm }}>
        <Text style={type.title}>What this checks</Text>
        <Body>
          Your phone verifies the chain of blocks itself, starting from block 274,821, which is built into this version of the app. For every block
          after it, the phone checks the proof of work, the difficulty rule, the timestamps and the link to the previous block, and that the chain
          since the checkpoint carries real mining work overall. The newest blocks can be cheap, so a block only counts as checked once real
          mining work is built on top of it: a wallet server cannot get a block counted without paying for that work.
        </Body>
        <Text style={type.title}>Your coins</Text>
        <Body>
          When your wallet server offers coin proofs, the phone checks each of your coins against the record of all coins (the State) in one of
          the newest blocks it checked itself. A coin counts as proven once that block counts as checked, for up to 30 minutes per proof. If the
          server lists a coin that isn’t there, or changes an amount, the phone warns you, or the coin shows as not proven, and after a few
          tries the phone says so. It can’t tell whether the server listed all of your coins, though: one it leaves out simply doesn’t show.
          Your balance and Send still use the server’s list.
        </Body>
        <Text style={type.title}>What it does not check yet</Text>
        <Body>
          Whether a payment is really inside a block, and your tokens and NFTs: those still come from the server. A block only counts as checked
          once it is at least 8 blocks deep and about four blocks’ worth of real mining work is built on top of it. After a long gap between
          blocks the network mines cheaper blocks for a while, so this can take longer.
        </Body>
        <Text style={{ color: colors.faint, fontFamily: fonts.ui, fontSize: 12 }}>
          Checking one block takes well under a millisecond. The phone keeps the last 2,048 block ids to match recent payments against.
        </Text>
      </View>
    </Screen>
  );
}
