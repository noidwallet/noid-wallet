import { useEffect, useState, type ReactNode } from 'react';
import Constants from 'expo-constants';
import { Linking, Switch, Text, View } from 'react-native';

import { Avatar, Banner, ListRow, Pill, Screen } from '@/components/ui';
import { useChain, type ChainStatus } from '@/lib/chain';
import { core } from '@/lib/core';
import { go } from '@/lib/nav';
import { disablePush, enablePush } from '@/lib/push';
import { currencyInfo } from '@/lib/currencies';
import { WalletDot } from '@/components/WalletBadge';
import { useWallet } from '@/state/wallet';
import { colors, fonts, radius, space, type } from '@/theme';

/** The people behind NOID, shown at the bottom of Settings. */
const MAKERS = [
  { handle: '@Solid_Primal', url: 'https://x.com/Solid_Primal' },
  { handle: '@0xdavee_', url: 'https://x.com/0xdavee_' },
];

const ORIGIN = { generated: 'Created on this phone', imported: 'Restored from secret', photo: 'Photo Key' } as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: space.xs }}>
      <Text style={[type.caption, { paddingHorizontal: space.xs }]}>{title}</Text>
      <View style={{ backgroundColor: colors.s1, borderRadius: radius.lg, paddingHorizontal: space.sm, borderWidth: 1, borderColor: colors.line }}>
        {children}
      </View>
    </View>
  );
}

export default function Settings() {
  const w = useWallet();
  const chain = useChain();
  const [version, setVersion] = useState('');
  const [pushNote, setPushNote] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null);
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => {
    core.version().then((v) => setVersion(`core ${v.core} · parano1d ${v.parano1dRev.slice(0, 7)}`), () => {});
  }, []);

  if (!w.meta) return null;
  const meta = w.meta;
  const server = w.settings.apiUrl ? w.settings.apiUrl.replace(/^https?:\/\//, '') : 'Not set';
  const online = !!w.settings.apiUrl && !!w.status && !w.error;
  const currency = w.settings.currency ?? 'none';
  const info = currencyInfo(currency);
  const pushOn = !!w.settings.pushToken;
  const pushAvailable = w.status?.features?.push === true;
  const priceAvailable = w.status?.features?.price !== false;

  async function togglePush(on: boolean) {
    setPushNote(null);
    setPushBusy(true);
    try {
      if (!on && w.settings.pushToken) {
        const token = w.settings.pushToken;
        // Every wallet on this phone was subscribed: all of them are taken off.
        await Promise.all(w.wallets.filter((x) => x.id !== meta.id).map((x) => w.api.pushUnsubscribe(x.address, token).catch(() => {})));
        await disablePush(w.api, meta.address, token);
        await w.updateSettings({ pushToken: null });
      } else if (on) {
        const token = await enablePush(w.api, meta.address);
        await w.updateSettings({ pushToken: token });
        setPushNote({ tone: 'success', text: 'You’ll get a notification when NOID arrives.' });
      }
    } catch (e) {
      setPushNote({ tone: 'danger', text: (e as Error).message });
    } finally {
      setPushBusy(false);
    }
  }

  return (
    <Screen header={{ title: 'Settings' }}>
      <Section title="Wallets">
        <ListRow
          leading={
            <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: colors.s3, alignItems: 'center', justifyContent: 'center' }}>
              <WalletDot color={meta.color} size={14} />
            </View>
          }
          title={meta.name}
          subtitle={w.wallets.length > 1 ? `${w.wallets.length} wallets on this phone · switch, rename or add` : 'Rename it, or add another wallet'}
          chevron
          onPress={() => go('/wallets')}
        />
      </Section>

      <Section title="Security">
        <ListRow
          leading={<Avatar icon="key" tone={meta.backedUp ? 'success' : 'warn'} />}
          title={meta.backedUp ? 'Show my secret' : 'Back up my secret'}
          subtitle={meta.backedUp ? 'Backup confirmed' : 'Not backed up yet'}
          chevron
          onPress={() => go('/backup')}
        />
        <ListRow leading={<Avatar icon="shield" />} title="Wallet ID" subtitle={`${ORIGIN[meta.origin]} · ${meta.keyId}`} />
        <ListRow
          leading={<Avatar icon="warning" tone="info" />}
          title="Stay safe"
          subtitle="Common scams and our official links"
          chevron
          onPress={() => go('/safety')}
        />
      </Section>

      <Section title="Network">
        <ListRow
          leading={<Avatar icon="server" tone={online ? 'success' : 'danger'} />}
          title="Wallet server"
          subtitle={`${server} · ${online ? 'connected' : !w.status && !w.error ? 'connecting…' : 'not reachable'}`}
          chevron
          onPress={() => go('/server')}
        />
      </Section>

      <Section title="Preferences">
        <ListRow
          leading={<Avatar initials={info ? info.symbol.trim().slice(0, 3) : 'N'} tone={info ? 'success' : 'neutral'} />}
          title="Show values in"
          subtitle={
            info
              ? `${info.name} (${info.code})${currency !== 'none' && !priceAvailable ? ' · your server has no prices' : ''}`
              : 'NOID only'
          }
          chevron
          onPress={() => go('/currency')}
        />
        <View style={{ height: 1, backgroundColor: colors.line }} />
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.md, paddingHorizontal: space.xs }}>
          <Avatar icon="bell" />
          <View style={{ flex: 1 }}>
            <Text style={[type.title, { fontSize: 16 }]}>Payment notifications</Text>
            <Text style={[type.bodySm, { fontSize: 13 }]}>
              {pushAvailable || pushOn ? 'Get notified when NOID arrives' : 'Your wallet server doesn’t send notifications yet'}
            </Text>
          </View>
          <Switch
            accessibilityLabel="Payment notifications"
            value={pushOn}
            disabled={pushBusy || (!pushOn && !pushAvailable)}
            onValueChange={(v) => void togglePush(v)}
            trackColor={{ true: colors.accent, false: colors.s3 }}
            thumbColor={colors.text}
          />
        </View>
      </Section>
      {pushNote ? <Banner tone={pushNote.tone}>{pushNote.text}</Banner> : null}
      {pushOn ? (
        <Text style={[type.bodySm, { fontSize: 13 }]}>Your wallet server learns which phone to notify for your address. It never sees your secret.</Text>
      ) : null}

      <Section title="More">
        <ListRow leading={<Avatar icon="contacts" />} title="Contacts" subtitle={`${w.contacts.length} saved`} chevron onPress={() => go('/contacts')} />
        <ListRow leading={<Avatar icon="gift" />} title="Gift cards" chevron onPress={() => go('/gifts')} />
        <ListRow leading={<Avatar icon="merge" />} title="Combine balance pieces" subtitle={`${w.utxos.length} ${w.utxos.length === 1 ? 'piece' : 'pieces'}`} chevron onPress={() => go('/consolidate')} />
        <ListRow leading={<Avatar icon="shield" tone={chain.kind === 'problem' ? 'danger' : chain.kind === 'ready' ? 'success' : 'neutral'} />} title="Chain check" subtitle={chainSubtitle(chain)} chevron onPress={() => go('/chain')} />
      </Section>

      <Section title="Danger zone">
        <ListRow
          leading={<Avatar icon="warning" tone="danger" />}
          title={w.wallets.length > 1 ? `Remove ${meta.name} from this phone` : 'Remove wallet from this phone'}
          chevron
          onPress={() => go('/remove-wallet')}
        />
      </Section>

      <View style={{ alignItems: 'center', gap: space.xs, paddingVertical: space.md }}>
        <Pill text={`NOID ${Constants.expoConfig?.version ?? ''}`.trim()} />
        <Text style={{ color: colors.faint, fontFamily: fonts.ui, fontSize: 12 }}>{version}</Text>
        <Text style={{ color: colors.faint, fontFamily: fonts.ui, fontSize: 12 }}>
          Made by{' '}
          {MAKERS.map((m, i) => (
            <Text key={m.handle}>
              {i > 0 ? ' and ' : ''}
              <Text accessibilityRole="link" style={{ color: colors.textSecondary }} onPress={() => void Linking.openURL(m.url)}>
                {m.handle}
              </Text>
            </Text>
          ))}
        </Text>
      </View>
    </Screen>
  );
}

function chainSubtitle(c: ChainStatus): string {
  if (c.kind === 'problem') return 'Problem found';
  if (c.kind === 'syncing' && !c.info) return 'Checking…';
  if (c.info) return `Checked to block ${c.info.tipHeight.toLocaleString()}`;
  return 'Not available on this server';
}
