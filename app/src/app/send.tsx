import { useCallback, useRef, useState } from 'react';
import { useFocusEffect, useLocalSearchParams } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Pressable, Text, View } from 'react-native';

import { AmountField } from '@/components/AmountField';
import { Icon } from '@/components/Icon';
import { SendProgress } from '@/components/Progress';
import { AssetSheet, type AssetChoice } from '@/components/AssetSheet';
import { NativeSendFlow } from '@/components/NativeSendFlow';
import { AssetSelector, NoidMark, RecentRecipients, recentRecipients } from '@/components/SendPickers';
import {
  Avatar,
  Banner,
  Body,
  Button,
  Card,
  Field,
  IconButton,
  initialsOf,
  KeyValue,
  Screen,
  SuccessMark,
  Title,
  toneFor,
} from '@/components/ui';
import { formatNoid, parseNoid, shortAddress } from '@/lib/amount';
import { LINK_HOSTS } from '@/lib/config';
import { core, type SendPlan } from '@/lib/core';
import { inbox } from '@/lib/inbox';
import { parseLink, type ParsedLink } from '@/lib/links';
import { go, goHandoff, goHome, useArmed, useHardwareBack } from '@/lib/nav';
import { checkAddress, fiat, groupAddress } from '@/lib/safety';
import { contactPick, scanResult } from '@/lib/scan';
import { shownAssets, useAssets } from '@/lib/assets';
import { executeSend, FeeChanged, hasUnresolvedSend, planSend, RefusedButSpent, repeatReasons, RepeatUnconfirmed, SubmitUnknown, type Repeat, type Stage } from '@/lib/send';
import { RepeatCard } from '@/components/RepeatCard';
import { RefusedOverride } from '@/components/RefusedOverride';

import { maxSendable, WALLET_FEE_TEXT, walletFeeLabel } from '@/lib/walletFee';
import { FromWallet } from '@/components/WalletBadge';
import { useWallet } from '@/state/wallet';
import { colors, fonts, radius, space, type } from '@/theme';

type Step = 'form' | 'review' | 'sending' | 'done';

/**
 * One Send screen for NOID, tokens and NFTs. `asset` ("token:<id>" or
 * "nft:<key>") opens it on a token or NFT, as the token and NFT screens do.
 * Switching what to send swaps the form in place and keeps the recipient.
 */
export default function Send() {
  const params = useLocalSearchParams<{ asset?: string }>();
  const [asset, setAsset] = useState<AssetChoice>(typeof params.asset === 'string' && params.asset ? params.asset : 'noid');
  const [carryTo, setCarryTo] = useState('');
  // Filled in from a payment link: the warning follows the address across a switch.
  const [carryFromLink, setCarryFromLink] = useState(false);
  const switchTo = useCallback((choice: AssetChoice, to: string, fromLink = false) => {
    setCarryTo(to);
    setCarryFromLink(fromLink);
    setAsset(choice);
  }, []);
  if (asset === 'noid') return <NoidSend key="noid" initialTo={carryTo} initialFromLink={carryFromLink} onAsset={switchTo} />;
  return (
    <NativeSendFlow key={asset} asset={asset} initialTo={carryTo} fromLink={carryFromLink} onAsset={(c, to) => switchTo(c, to, carryFromLink && to === carryTo)} />
  );
}

function NoidSend({
  initialTo,
  initialFromLink,
  onAsset,
}: {
  initialTo: string;
  initialFromLink: boolean;
  onAsset: (choice: AssetChoice, to: string, fromLink?: boolean) => void;
}) {
  const w = useWallet();
  const shownHoldings = shownAssets(useAssets(), w.meta?.address);
  const sendingRef = useRef(false);
  const reviewingRef = useRef(false);
  const [sheet, setSheet] = useState(false);
  const [to, setTo] = useState(initialTo);
  const [amountText, setAmountText] = useState('');
  // Currency text that can't be turned into an amount (see AmountField).
  const [amountInvalid, setAmountInvalid] = useState(false);
  const [toError, setToError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<SendPlan | null>(null);
  const [step, setStep] = useState<Step>('form');
  const [stage, setStage] = useState<Stage>('preparing');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    txid: string;
    proveMs: number;
  } | null>(null);
  const [unknownTxid, setUnknownTxid] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [checkedLookalike, setCheckedLookalike] = useState(false);
  const [checkedRepeat, setCheckedRepeat] = useState(false);
  // Payments to this address the phone itself sent and that could still be
  // mined (set when the review opens): the server calling them confirmed, or
  // not showing them, proves nothing, so a second one is pointed out first.
  const [repeats, setRepeats] = useState<Repeat[]>([]);
  const [contactName, setContactName] = useState('');
  const [savedContact, setSavedContact] = useState(false);
  const [fromLink, setFromLink] = useState(initialFromLink);
  const [showDetails, setShowDetails] = useState(false);
  // The plan whose review offered the override: a new review (new plan) hides it.
  const [refusedFor, setRefusedFor] = useState<unknown>(null);
  const refusedBlock = refusedFor !== null && refusedFor === plan;

  const fill = useCallback((p: ParsedLink) => {
    if (p.kind === 'gift') {
      // A gift link belongs on the claim screen.
      inbox.set(p);
      goHandoff('/claim');
      return;
    }
    setTo(p.address);
    if (p.amount) setAmountText(p.amount);
    setNote(p.kind === 'pay' ? p.note : '');
    setToError(null);
  }, []);

  // Android back button: from review go back to the form; while sending stay;
  // after sending go home instead of back into a finished send.
  useHardwareBack(
    useCallback(() => {
      if (step === 'sending') return true;
      if (step === 'review') {
        setError(null);
        setStep('form');
        return true;
      }
      if (step === 'done') {
        goHome();
        return true;
      }
      return false;
    }, [step]),
  );

  useFocusEffect(
    useCallback(() => {
      const incoming = inbox.peek();
      if (incoming && incoming.kind !== 'gift') {
        fill(inbox.take()!);
        setFromLink(true);
      }
      const scanned = scanResult.take();
      if (scanned) {
        const p = parseLink(scanned, LINK_HOSTS);
        if (p) fill(p);
        else setToError('That QR code is not a NOID address or payment request.');
      }
      const picked = contactPick.take();
      if (picked) {
        setTo(picked);
        setToError(null);
      }
    }, [fill]),
  );

  // The Send button sits where Continue was. A second tap on Continue (easy
  // while the server answers) must not land on Send and skip the review, so
  // Send only takes taps once the review has been on screen for a moment.
  const armed = useArmed(step === 'review' ? plan : null);

  if (!w.meta) return null;
  const meta = w.meta;
  const amount = parseNoid(amountText);
  const currency = w.settings.currency ?? 'none';
  const lockedSlots = new Set(w.pending.flatMap((p) => p.inputSlots));
  const available = w.utxos.filter((u) => !lockedSlots.has(u.slotIndex)).reduce((s, u) => s + u.value, 0);
  const cleanTo = to.trim().toLowerCase();
  const safety = checkAddress(cleanTo, w.addressBook, w.trusted);
  const contactForTo = safety.kind === 'contact' ? safety.name : null;

  const tooMuch = !!amount && amount > available;
  const online = !!w.settings.apiUrl && !!w.status && !w.error;
  // Just opened (e.g. from a payment link): the first check hasn't answered yet.
  const connecting = !!w.settings.apiUrl && !w.status && !w.error;
  const blocker = !w.settings.apiUrl
    ? 'NOID isn’t connected to a wallet server yet. Add one in Settings to send.'
    : connecting
      ? null
      : !online
        ? 'Can’t reach your wallet server, so sending is paused. Check your connection.'
        : available === 0 && w.utxos.length > 0
          ? 'Your NOID is tied up in a payment that hasn’t confirmed yet. Try again in a minute.'
          : available === 0
            ? 'You have no NOID to send yet. Receive some first.'
            : null;

  // "0.0123 NOID (≈ ₦9)" when a currency is chosen.
  const withFiat = (micro: number) => {
    const f = fiat(micro, w.price, currency);
    return `${formatNoid(micro)} NOID${f ? ` (${f})` : ''}`;
  };

  // Recent people to pay: contacts first, then addresses you paid before.
  const recents = recentRecipients(w.addressBook, w.sentTo);
  // NOID, a token or an NFT: offered when there is something else to send.
  const canSendOthers =
    !!w.status?.features?.nativeSend && ((shownHoldings?.tokens.length ?? 0) > 0 || (shownHoldings?.nfts.length ?? 0) > 0);

  async function review() {
    // Set synchronously: a fast second tap on Continue must not plan twice.
    if (reviewingRef.current) return;
    reviewingRef.current = true;
    setBusy(true);
    setError(null);
    setToError(null);
    try {
      const check = await core.validateAddress(to);
      if (!check.valid || !check.address) {
        setToError(check.error ?? 'That is not a valid NOID address.');
        return;
      }
      if (check.address === meta.address) {
        setToError('This is your own address.');
        return;
      }
      if (!amount) {
        setError('Enter an amount like 1500 or 1.5: a dot for decimals, no commas for thousands.');
        return;
      }
      setCheckedLookalike(false);
      setCheckedRepeat(false);
      setShowDetails(false);
      const { plan, utxos } = await planSend(w.api, meta.address, w.pending, amount);
      setRepeats(repeatReasons(meta.address, check.address, w.pending, utxos, undefined, w.status?.height));
      setTo(check.address);
      setPlan(plan);
      setStep('review');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      reviewingRef.current = false;
      setBusy(false);
    }
  }

  function sendMax() {
    setError(null);
    // Coins worth no more than the network fee they add (100 μNOID each) would
    // only lower the total, so "everything" leaves them out.
    const coins = w.utxos.filter((u) => !lockedSlots.has(u.slotIndex) && u.value > 100);
    if (!w.status || coins.length === 0) {
      if (w.status && w.utxos.some((u) => !lockedSlots.has(u.slotIndex))) setError('Your balance is smaller than the fees.');
      return;
    }
    if (coins.length > 504) {
      setError('Your balance is in more than 504 pieces. Combine them first (Settings), then send everything.');
      return;
    }
    // Everything, with nothing left over: the network fee for recipient + wallet
    // fee outputs and the wallet fee itself both come out of the balance.
    const spendable = coins.reduce((s, u) => s + u.value, 0);
    const max = maxSendable(spendable, coins.length, w.status);
    if (max) setAmountText(formatNoid(max).replace(/,/g, ''));
    else setError('Your balance is smaller than the fees.');
  }

  async function confirmAndSend() {
    if (!plan || !armed || sendingRef.current) return;
    // Set before the first await: a second tap must not start a second send.
    sendingRef.current = true;
    const ok = await w.confirmUser(`Send ${formatNoid(plan.amount)} NOID`);
    if (!ok) {
      sendingRef.current = false;
      return;
    }
    setStep('sending');
    setError(null);
    try {
      const secretHex = await w.readSecret();
      const { built, pending } = await executeSend({
        api: w.api,
        secretHex,
        keyIndex: meta.keyIndex,
        address: meta.address,
        pending: w.pending,
        record: w.recordPending,
        discard: w.discardPending,
        to,
        amount: plan.amount,
        reviewedFee: plan.fee,
        acknowledgedRepeat: checkedRepeat,
        onStage: (s) => setStage(s),
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setResult({ txid: pending.txid, proveMs: built.proveMs });
      setStep('done');
      void w.refresh();
    } catch (e) {
      if (e instanceof SubmitUnknown) {
        setUnknownTxid(e.txid);
        setStep('done');
        return;
      }
      if (e instanceof FeeChanged && 'selectedSlots' in e.newPlan) {
        setRefusedFor(null);
        setPlan(e.newPlan);
        setError(`The network fee is now ${formatNoid(e.newPlan.fee)} NOID. Review and confirm again.`);
      } else {
        // Only when the refused coins vanished: otherwise the payment can be fixed by waiting.
        // (Never for the address the refused payment paid: that could pay twice.)
        setRefusedFor(e instanceof RefusedButSpent && e.missing && !e.sameRecipient ? plan : null);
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

  if (step === 'sending' && plan) {
    return (
      <Screen>
        <SendProgress stage={stage} title={`Sending ${formatNoid(plan.amount)} NOID`} />
      </Screen>
    );
  }

  const recipientName = contactForTo ?? null;
  const recipientRow = (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
      <Avatar
        initials={recipientName ? initialsOf(recipientName) : undefined}
        icon={recipientName ? undefined : 'send'}
        tone={recipientName ? toneFor(recipientName) : 'neutral'}
      />
      <View style={{ flex: 1 }}>
        <Text style={type.title}>{recipientName ?? 'NOID address'}</Text>
        <Text selectable style={[type.monoSm, { lineHeight: 20 }]}>
          {groupAddress(to)}
        </Text>
      </View>
    </View>
  );

  if (step === 'done' && unknownTxid && plan) {
    return (
      <Screen
        footer={
          <>
            <Button title="Back to wallet" onPress={goHome} />
            <Button
              title="View transaction"
              kind="tertiary"
              onPress={() => go({ pathname: '/tx/[txid]', params: { txid: unknownTxid } })}
            />
          </>
        }
      >
        <View
          style={{
            flex: 1,
            justifyContent: 'center',
            alignItems: 'center',
            gap: space.lg,
          }}
        >
          <SuccessMark tone="warn" />
          <Title style={{ textAlign: 'center' }}>Still checking with the network</Title>
          <Body muted style={{ textAlign: 'center' }}>
            Your payment was saved before it was sent. The wallet keeps checking and re-sends this same payment if needed, so it can never
            be paid twice. Don’t send it again; it shows in Activity until it confirms.
          </Body>
          <Card style={{ alignSelf: 'stretch' }}>
            <KeyValue label="Amount" value={`${formatNoid(plan.amount)} NOID`} />
            <KeyValue label="To" value={recipientName ?? shortAddress(to)} mono={!recipientName} />
          </Card>
        </View>
      </Screen>
    );
  }

  if (step === 'done' && result && plan) {
    return (
      <Screen
        footer={
          <>
            <Button title="Done" onPress={goHome} />
            <Button
              title="View transaction"
              kind="tertiary"
              onPress={() => go({ pathname: '/tx/[txid]', params: { txid: result.txid } })}
            />
          </>
        }
      >
        <View
          style={{
            flex: 1,
            justifyContent: 'center',
            alignItems: 'center',
            gap: space.lg,
          }}
        >
          <SuccessMark />
          <Title style={{ textAlign: 'center' }}>{formatNoid(plan.amount)} NOID sent</Title>
          <Body muted style={{ textAlign: 'center' }}>
            It confirms with the next block, usually within a minute.
          </Body>
          <Card style={{ alignSelf: 'stretch' }}>
            {recipientRow}
            {plan.walletFee > 0 ? <KeyValue label="NOID wallet fee" value={`${formatNoid(plan.walletFee)} NOID`} /> : null}
            <KeyValue label="Network fee" value={`${formatNoid(plan.fee)} NOID`} />
          </Card>
          {!contactForTo && !savedContact && safety.kind !== 'lookalike' ? (
            <View style={{ alignSelf: 'stretch' }}>
              <Field
                label="Save as contact"
                value={contactName}
                onChangeText={setContactName}
                maxLength={40}
                placeholder="Name"
                autoCapitalize="words"
                right={
                  <Button
                    title="Save"
                    kind="tertiary"
                    disabled={!contactName.trim()}
                    onPress={() => {
                      w.saveContact(contactName.trim(), to);
                      setSavedContact(true);
                    }}
                  />
                }
              />
            </View>
          ) : null}
          {savedContact ? <Banner tone="success">Saved {contactName.trim()} to your contacts.</Banner> : null}
        </View>
      </Screen>
    );
  }

  if (step === 'review' && plan) {
    const value = fiat(plan.amount, w.price, currency);
    return (
      <Screen
        header={{
          title: 'Review',
          back: () => {
            setError(null);
            setStep('form');
          },
        }}
        footer={
          <Button
            title={`Send ${formatNoid(plan.amount)} NOID`}
            icon="send"
            disabled={!armed || (safety.kind === 'lookalike' && !checkedLookalike) || (repeats.length > 0 && !checkedRepeat)}
            onPress={confirmAndSend}
          />
        }
      >
        <View
          style={{
            alignItems: 'center',
            gap: space.xs,
            paddingVertical: space.md,
          }}
        >
          <Text style={type.caption}>You send</Text>
          <Text adjustsFontSizeToFit numberOfLines={1} maxFontSizeMultiplier={1.3} style={type.display}>{formatNoid(plan.amount)}</Text>
          <Text style={{ color: colors.accent, fontFamily: fonts.monoBold }}>NOID</Text>
          {value ? <Text style={type.bodySm}>{value}</Text> : null}
        </View>
        <Card>
          <Text style={type.caption}>To</Text>
          {recipientRow}
          {note ? <Text style={type.bodySm}>For: {note}</Text> : null}
        </Card>
        {safety.kind === 'lookalike' ? (
          <Card
            style={{
              borderColor: colors.danger,
              backgroundColor: colors.dangerTint,
            }}
          >
            <View
              style={{
                flexDirection: 'row',
                gap: space.sm,
                alignItems: 'center',
              }}
            >
              <Icon name="warning" size={20} color={colors.danger} />
              <Text style={[type.title, { color: colors.danger }]}>Possible look-alike address</Text>
            </View>
            <Text style={[type.bodySm, { color: colors.text }]}>
              This address starts and ends like {safety.name ? `your contact ${safety.name}` : 'an address you paid before'}, but the middle
              is different. Scammers create addresses like this so a quick glance looks right.
            </Text>
            <Text style={type.monoSm}>Known: {groupAddress(safety.similarTo)}</Text>
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: checkedLookalike }}
              onPress={() => setCheckedLookalike((v) => !v)}
              style={{
                flexDirection: 'row',
                gap: space.sm,
                alignItems: 'center',
                paddingVertical: 4,
              }}
              hitSlop={8}
            >
              <View
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  borderWidth: 2,
                  borderColor: colors.danger,
                  backgroundColor: checkedLookalike ? colors.danger : 'transparent',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {checkedLookalike ? <Icon name="check" size={16} color={colors.bg} /> : null}
              </View>
              <Text style={[type.body, { flex: 1 }]}>I checked every character with the person I am paying</Text>
            </Pressable>
          </Card>
        ) : safety.kind === 'new' ? (
          <Banner tone="warn">First time paying this address. Confirm it with the person you are paying.</Banner>
        ) : safety.kind === 'contact' && !w.trusted.includes(to) ? (
          // A saved name is not proof: this phone has never paid this address.
          <Banner tone="warn">
            First time paying {safety.name}’s saved address. Check it is still the right one with the person you are paying.
          </Banner>
        ) : null}
        <RepeatCard reasons={repeats} checked={checkedRepeat} onToggle={() => setCheckedRepeat((v) => !v)} />
        <Card>
          <FromWallet />
          {plan.walletFee > 0 ? <KeyValue label={walletFeeLabel(plan.amount, plan.walletFee)} value={withFiat(plan.walletFee)} /> : null}
          <KeyValue label="Network fee" value={withFiat(plan.fee)} />
          <KeyValue label="Total" value={withFiat(plan.totalSpend)} />
          {showDetails ? (
            <>
              {plan.feeBreakdown.stateGrowth > 0 ? (
                <KeyValue label="Part of the fee for network storage" value={`${formatNoid(plan.feeBreakdown.stateGrowth)} NOID`} />
              ) : null}
              {plan.change > 0 ? <KeyValue label="Change back to you" value={`${formatNoid(plan.change)} NOID`} /> : null}
              <KeyValue label="Balance pieces used" value={String(plan.inputCount)} />
              {plan.walletFee > 0 ? <Text style={type.bodySm}>The NOID wallet fee is {WALLET_FEE_TEXT}. It travels as its own output, which adds a little to the network fee. The network fee goes to the network.</Text> : null}
            </>
          ) : (
            <Pressable accessibilityRole="button" onPress={() => setShowDetails(true)} hitSlop={12}>
              <Text style={{ color: colors.accent, fontFamily: fonts.uiSemi }}>Show details</Text>
            </Pressable>
          )}
        </Card>
        {plan.fee > Math.max(50_000, plan.amount / 100) ? (
          <Banner tone="warn">
            This fee is unusually high ({formatNoid(plan.fee)} NOID). If the network is not busy, check your wallet server in Settings
            before you send.
          </Banner>
        ) : null}
        {available > 0 && plan.totalSpend >= available / 2 ? (
          <Banner tone="warn" icon="warning">
            This sends {Math.min(100, Math.round((plan.totalSpend / available) * 100))}% of your balance. Check the NOID amount above, not
            only its value in your currency.
          </Banner>
        ) : null}
        <Banner tone="danger">Payments can’t be reversed. Check the address and amount.</Banner>
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {refusedBlock ? (
          <RefusedOverride
            what="payment"
            onAllowed={() => {
              setRefusedFor(null);
              setError(null);
            }}
          />
        ) : null}
      </Screen>
    );
  }

  if (hasUnresolvedSend(w.pending)) {
    return (
      <Screen header={{ title: 'Send' }}>
        <Banner tone="warn" icon="clock">
          Your last payment is still being checked with the network. Wait until it shows as sent in Activity, then try again.
        </Banner>
      </Screen>
    );
  }

  return (
    <Screen
      header={{ title: 'Send' }}
      footer={
        <Button title="Continue" busy={busy} disabled={!to || !amountText || amountInvalid || tooMuch || !!blocker || connecting} onPress={review} />
      }
    >
      {canSendOthers ? (
        <AssetSelector
          leading={<NoidMark />}
          title="NOID"
          subtitle={`You have ${formatNoid(available)} NOID available`}
          onPress={() => setSheet(true)}
        />
      ) : null}
      <AssetSheet visible={sheet} current="noid" onPick={(c) => c !== 'noid' && onAsset(c, to, fromLink)} onClose={() => setSheet(false)} />
      {blocker ? <Banner tone="warn">{blocker}</Banner> : null}
      {connecting ? <Banner tone="neutral">Connecting to the network…</Banner> : null}
      {fromLink ? <Banner tone="warn">Filled in from a link someone sent you. Check the address and amount before you send.</Banner> : null}
      <Field
        label="To"
        mono
        value={to}
        onChangeText={(t) => {
          setTo(t);
          setToError(null);
        }}
        placeholder="o1… address"
        error={toError}
        hint={contactForTo ? `✓ ${contactForTo}` : null}
        right={
          <>
            <IconButton
              icon="paste"
              label="Paste address"
              size={40}
              onPress={async () => {
                const t = (await Clipboard.getStringAsync()).trim();
                if (!t) {
                  setToError('Nothing to paste. Copy a NOID address first.');
                  return;
                }
                const p = parseLink(t, LINK_HOSTS);
                if (p) fill(p);
                else setToError('The copied text is not a NOID address.');
              }}
            />
            <IconButton icon="scan" label="Scan QR code" size={40} onPress={() => go('/scan')} />
            <IconButton
              icon="contacts"
              label="Choose contact"
              size={40}
              onPress={() => go({ pathname: '/contacts', params: { pick: '1' } })}
            />
          </>
        }
      />
      {!to ? (
        <RecentRecipients
          recents={recents}
          onPick={(a) => {
            setTo(a);
            setToError(null);
          }}
        />
      ) : null}
      {note ? <Banner tone="neutral">Payment request: {note}</Banner> : null}
      <AmountField
        label="Amount"
        noidText={amountText}
        onChangeNoid={(t) => {
          setAmountText(t);
          setError(null);
        }}
        onInvalidChange={setAmountInvalid}
        price={w.price}
        currency={currency}
        error={tooMuch ? `More than you have (${formatNoid(available)} NOID available).` : null}
        hint={`${amount && fiat(amount, w.price, currency) ? `${fiat(amount, w.price, currency)} · ` : ''}Available: ${formatNoid(available)} NOID`}
        extraRight={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send everything"
            hitSlop={8}
            onPress={sendMax}
            disabled={!w.status || w.utxos.length === 0}
            style={{
              backgroundColor: colors.accentTint,
              borderRadius: radius.pill,
              paddingHorizontal: space.md,
              paddingVertical: 6,
              marginRight: space.sm,
            }}
          >
            <Text style={{ color: colors.accent, fontFamily: fonts.uiBold }}>Max</Text>
          </Pressable>
        }
      />
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </Screen>
  );
}
