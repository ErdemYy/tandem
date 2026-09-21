import { SequenceDoc } from '@tandem/crdt';

/**
 * Rebuilds the replica from everything that was stored for it.
 *
 * There are two sources — the IndexedDB snapshot and the journal an unloading page
 * wrote — and deliberately no rule for deciding which one is newer. Merging two states
 * of the same CRDT is commutative, so the result holds whatever either of them
 * survived with, and being wrong about the order is not a thing that can happen.
 *
 * A source that will not decode is dropped rather than fatal: it costs the offline
 * edits it held, and the document itself is still on the server.
 */
export function restoreReplica(
  clientId: string,
  sources: readonly (Uint8Array | null)[],
): SequenceDoc {
  let doc: SequenceDoc | null = null;
  for (const bytes of sources) {
    if (bytes === null) continue;
    try {
      const restored = SequenceDoc.decodeState(bytes, clientId);
      if (doc === null) doc = restored;
      else doc.applyUpdate(restored.updateSince(doc.versionVector()));
    } catch {
      /* an older format, or a corrupted snapshot */
    }
  }
  return doc ?? new SequenceDoc(clientId);
}
