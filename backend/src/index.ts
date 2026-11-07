import { config } from "./config.js";
import { openDb } from "./db.js";
import { Indexer } from "./indexer.js";
import { PriceFeed } from "./price.js";
import { Publisher } from "./publish.js";
import { fcmSender, Notifier } from "./push.js";
import { buildServer } from "./server.js";

const log = (m: string) => console.log(new Date().toISOString(), m);
const db = openDb(config.dbPath);
const sender = fcmSender(config.fcmServiceAccount, log);
const notifier = sender ? new Notifier(db, sender, log) : null;
const price = config.priceEnabled ? new PriceFeed({ log }) : null;
const indexer = new Indexer(db, {
  indexFrom: config.indexFrom,
  pollMs: config.pollMs,
  log,
  feeAddresses: config.walletFeeAddresses,
  onBlock: notifier ? (h, t, rows) => notifier.onRows(h, t, rows) : undefined,
});
const publisher = new Publisher(db, { mediaOrigin: config.mediaOrigin, receiptTool: config.receiptTool, log });
const app = await buildServer(db, indexer, { trustProxy: config.trustProxy, price, notifier, app: { latest: config.appLatestVersion, min: config.appMinVersion },
  assets: { mediaOrigin: config.mediaOrigin },
  publisher,
});
log(publisher.enabled ? "publishing collection and NFT details: on" : "publishing collection and NFT details: off (no media origin or receipt tool)");
const publishTimer = setInterval(() => void publisher.step().catch((e) => log(`publish: ${(e as Error).message}`)), 20_000);

indexer.start();
await app.listen({ host: config.host, port: config.port });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    indexer.stop();
    clearInterval(publishTimer);
    await app.close();
    db.close();
    process.exit(0);
  });
}
