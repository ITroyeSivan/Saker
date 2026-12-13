import { parentPort, workerData } from 'node:worker_threads'
import { openStore } from '../../plugins/dsh-redteam-results/lib/store.js'
import { saveChecks } from '../../plugins/dsh-redteam-results/lib/checked.js'

const barrier = new Int32Array(workerData.barrier)
Atomics.add(barrier, 0, 1)
Atomics.notify(barrier, 0)
while (Atomics.load(barrier, 0) < 2) Atomics.wait(barrier, 0, 2, 1000)

const store = openStore(workerData.db)
try {
  const saved = saveChecks(store, workerData.sessionId, [workerData.row], {
    roundId: workerData.roundId, expectedRevision: workerData.expectedRevision,
  })
  parentPort.postMessage({ ok: true, revision: saved[0].revision })
} catch (error) {
  parentPort.postMessage({ ok: false, code: error?.code || '', message: error?.message || String(error) })
} finally {
  store.close()
}
