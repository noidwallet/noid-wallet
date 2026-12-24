// Which wallet is this? The wallet's colour and name, shown wherever money
// leaves or arrives once a phone holds more than one wallet, and the list of
// wallets used by the quick switcher on Home and by the Wallets screen.
import { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Icon } from '@/components/Icon';
import { initialsOf, styles } from '@/components/ui';
import { formatNoid, shortAddress } from '@/lib/amount';
import type { WalletEntry } from '@/lib/wallets';
import { useWallet } from '@/state/wallet';
import { colors, fonts, radius, space, type } from '@/theme';

export function WalletDot({ color, size = 10 }: { color: string; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

/** The wallet's initials on its own colour: the same face everywhere the wallet is listed. */
export function WalletAvatar({ name, color, size = 40 }: { name: string; color: string; size?: number }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        // The colour at about 16%: readable initials in the full colour on top.
        backgroundColor: `${color}29`,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
      }}
    >
      <Text style={{ color, fontFamily: fonts.uiBold, fontSize: size / 2.6 }} maxFontSizeMultiplier={1.2}>
        {initialsOf(name)}
      </Text>
    </View>
  );
}

/**
 * A review row naming the wallet that pays (or receives). Nothing with a
 * single wallet: there is no other wallet to confuse it with.
 */
export function FromWallet({ label = 'From' }: { label?: string }) {
  const { meta, wallets } = useWallet();
  if (!meta || wallets.length < 2) return null;
  return (
    <View style={styles.kv} accessible accessibilityLabel={`${label}: ${meta.name}, ${shortAddress(meta.address)}`}>
      <Text style={styles.kvLabel}>{label}</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, flexShrink: 1 }}>
        <WalletDot color={meta.color} />
        <Text style={[styles.kvValue, { fontFamily: fonts.uiSemi }]} numberOfLines={1}>
          {meta.name}
        </Text>
        <Text style={{ color: colors.textSecondary, fontFamily: fonts.mono, fontSize: 13 }}>{shortAddress(meta.address, 4)}</Text>
      </View>
    </View>
  );
}

/**
 * Balances of the wallets that are not on screen, straight from the wallet
 * server, while `on` (a list of wallets is showing). null: could not be loaded.
 */
export function useOtherBalances(on: boolean): Record<string, number | null> {
  const { meta, wallets, api } = useWallet();
  const [balances, setBalances] = useState<Record<string, number | null>>({});
  const others = wallets
    .filter((x) => x.id !== meta?.id)
    .map((x) => `${x.id}:${x.address}`)
    .join(',');
  useEffect(() => {
    if (!on || !others) return;
    let live = true;
    for (const pair of others.split(',')) {
      const [id, address] = pair.split(':') as [string, string];
      void api
        .utxos(address)
        .then((r) => r.balance)
        .catch(() => null)
        .then((b) => {
          if (live) setBalances((prev) => ({ ...prev, [id]: b }));
        });
    }
    return () => {
      live = false;
    };
  }, [api, others, on]);
  return balances;
}

/** One wallet in a list: its face, name, address and balance. The one on screen is marked. */
export function WalletRow({
  wallet,
  active,
  balance,
  onPress,
}: {
  wallet: WalletEntry;
  active: boolean;
  /** Text to show ("1.5 NOID", "•••"), or undefined while loading. */
  balance?: string;
  onPress?: () => void;
}) {
  return (
    <Pressable
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${wallet.name}, ${shortAddress(wallet.address, 6)}${balance ? `, ${balance}` : ''}${active ? ', on screen now' : ', tap to switch'}`}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 64,
        flexDirection: 'row',
        alignItems: 'center',
        gap: space.md,
        paddingVertical: space.sm,
        paddingHorizontal: space.md,
        borderRadius: radius.md,
        backgroundColor: active || (pressed && onPress) ? colors.s2 : 'transparent',
      })}
    >
      <WalletAvatar name={wallet.name} color={wallet.color} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text style={[type.title, { fontSize: 16 }]} numberOfLines={1}>
          {wallet.name}
        </Text>
        <Text style={type.monoSm} numberOfLines={1}>
          {shortAddress(wallet.address, 6)}
        </Text>
      </View>
      {balance ? <Text style={[type.mono, { flexShrink: 0 }]}>{balance}</Text> : null}
      {active ? <Icon name="check" size={20} color={colors.accent} /> : null}
    </Pressable>
  );
}

/** Balance text for a wallet row: this wallet's own balance, or the looked-up one of another. */
export function useBalanceText(on: boolean): (id: string) => string | undefined {
  const w = useWallet();
  const others = useOtherBalances(on);
  return (id: string) => {
    if (w.settings.hideBalance) return '•••';
    const b = id === w.meta?.id ? w.balance : others[id];
    return typeof b === 'number' ? `${formatNoid(b)} NOID` : undefined;
  };
}

/** The quick switcher: slides up from Home, one tap to change wallet. */
export function WalletSheet({
  visible,
  onClose,
  onPick,
  onManage,
}: {
  visible: boolean;
  onClose: () => void;
  onPick: (id: string) => void;
  onManage: () => void;
}) {
  const { meta, wallets } = useWallet();
  const insets = useSafeAreaInsets();
  const balanceText = useBalanceText(visible);
  if (!meta) return null;
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <Pressable accessibilityLabel="Close" onPress={onClose} style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' }} />
      <View
        style={{
          maxHeight: '75%',
          backgroundColor: colors.s1,
          borderTopLeftRadius: radius.xl,
          borderTopRightRadius: radius.xl,
          borderTopWidth: 1,
          borderColor: colors.line,
          paddingBottom: insets.bottom + space.md,
        }}
      >
        <View style={{ alignItems: 'center', paddingTop: space.sm }}>
          <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: colors.line }} />
        </View>
        <Text style={[type.title, { paddingHorizontal: space.gutter, paddingVertical: space.md }]}>Switch wallet</Text>
        <ScrollView contentContainerStyle={{ paddingHorizontal: space.sm, gap: space.xs }}>
          {wallets.map((x) => (
            <WalletRow
              key={x.id}
              wallet={x}
              active={x.id === meta.id}
              balance={balanceText(x.id)}
              onPress={x.id === meta.id ? onClose : () => onPick(x.id)}
            />
          ))}
        </ScrollView>
        <View style={{ height: 1, backgroundColor: colors.line, marginHorizontal: space.gutter, marginVertical: space.sm }} />
        <Pressable
          accessibilityRole="button"
          onPress={onManage}
          style={({ pressed }) => ({
            minHeight: 48,
            flexDirection: 'row',
            alignItems: 'center',
            gap: space.md,
            marginHorizontal: space.sm,
            paddingHorizontal: space.md,
            borderRadius: radius.md,
            backgroundColor: pressed ? colors.s2 : 'transparent',
          })}
        >
          <Icon name="plus" size={20} color={colors.accent} />
          <Text style={{ flex: 1, color: colors.accent, fontFamily: fonts.uiSemi, fontSize: 16 }}>Add or manage wallets</Text>
          <Icon name="chevron" size={18} color={colors.faint} />
        </Pressable>
      </View>
    </Modal>
  );
}
