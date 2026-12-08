import { Banner, Button } from '@/components/ui';
import { overrideRefusals } from '@/lib/send';
import { useWallet } from '@/state/wallet';

/**
 * Shown when a refused payment's money is gone from the balance, so it may
 * have gone through, and the user now pays a different address.
 *
 * Activity can't settle the question (it is the wallet server's word, and so
 * was the refusal), so this says what the user actually has to know, asks for
 * the phone lock, and never applies to the address the refused payment paid
 * (lib/send.ts refuses that one outright).
 */
export function RefusedOverride({ what, onAllowed }: { what: 'payment' | 'transfer' | 'transaction'; onAllowed: () => void }) {
  const w = useWallet();
  if (!w.meta) return null;
  const address = w.meta.address;
  return (
    <>
      <Banner tone="warn" icon="warning">
        Only continue if you know why that money is gone, for example you spent it from another phone with the same secret. Activity comes from
        your wallet server and can’t prove whether the earlier one went through. A second payment to the same address stays blocked, or is
        pointed out before you confirm it, until the earlier one can no longer arrive (about 12 hours, sometimes longer).
      </Banner>
      <Button
        title={`Allow this ${what} anyway`}
        kind="secondary"
        onPress={async () => {
          if (!(await w.confirmUser(`Allow this ${what}`))) return;
          overrideRefusals(address);
          onAllowed();
        }}
      />
    </>
  );
}
