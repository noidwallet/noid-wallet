// Create an NFT collection (NOID 1.3): name, description, website, picture and
// size. The details are prepared on the phone; the chain stores their hash,
// and the wallet server publishes them once the transaction confirms.
import { useState } from 'react';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { Image, Text, View } from 'react-native';

import { ActionReview, type ActionJob } from '@/components/ActionReview';
import { Banner, Button, Field, Screen } from '@/components/ui';
import { knownBlockId } from '@/lib/chain';
import { core } from '@/lib/core';
import { reviewNativeAction } from '@/lib/nativeActions';
import { preparedPicturePath } from '@/lib/publishStore';
import { hasUnresolvedSend } from '@/lib/send';
import { shortId } from '@/lib/tokenMath';
import { useWallet } from '@/state/wallet';
import { radius, space, type } from '@/theme';

const MAX_ITEMS = 1_000_000_000;

export default function NewCollection() {
  const w = useWallet();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [website, setWebsite] = useState('');
  const [size, setSize] = useState('100');
  const [picture, setPicture] = useState<{ uri: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<ActionJob | null>(null);

  if (!w.meta) return null;
  const meta = w.meta;
  if (job) return <ActionReview job={job} onBack={() => setJob(null)} />;

  const count = /^\d{1,10}$/.test(size) ? Number(size) : NaN;
  const sizeError = size && !(count >= 1 && count <= MAX_ITEMS) ? 'Choose from 1 to 1,000,000,000.' : null;
  const online = !!w.settings.apiUrl && !!w.status && !w.error;
  const blocker = !online
    ? 'Can’t reach your wallet server. Check your connection.'
    : !w.status?.features?.nativeActions
      ? 'Your wallet server can’t prepare NFT collections yet.'
      : hasUnresolvedSend(w.pending)
        ? 'Your last transaction is still being checked with the network. Wait until it shows in Activity.'
        : null;

  async function pick() {
    setError(null);
    const res = await DocumentPicker.getDocumentAsync({ type: ['image/png', 'image/jpeg', 'image/webp'], copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.[0]) return;
    setPicture({ uri: res.assets[0].uri, name: res.assets[0].name });
  }

  async function toReview() {
    setBusy(true);
    setError(null);
    try {
      const out = picture ? preparedPicturePath() : null;
      const media = await core.prepareAssetMedia({
        kind: 'collection',
        name: name.trim(),
        description: description.trim(),
        website: website.trim() || null,
        imagePath: picture ? decodeURIComponent(picture.uri.replace(/^file:\/\//, '')) : null,
        pngOut: out?.path ?? null,
      });
      const action = { kind: 'createCollection' as const, maximumItems: String(count), metadataHash: media.metadataHash };
      const { review } = await reviewNativeAction(w.api, meta.address, w.pending, action, undefined, knownBlockId);
      setJob({
        action,
        review,
        itemLabel: name.trim(),
        verb: 'Create collection',
        rows: (rv) => [
          { label: 'Collection', value: name.trim() },
          { label: 'Size', value: `Up to ${count.toLocaleString('en-US')} NFT${count === 1 ? '' : 's'}` },
          { label: 'Collection ID', value: shortId(rv.collectionId ?? ''), mono: true },
          ...(media.image ? [{ label: 'Picture', value: `${media.image.width} x ${media.image.height} PNG` }] : []),
        ],
        warning: 'The name, picture and size are fixed once the collection is created. Only you can mint NFTs into it.',
        publish: [{ kind: 'collection', metadataHash: media.metadataHash, manifestHex: media.manifestHex, pngUri: out && media.image ? out.uri : null, imageHash: media.image?.hash ?? null }],
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      header={{ title: 'New NFT collection' }}
      footer={<Button title="Continue" busy={busy} disabled={!name.trim() || !!sizeError || !size || !!blocker} onPress={() => void toReview()} />}
    >
      {blocker ? <Banner tone="warn">{blocker}</Banner> : null}
      <Field label="Name" value={name} onChangeText={setName} maxLength={64} placeholder="Night Garden" />
      <Field label="Description (optional)" value={description} onChangeText={setDescription} maxLength={1000} multiline placeholder="What this collection is about" />
      <Field label="Website (optional)" value={website} onChangeText={setWebsite} autoCapitalize="none" keyboardType="url" placeholder="https://" />
      <Field
        label="How many NFTs it can hold"
        value={size}
        onChangeText={(t) => setSize(t.replace(/[^0-9]/g, ''))}
        keyboardType="number-pad"
        error={sizeError}
        hint="Fixed once created. You mint them one by one later."
      />
      <View style={{ gap: space.sm }}>
        <Text style={type.caption}>Picture (optional)</Text>
        {picture ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
            <Image source={{ uri: picture.uri }} style={{ width: 64, height: 64, borderRadius: radius.md }} />
            <Text style={[type.bodySm, { flex: 1 }]} numberOfLines={1}>
              {picture.name}
            </Text>
            <Button title="Remove" kind="tertiary" onPress={() => {
              try {
                new File(picture.uri).delete();
              } catch {
                // cache copy already gone
              }
              setPicture(null);
            }} />
          </View>
        ) : (
          <Button title="Choose a picture" kind="secondary" icon="image" onPress={() => void pick()} />
        )}
        <Text style={type.bodySm}>PNG, JPEG or WebP up to 4 MB. Larger pictures are shrunk to 512 x 512.</Text>
      </View>
      <Banner tone="neutral">Creating a collection costs a NOID wallet fee of 0.05 NOID plus the network fee. You’ll see the exact amounts before you confirm.</Banner>
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </Screen>
  );
}
