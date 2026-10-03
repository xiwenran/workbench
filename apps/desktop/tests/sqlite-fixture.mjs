import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE probe (value TEXT); INSERT INTO probe VALUES (\'sqlite-ok\')');
const value = db.prepare('SELECT value FROM probe').get().value;
db.close();
process.parentPort.postMessage({ type: 'sqlite', value, node: process.versions.node, electron: process.versions.electron });
process.parentPort.on('message', ({ data }) => { if (data.type === 'stop') process.exit(0); });
