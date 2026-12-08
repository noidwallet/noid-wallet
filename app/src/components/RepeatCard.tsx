import { Pressable, Text, View } from 'react-native';

import { Icon } from '@/components/Icon';
import { when } from '@/components/TxRow';
import { Card } from '@/components/ui';
import { formatNoid } from '@/lib/amount';
import type { Repeat } from '@/lib/send';
import { colors, space, type } from '@/theme';

function line(r: Repeat): string {
  const what = r.item ?? (r.amount > 0 ? `${formatNoid(r.amount)} NOID` : 'A transaction');
  const at = when(Math.floor(r.at / 1000));
  if (r.kind === 'pending') return `${what}, ${at}: still on its way.`;
  if (r.kind === 'confirmed') return `${what}, ${at}: reported as confirmed.`;
  return `${what}, ${at}: reported as refused, but your phone can’t rule out that it went out.`;
}

/**
 * "You already paid this address" (or "already sent this", for a collection,
 * mint or burn): what this phone signed for the same target that could
 * still be mined (lib/send.ts repeatReasons). What the wallet server
 * says about them proves nothing, so a second payment needs the user's tick,
 * and the send is refused without it.
 */
export function RepeatCard({
  reasons,
  checked,
  onToggle,
  action,
}: {
  reasons: Repeat[];
  checked: boolean;
  onToggle: () => void;
  /** A collection, mint or burn (the same thing again) instead of a send to the same address. */
  action?: boolean;
}) {
  if (reasons.length === 0) return null;
  return (
    <Card style={{ borderColor: colors.warn, backgroundColor: colors.warnTint }}>
      <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center' }}>
        <Icon name="warning" size={20} color={colors.warn} />
        <Text style={[type.title, { color: colors.warn, flex: 1 }]}>{action ? 'Your phone already sent this' : 'Your phone already sent to this address'}</Text>
      </View>
      {reasons.slice(0, 4).map((r, i) => (
        <Text key={i} style={[type.bodySm, { color: colors.text }]}>
          {line(r)}
        </Text>
      ))}
      {reasons.length > 4 ? <Text style={[type.bodySm, { color: colors.text }]}>And {reasons.length - 4} more.</Text> : null}
      <Text style={[type.bodySm, { color: colors.text }]}>
        Something your phone has sent can still go through for about 12 hours, sometimes longer, whatever your wallet server says about it. This
        would come on top. {action ? 'If you do not see the result yet, waiting is the safe choice.' : 'If the recipient says nothing arrived, waiting is the safe choice.'}
      </Text>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityState={{ checked }}
        onPress={onToggle}
        style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center', paddingVertical: 4 }}
        hitSlop={8}
      >
        <View
          style={{
            width: 24,
            height: 24,
            borderRadius: 6,
            borderWidth: 2,
            borderColor: colors.warn,
            backgroundColor: checked ? colors.warn : 'transparent',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {checked ? <Icon name="check" size={16} color={colors.bg} /> : null}
        </View>
        <Text style={[type.body, { flex: 1 }]}>{action ? 'I mean to do this again' : 'I mean to send to this address again'}</Text>
      </Pressable>
    </Card>
  );
}
