import { useState } from 'react';

import { Banner, Body, Button, Field, Screen } from '@/components/ui';
import { goAfterWalletChange } from '@/lib/nav';
import { shortAddress } from '@/lib/amount';
import { hasUnresolvedSend } from '@/lib/send';
import { useWallet } from '@/state/wallet';

export default function RemoveWallet() {
  const w = useWallet();
  const [confirm, setConfirm] = useState('');
  if (!w.meta) return null;
  const backedUp = w.meta.backedUp;
  const several = w.wallets.length > 1;
  /** Another wallet here is made from the same secret: the secret stays on the phone for it. */
  const secretStays = w.wallets.some((x) => x.id !== w.meta!.id && x.secretId === w.meta!.secretId);
  const openGifts = w.gifts.filter((g) => !g.hidden && g.status === 'funded').length;
  // This phone's record of an unconfirmed payment is what stops it being paid twice.
  const unresolved = hasUnresolvedSend(w.pending);

  return (
    <Screen
      header={{ title: several ? `Remove ${w.meta.name}` : 'Remove wallet' }}
      footer={
        <Button
          title="Remove wallet"
          kind="danger"
          icon="warning"
          disabled={confirm !== 'REMOVE' || !backedUp || unresolved}
          onPress={async () => {
            if (!(await w.confirmUser('Remove this wallet'))) return;
            await w.removeWallet();
            goAfterWalletChange(several);
          }}
        />
      }
    >
      {backedUp ? (
        <Body muted>
          {several
            ? `Only ${w.meta.name} (${shortAddress(w.meta.address, 6)}) is removed. Your other wallets stay. `
            : ''}
          Your NOID stays on the network, but this phone forgets the wallet. You can only get back in with your 64-character secret.
          {secretStays ? ' Its secret stays on this phone, because another wallet here is made from it.' : ''}
        </Body>
      ) : (
        <Banner tone="danger" icon="key">
          You haven’t confirmed a backup of this wallet’s secret. Removing it now would lose your NOID for good. Back it up first in
          Settings.
        </Banner>
      )}
      {unresolved ? (
        <Banner tone="warn" icon="clock">
          A payment is still being checked with the network. Wait until it shows as sent or failed in Activity, then remove the wallet.
        </Banner>
      ) : null}
      {openGifts > 0 ? (
        <Banner tone="warn" icon="gift">
          {openGifts} gift card{openGifts === 1 ? ' is' : 's are'} still waiting to be claimed. After you restore this wallet, Gift cards →
          Find gifts brings them back.
        </Banner>
      ) : null}
      {backedUp ? (
        <Field
          label="Type REMOVE to confirm"
          value={confirm}
          onChangeText={(t) => setConfirm(t.toUpperCase())}
          placeholder="REMOVE"
          autoCapitalize="characters"
        />
      ) : null}
    </Screen>
  );
}
