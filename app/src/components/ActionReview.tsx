// Review, confirm, send and done for an NFT collection, a mint or a token burn
// (NOID 1.3). Every figure on the review comes from the phone's own check of
// the server's plan (core/src/native_actions.rs), never from the server.
import { useCallback, useEffect, useRef, useState } from 'react';
import * as Haptics from 'expo-haptics';
import { Text, View } from 'react-native';

import { SendProgress } from '@/components/Progress';
import { Banner, Body, Button, Card, KeyValue, Screen, SuccessMark, Title } from '@/components/ui';
import { formatNoid } from '@/lib/amount';
import type { PublishStatus } from '@/lib/api';
import { knownBlockId } from '@/lib/chain';
import type { NativeAction, NativeActionReview } from '@/lib/core';
import { ActionFeeChanged, actionKey, executeNativeAction } from '@/lib/nativeActions';
import { goHome, go, useArmed, useHardwareBack } from '@/lib/nav';
import { keepPicture, publishQueue } from '@/lib/publishStore';
import { fiat } from '@/lib/safety';
import { RefusedButSpent, repeatReasons, RepeatUnconfirmed, SubmitUnknown, type Repeat, type Stage } from '@/lib/send';
import { RepeatCard } from '@/components/RepeatCard';
import { RefusedOverride } from '@/components/RefusedOverride';
import { FromWallet } from '@/components/WalletBadge';
import { useWallet } from '@/state/wallet';
import { colors, space, type } from '@/theme';

/** One collection's or NFT's details, prepared on the phone (lib/core prepareAssetMedia). */
export interface PublishDraft {
  kind: 'collection' | 'nft';
  metadataHash: string;
  manifestHex: string;
  /** The prepared PNG in the cache, and its hash. */
  pngUri: string | null;
  imageHash: string | null;
}

export interface ActionJob {
  action: NativeAction;
  review: NativeActionReview;
  /** What it is about, for Activity: "Night Garden", "Night Garden #4", "100 NEMO". */
  itemLabel: string;
  /** "Create collection", "Mint NFT", "Burn 100 NEMO". */
  verb: string;
  /** Review rows, from the phone's own review (rebuilt if a re-plan changes it). */
  rows: (r: NativeActionReview) => { label: string; value: string; mono?: boolean }[];
  warning?: string;
  publish?: PublishDraft[];
}

type Step = 'review' | 'sending' | 'done';

export function ActionReview({ job: initial, onBack }: { job: ActionJob; onBack: () => void }) {
  const w = useWallet();
  const [job, setJob] = useState(initial);
  const [step, setStep] = useState<Step>('review');
  const [stage, setStage] = useState<Stage>('preparing');
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  // The same collection, mint or burn this phone already signed and that could
  // still go through (lib/send.ts repeatReasons): doing it again needs a tick.
  const [repeats, setRepeats] = useState<Repeat[]>(() =>
    w.meta ? repeatReasons(w.meta.address, null, w.pending, w.utxos, undefined, w.status?.height, actionKey(job.action)) : [],
  );
  const [checkedRepeat, setCheckedRepeat] = useState(false);
  const [doneTxid, setDoneTxid] = useState<string | null>(null);
  const [unknownTxid, setUnknownTxid] = useState<string | null>(null);
  const [published, setPublished] = useState<PublishStatus | null>(null);
  /** pending: some details still to hand over; all: every one handed over; lost: any refused or missing. */
  const [handover, setHandover] = useState<'pending' | 'all' | 'lost'>('pending');
  const sendingRef = useRef(false);
  const armed = useArmed(step === 'review' ? job.review : null);
  const r = job.review;
  const currency = w.settings.currency ?? 'none';
  const withFiat = (micro: number) => {
    const f = fiat(micro, w.price, currency);
    return `${formatNoid(micro)} NOID${f ? ` (${f})` : ''}`;
  };

  useHardwareBack(
    useCallback(() => {
      if (step === 'sending') return true;
      if (step === 'done') {
        goHome();
        return true;
      }
      onBack();
      return true;
    }, [step, onBack]),
  );

  // After sending: follow the publishing of the name and picture.
  const txid = doneTxid ?? unknownTxid;
  useEffect(() => {
    if (step !== 'done' || !txid || !job.publish?.length || !w.status?.features?.publish) return;
    let live = true;
    const poll = async () => {
      try {
        await publishQueue.flush(w.api);
        const mine = publishQueue.entries().filter((e) => e.txid === txid);
        if (live) {
          setHandover(
            mine.some((e) => e.lost) ? 'lost' : mine.length > 0 && mine.every((e) => e.handedOver) ? 'all' : 'pending',
          );
        }
        const s = await w.api.publishStatus(txid);
        if (live) setPublished(s);
      } catch {
        // Not handed over yet, or offline: the queue retries.
      }
    };
    void poll();
    const t = setInterval(() => void poll(), 20_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [step, txid, job.publish, w.api, w.status?.features?.publish]);

  if (!w.meta) return null;
  const meta = w.meta;

  async function confirmAndSend() {
    if (!armed || sendingRef.current) return;
    sendingRef.current = true;
    const ok = await w.confirmUser(job.verb);
    if (!ok) {
      sendingRef.current = false;
      return;
    }
    setStep('sending');
    setError(null);
    try {
      const secretHex = await w.readSecret();
      const { pending } = await executeNativeAction({
        api: w.api,
        secretHex,
        keyIndex: meta.keyIndex,
        address: meta.address,
        pending: w.pending,
        record: w.recordPending,
        discard: w.discardPending,
        action: job.action,
        reviewed: job.review,
        itemLabel: job.itemLabel,
        acknowledgedRepeat: checkedRepeat,
        knownBlockId,
        onStage: (s) => setStage(s),
        onSent: (built) => {
          if (!job.publish?.length) return;
          try {
            publishQueue.add(
              job.publish.map((d) => ({
                txid: built.txid,
                intentHex: built.intentHex,
                kind: d.kind,
                metadataHash: d.metadataHash,
                manifestHex: d.manifestHex,
                png: d.pngUri && d.imageHash ? keepPicture(d.pngUri, d.imageHash) : null,
              })),
            );
          } catch {
            // Storage failed: the transaction still goes; only the details may stay unpublished.
          }
          void publishQueue.flush(w.api).catch(() => {});
        },
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setDoneTxid(pending.txid);
      setStep('done');
      void w.refresh();
    } catch (e) {
      if (e instanceof SubmitUnknown) {
        setUnknownTxid(e.txid);
        setStep('done');
        return;
      }
      if (e instanceof ActionFeeChanged) {
        const feeChanged = e.review.noidDebit !== job.review.noidDebit;
        setJob({ ...job, review: e.review });
        setRefused(false);
        setError(
          feeChanged
            ? `The fees are now ${formatNoid(e.review.noidDebit)} NOID in all. Review and confirm again.`
            : 'The network moved on while sending, so the collection ID or NFT number changed. Review and confirm again.',
        );
      } else {
        setRefused(e instanceof RefusedButSpent && e.missing);
        // Something changed since the review opened: show the reminder and ask again.
        if (e instanceof RepeatUnconfirmed) {
          setRepeats(e.reasons);
          setCheckedRepeat(false);
        }
        setError((e as Error).message);
      }
      setStep('review');
    } finally {
      sendingRef.current = false;
    }
  }

  if (step === 'sending') {
    return (
      <Screen>
        <SendProgress stage={stage} title={job.verb} signing="Signing your transaction" />
      </Screen>
    );
  }

  if (step === 'done') {
    const publishLine = !job.publish?.length
      ? null
      : !w.status?.features?.publish
        ? 'Your wallet server can’t publish names and pictures yet, so others will see only the ID for now.'
        : handover === 'lost'
          ? 'The name and picture could not all be handed over, so some may not show for others. The collection or NFT itself is fine and shows its ID.'
          : handover === 'pending'
          ? 'Handing the name and picture to your wallet server. Keep NOID open until this message changes (it can take a minute or two).'
          : !published || published.state === 'waiting'
            ? 'Handed over. The name and picture are published for everyone once the transaction has a few confirmations, even if you close NOID.'
            : published.state === 'done' && published.items.some((i) => i.state === 'published') && published.items.every((i) => i.state !== 'failed')
            ? 'Name and picture published.'
            : published.state === 'publishing'
              ? 'Publishing the name and picture…'
              : 'The name and picture could not be published. The collection or NFT itself is fine and shows its ID.';
    return (
      <Screen
        footer={
          <>
            <Button title="Back to wallet" onPress={goHome} />
            {txid ? <Button title="View transaction" kind="tertiary" onPress={() => go({ pathname: '/tx/[txid]', params: { txid } })} /> : null}
          </>
        }
      >
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', gap: space.lg }}>
          <SuccessMark tone={unknownTxid ? 'warn' : undefined} />
          <Title style={{ textAlign: 'center' }}>{unknownTxid ? 'Still checking with the network' : 'Sent'}</Title>
          <Body muted style={{ textAlign: 'center' }}>
            {unknownTxid
              ? 'Your transaction was saved before it was sent. The wallet keeps checking and re-sends this same one if needed, so it can never go twice. Don’t do it again.'
              : 'It takes effect with the next block, usually within a minute.'}
          </Body>
          <Card style={{ alignSelf: 'stretch' }}>
            {job.rows(r).slice(0, 3).map((row) => (
              <KeyValue key={row.label} label={row.label} value={row.value} mono={!!row.mono} />
            ))}
            <KeyValue label="Fees" value={`${formatNoid(r.noidDebit)} NOID`} />
          </Card>
          {publishLine ? <Banner tone="neutral">{publishLine}</Banner> : null}
        </View>
      </Screen>
    );
  }

  return (
    <Screen header={{ title: 'Review', back: onBack }} footer={<Button title={job.verb} disabled={!armed || (repeats.length > 0 && !checkedRepeat)} onPress={confirmAndSend} />}>
      <Card>
        {job.rows(r).map((row) => (
          <KeyValue key={row.label} label={row.label} value={row.value} mono={!!row.mono} />
        ))}
      </Card>
      {r.redemption > 0 ? (
        <Card>
          <KeyValue label="NOID you get back" value={withFiat(r.redemption)} />
          <Text style={type.bodySm}>The token’s NOID backing, paid back from its reserve as the tokens are destroyed.</Text>
        </Card>
      ) : null}
      <Card>
        <FromWallet />
        <KeyValue label="NOID wallet fee" value={withFiat(r.walletFee)} />
        <KeyValue label="Network fee" value={withFiat(r.networkFee)} />
        <KeyValue label="Total fees" value={withFiat(r.noidDebit)} />
        <Text style={type.bodySm}>
          Your phone checked this transaction itself before showing it: it does exactly this, everything else stays with you, and these fees are
          all it costs.
        </Text>
      </Card>
      {job.warning ? <Banner tone="warn">{job.warning}</Banner> : null}
      <RepeatCard action reasons={repeats} checked={checkedRepeat} onToggle={() => setCheckedRepeat((v) => !v)} />
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {refused ? (
        <RefusedOverride
          what="transaction"
          onAllowed={() => {
            setRefused(false);
            setError(null);
          }}
        />
      ) : null}
      <View style={{ height: space.sm }} />
      <Text style={[type.bodySm, { color: colors.faint }]}>Blockchain transactions can’t be reversed.</Text>
    </Screen>
  );
}
