// Every wallet on this phone: switch, rename, add another.
import { useState } from 'react';
import { Pressable, View } from 'react-native';

import { WalletDot, WalletRow, useBalanceText } from '@/components/WalletBadge';
import { Avatar, Banner, Body, Button, Card, Field, Label, ListRow, Screen, toast } from '@/components/ui';
import { go, goAfterWalletChange } from '@/lib/nav';
import { MAX_NAME, MAX_WALLETS, WALLET_COLORS } from '@/lib/wallets';
import { useWallet } from '@/state/wallet';
import { space } from '@/theme';

export default function Wallets() {
  const w = useWallet();
  const { meta, wallets } = w;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const balanceText = useBalanceText(true);

  if (!meta) return null;
  const full = wallets.length >= MAX_WALLETS;

  async function open(id: string) {
    if (busy || id === meta!.id) return;
    setError(null);
    setBusy(id);
    try {
      await w.switchWallet(id);
      goAfterWalletChange(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function addNext() {
    if (busy) return;
    setError(null);
    setBusy('add');
    try {
      if (await w.addDerivedWallet()) {
        toast('Wallet added');
        goAfterWalletChange(true);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Screen header={{ title: 'Wallets' }}>
      {error ? (
        <Banner tone="warn" icon="clock">
          {error}
        </Banner>
      ) : null}

      <View style={{ gap: space.sm }}>
        <Label>{wallets.length === 1 ? 'On this phone' : `${wallets.length} wallets on this phone`}</Label>
        <Card style={{ padding: space.xs, gap: space.xs }}>
          {wallets.map((x) => (
            <WalletRow
              key={x.id}
              wallet={x}
              active={x.id === meta.id}
              balance={balanceText(x.id)}
              onPress={x.id === meta.id ? undefined : () => void open(x.id)}
            />
          ))}
        </Card>
        {wallets.length > 1 ? <Body muted>Tap a wallet to switch to it.</Body> : null}
      </View>

      <View style={{ gap: space.sm }}>
        <Label>Name and colour</Label>
        {/* Keyed by the wallet and its saved name and colour: the fields start again from them whenever they change. */}
        <WalletEditor key={`${meta.id}:${meta.name}:${meta.color}`} onError={setError} />
      </View>

      <View style={{ gap: space.sm }}>
        <Label>Add a wallet</Label>
        {full ? (
          <Banner tone="neutral">This phone can hold {MAX_WALLETS} wallets. Remove one in Settings to add another.</Banner>
        ) : (
          <Card style={{ padding: space.xs, gap: space.xs }}>
            <ListRow
              leading={<Avatar icon="plus" tone="success" />}
              title="New address, same backup"
              subtitle="Covered by the backup you have"
              chevron
              onPress={() => void addNext()}
            />
            <ListRow
              leading={<Avatar icon="key" />}
              title="New wallet, own secret"
              subtitle="A new secret to write down"
              chevron
              onPress={() => go('/create')}
            />
            <ListRow
              leading={<Avatar icon="paste" />}
              title="Restore a wallet"
              subtitle="From its 64-character secret"
              chevron
              onPress={() => go('/restore')}
            />
            <ListRow leading={<Avatar icon="image" />} title="Use a photo as key" subtitle="Advanced" chevron onPress={() => go('/photo')} />
          </Card>
        )}
      </View>

      {wallets.length > 1 ? (
        <Body muted>Each wallet has its own address, balance and activity. Your wallet server can tell that they are used from the same phone.</Body>
      ) : null}
    </Screen>
  );
}

/** Name and colour of the wallet on screen. */
function WalletEditor({ onError }: { onError: (message: string) => void }) {
  const { meta, renameWallet } = useWallet();
  const [name, setName] = useState(meta?.name ?? '');
  const [color, setColor] = useState(meta?.color ?? '');
  const [saving, setSaving] = useState(false);
  if (!meta) return null;
  const edited = name.trim() !== meta.name || color !== meta.color;
  return (
    <Card style={{ gap: space.md }}>
      <Field label="Name" value={name} onChangeText={setName} maxLength={MAX_NAME} placeholder={meta.name} autoCapitalize="words" />
      <View style={{ flexDirection: 'row', gap: space.sm }} accessibilityRole="radiogroup" accessibilityLabel="Colour">
        {WALLET_COLORS.map((c, i) => (
          <Pressable
            key={c}
            accessibilityRole="radio"
            accessibilityLabel={`Colour ${i + 1}`}
            accessibilityState={{ selected: c === color }}
            onPress={() => setColor(c)}
            style={{
              width: 44,
              height: 44,
              borderRadius: 22,
              alignItems: 'center',
              justifyContent: 'center',
              borderWidth: 2,
              borderColor: c === color ? c : 'transparent',
            }}
          >
            <WalletDot color={c} size={24} />
          </Pressable>
        ))}
      </View>
      {edited ? (
        <Button
          title="Save"
          kind="secondary"
          busy={saving}
          onPress={async () => {
            setSaving(true);
            try {
              await renameWallet(meta.id, name, color);
              toast('Saved');
            } catch (e) {
              onError((e as Error).message);
            } finally {
              setSaving(false);
            }
          }}
        />
      ) : null}
    </Card>
  );
}
