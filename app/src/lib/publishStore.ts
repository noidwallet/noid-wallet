// The phone's publish queue (lib/publishQueue.ts), stored in the app's files.
import { Directory, File, Paths } from 'expo-file-system';

import { makeQueue } from './publishQueue';
import { storage } from './storage';

const DIR = 'publish-media';

function dir(): Directory {
  const d = new Directory(Paths.document, DIR);
  if (!d.exists) d.create({ intermediates: true, idempotent: true });
  return d;
}

export const publishQueue = makeQueue({
  load: () => storage.loadPublishQueue(),
  save: (q) => storage.savePublishQueue(q),
  async readPng(name) {
    try {
      const f = new File(dir(), name);
      return f.exists ? await f.base64() : null;
    } catch {
      return null;
    }
  },
  removePng(name) {
    try {
      const f = new File(dir(), name);
      if (f.exists) f.delete();
    } catch {
      // already gone
    }
  },
  now: () => Date.now(),
});

/** Keep a prepared picture until it is handed over. Returns its queue file name. */
export function keepPicture(sourceUri: string, imageHash: string): string {
  const name = `${imageHash}.png`;
  const target = new File(dir(), name);
  const source = new File(sourceUri);
  if (!target.exists) source.moveSync(target);
  else if (source.exists) source.delete();
  return name;
}

/** A plain path in the cache for the core to write a prepared picture to. */
export function preparedPicturePath(): { uri: string; path: string } {
  const f = new File(Paths.cache, `prepared-${Date.now()}-${Math.floor(Math.random() * 1e9)}.png`);
  return { uri: f.uri, path: decodeURIComponent(f.uri.replace(/^file:\/\//, '')) };
}

/** Forget everything (wallet removed). */
export function clearPublishQueue() {
  try {
    const d = new Directory(Paths.document, DIR);
    if (d.exists) d.delete();
  } catch {
    // nothing stored
  }
}
