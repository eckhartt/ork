/**
 * A separate process for the draft restart tests: it saves through the real
 * file-backed store, says so on stdout, and then waits to be killed. The
 * parent SIGKILLs it and reads what survived from a fresh process state.
 *
 *   bun draftChild.ts <root> save <text> <expectedRevision>
 *   bun draftChild.ts <root> submit-hang
 */
import { openClientPersistence } from '../src/clientPersistence/store.js';
import { openDraftStore } from '../src/clientPersistence/draftStore.js';
import { DraftSaver } from '../src/clientPersistence/draftSaver.js';
import { FakeService, GRAPH, NODE, SERVICE } from './draftFixture.js';

const [root, action, ...rest] = process.argv.slice(2);
const store = openDraftStore(openClientPersistence(root!));
const service = new FakeService();
const saver = new DraftSaver({ store, transport: service, key: { serviceId: SERVICE, graphId: GRAPH, nodeId: NODE } });

const park = (): Promise<never> => new Promise<never>(() => setInterval(() => {}, 1_000));

if (action === 'save') {
  const out = saver.edit(rest[0]!, Number(rest[1]));
  process.stdout.write(`${JSON.stringify({ outcome: out.outcome, revision: out.view.revision, status: out.view.status })}\n`);
  await park();
} else if (action === 'submit-hang') {
  service.mode = 'hang';
  service.onWrite = (sent) => process.stdout.write(`${JSON.stringify({ sending: sent.operationId })}\n`);
  void saver.submit();
  await park();
} else {
  process.stderr.write(`unknown action ${action}\n`);
  process.exit(2);
}
