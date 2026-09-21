import { DocV2 } from './doc.js';
import { describeAgainstReference } from '../optimised.testkit.js';

describeAgainstReference(
  'v2 order-statistic tree',
  (clientId) => new DocV2(clientId),
  (bytes, clientId) => DocV2.decodeState(bytes, clientId),
);
