// Mint an NFT into a collection this wallet created (NOID 1.3): name,
// description and picture, prepared on the phone. The NFT goes to this
// wallet's address; the wallet server publishes its details once confirmed.
import { useState } from 'react';
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { useLocalSearchParams } from 'expo-router';
import { Image, Text, View } from 'react-native';

import { ActionReview, type ActionJob } from '@/components/ActionReview';
import { Banner, Button, Field, Screen } from '@/components/ui';
import { collectionName, shownAssets, useAssets } from '@/lib/assets';
import { knownBlockId } from '@/lib/chain';
import { core } from '@/lib/core';
import { reviewNativeAction } from '@/lib/nativeActions';
import { preparedPicturePath } from '@/lib/publishStore';
import { hasUnresolvedSend } from '@/lib/send';
import { shortId } from '@/lib/tokenMath';
import { useWallet } from '@/state/wallet';
import { radius, space, type } from '@/theme';

export default function MintNft() {
  const { collection: id } = useLocalSearchParams<{ collection: string }>();
  const w = useWallet();
  const shown = shownAssets(useAssets(), w.meta?.address);
  const collection = shown?.myCollections.find((c) => c.collection === id);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [picture, setPicture] = useState<{ uri: string; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<ActionJob | null>(null);

  if (!w.meta) return null;
  const meta = w.meta;
  if (job) return <ActionReview job={job} onBack={() => setJob(null)} />;
  if (!collection) {
    return (
      <Screen header={{ title: 'Mint NFT' }}>
        <Banner tone="neutral">This collection isn’t at your address, or it is still loading.</Banner>
      </Screen>
    );
  }

  const title = collectionName(collection);
  const next = BigInt(collection.issuedItems) + 1n;
  const full = BigInt(collection.issuedItems) >= BigInt(collection.maximumItems);
  const online = !!w.settings.apiUrl && !!w.status && !w.error;
  const blocker = !online
    ? 'Can’t reach your wallet server. Check your connection.'
    : !w.status?.features?.nativeActions
      ? 'Your wallet server can’t prepare mints yet.'
      : full
        ? 'This collection is full: every NFT it can hold has been minted.'
        : collection.reserved
          ? 'A transaction with this collection is still on its way. Try again after the next block.'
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
    if (!picture || !collection) return;
    setBusy(true);
    setError(null);
    try {
      const out = preparedPicturePath();
      const nftName = name.trim() || `${title} #${next}`;
      const media = await core.prepareAssetMedia({
        kind: 'nft',
        name: nftName,
        description: description.trim(),
        website: null,
        imagePath: decodeURIComponent(picture.uri.replace(/^file:\/\//, '')),
        pngOut: out.path,
      });
      const action = { kind: 'mintNfts' as const, collectionId: collection.collection, metadataHashes: [media.metadataHash] };
      const { review } = await reviewNativeAction(w.api, meta.address, w.pending, action, undefined, knownBlockId);
      setJob({
        action,
        review,
        itemLabel: nftName,
        verb: 'Mint NFT',
        rows: (rv) => [
          { label: 'NFT', value: nftName },
          { label: 'Collection', value: title },
          { label: 'Number', value: `#${rv.firstSerial}` },
          { label: 'Collection ID', value: shortId(collection.collection), mono: true },
          ...(media.image ? [{ label: 'Picture', value: `${media.image.width} x ${media.image.height} PNG` }] : []),
        ],
        warning: 'The NFT goes to your own address. Its name and picture are fixed once minted.',
        publish: [{ kind: 'nft', metadataHash: media.metadataHash, manifestHex: media.manifestHex, pngUri: out.uri, imageHash: media.image?.hash ?? null }],
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen
      header={{ title: 'Mint NFT' }}
      footer={<Button title="Continue" busy={busy} disabled={!picture || !!blocker} onPress={() => void toReview()} />}
    >
      <Text style={type.title}>{title}</Text>
      <Text style={type.bodySm}>
        {collection.issuedItems} of {collection.maximumItems} minted · this one is #{next.toString()}
      </Text>
      {blocker ? <Banner tone="warn">{blocker}</Banner> : null}
      <Field label="Name (optional)" value={name} onChangeText={setName} maxLength={64} placeholder={`${title} #${next}`} />
      <Field label="Description (optional)" value={description} onChangeText={setDescription} maxLength={1000} multiline />
      <View style={{ gap: space.sm }}>
        <Text style={type.caption}>Picture</Text>
        {picture ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
            <Image source={{ uri: picture.uri }} style={{ width: 96, height: 96, borderRadius: radius.md }} />
            <Text style={[type.bodySm, { flex: 1 }]} numberOfLines={1}>
              {picture.name}
            </Text>
            <Button title="Change" kind="tertiary" onPress={() => {
              try {
                new File(picture.uri).delete();
              } catch {
                // cache copy already gone
              }
              setPicture(null);
              void pick();
            }} />
          </View>
        ) : (
          <Button title="Choose a picture" kind="secondary" icon="image" onPress={() => void pick()} />
        )}
        <Text style={type.bodySm}>PNG, JPEG or WebP up to 4 MB. Larger pictures are shrunk to 2048 x 2048.</Text>
      </View>
      <Banner tone="neutral">Minting costs a NOID wallet fee of 0.01 NOID plus the network fee. You’ll see the exact amounts before you confirm.</Banner>
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </Screen>
  );
}
