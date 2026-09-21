import { DocV1 } from './doc.js';
import { describeAgainstReference } from '../optimised.testkit.js';

describeAgainstReference(
  'v1 run-length blocks',
  (clientId) => new DocV1(clientId),
  (bytes, clientId) => DocV1.decodeState(bytes, clientId),
);
