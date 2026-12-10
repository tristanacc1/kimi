import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const [batchPath, ledgerPath, databasePath] = process.argv.slice(2);
if (!batchPath || !ledgerPath || !databasePath) throw Error('Supply the store batch, Baileys ledger, and dashboard database');
const batch = new Map(JSON.parse(readFileSync(batchPath, 'utf8')).map(store => [store.no, store]));
const accepted = readFileSync(ledgerPath, 'utf8').trim().split('\n')
  .map(line => JSON.parse(line)).filter(entry => entry.status === 'accepted');
const db = new DatabaseSync(databasePath);
const findOpening = db.prepare("SELECT id FROM messages WHERE phone=? AND actor='opening'");
const addStore = db.prepare(`INSERT INTO stores(phone,name,contacted,stage,sync) VALUES(?,?,?,'contacted','synced')
  ON CONFLICT(phone) DO UPDATE SET contacted=coalesce(stores.contacted,excluded.contacted),
  stage=CASE WHEN stores.stage='ready' THEN 'contacted' ELSE stores.stage END,
  sync='synced'`);
const addMessage = db.prepare(`INSERT INTO messages(id,phone,actor,body,state,ts)
  VALUES(?,?,'opening',?,'accepted',?)`);
db.exec('BEGIN IMMEDIATE');
try {
  for (const entry of accepted) {
    const store = batch.get(entry.no);
    if (!store?.name || !/^[1-9]\d{7,14}$/.test(store.phone) || Number.isNaN(Date.parse(entry.at))) {
      throw Error('Invalid accepted send record for store ' + entry.no);
    }
    const phone = '+' + store.phone;
    addStore.run(phone, store.name, entry.at);
    if (!findOpening.get(phone)) {
      addMessage.run('sheet-batch-' + entry.no + '-' + entry.at, phone,
        'halo apakah ini benar dari toko ' + store.name + '?', entry.at);
    }
  }
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
} finally {
  db.close();
}
console.log('Reconciled ' + accepted.length + ' accepted messages');
