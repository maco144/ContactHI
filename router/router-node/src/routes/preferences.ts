import { Router, Request, Response } from 'express';
import { MAX_CLOCK_SKEW_MS } from '../middleware/validate';
import { isSignedBy } from '../middleware/verifySender';
import { unavailable, verifySignedRequest } from '../middleware/signedRequest';
import { PreferenceRecord, recordProblem, verifyRecord } from '../services/preferences';
import { getPreferenceRecord, putPreferenceRecord } from '../services/spacetime';

export const preferencesRouter = Router();

/**
 * POST /v1/preferences
 *
 * A recipient registers or replaces its preferences: the body is the whole
 * record, signed with the key in `recipient_did` (spec §5.4). An older record
 * never replaces a newer one.
 */
preferencesRouter.post('/', async (req: Request, res: Response) => {
  const refuse = (status: number, error: string, message: string) =>
    res.status(status).json({ error, message });

  const problem = recordProblem(req.body);
  if (problem) return refuse(400, 'PREFERENCES_INVALID', problem);

  const record = req.body as PreferenceRecord;
  const { recipient_did, created_at } = record;
  if (!isSignedBy(recipient_did, record)) {
    return refuse(400, 'SIGNATURE_INVALID',
      'signature must be the hex Ed25519 signature of this record by the key in recipient_did. ' +
      'See protocol-spec.md §6.6.');
  }
  if (Math.abs(Date.now() - created_at) > MAX_CLOCK_SKEW_MS) {
    return refuse(400, 'REQUEST_EXPIRED',
      'created_at is more than 5 minutes from the time here. Sign a new record.');
  }

  try {
    if (!(await putPreferenceRecord(recipient_did, JSON.stringify(record), created_at))) {
      return refuse(409, 'PREFERENCES_OUTDATED', 'A record that is as new or newer is already stored, and stays. ' +
        'If yours is the latest, check the clocks of your devices and sign it again in a few minutes.');
    }
  } catch (err) {
    console.error('[preferences] SpacetimeDB failed:', err);
    return refuse(503, 'SPACETIMEDB_UNAVAILABLE',
      'Could not store the preferences. Sign a new record and try again shortly.');
  }
  return res.status(200).json({ recipient_did, created_at });
});

/**
 * POST /v1/preferences/get
 *
 * A recipient reads back its own stored record, signed like an inbox request
 * (spec §7.3). `record` is null when there is none, or when the stored one is
 * not validly signed by this recipient: the router would not apply it either.
 */
preferencesRouter.post(
  '/get',
  verifySignedRequest('preferences.get', 'recipient_did'),
  async (req: Request, res: Response) => {
    const { recipient_did } = req.body;
    try {
      const json = await getPreferenceRecord(recipient_did);
      return res.status(200).json({ record: json === null ? null : verifyRecord(json, recipient_did) });
    } catch (err) {
      return unavailable(res, err, 'preferences');
    }
  }
);
