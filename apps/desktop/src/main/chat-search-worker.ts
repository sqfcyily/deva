import { parentPort, workerData } from 'node:worker_threads'
import { searchBatches } from './services/chat-search-reader'

const results = searchBatches(workerData)
function nextPage(): void {
  for (let step = results.next(); !step.done; step = results.next()) {
    const batch = step.value
    parentPort!.postMessage(batch)
    if (batch.status === 'more') {
      parentPort!.once('message', nextPage)
      return
    }
  }
}
nextPage()
