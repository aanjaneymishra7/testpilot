/**
 * SCOPE-11: in-app beta feedback. A logged-in person sends a message (and optionally a 1-5 rating) from any dashboard page.
 *  - Stored in `feedback`; emailed to TP_OPS_EMAIL when set. Read with: npm run support feedback [days].
 *  - Only the page PATH is kept (a query string can hold tokens, e.g. /reset-password?token=…).
 *  - An org id is kept only if the person is a member of it (no writing feedback "into" another org).
 *  - 10 per person per day; message 1-4,000 characters. Sent as plain text: nothing in it is ever rendered as HTML.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/db.js';
import type { Mailer } from '../accounts/mailer.js';
import { UUID } from '../orgs/service.js';

export const FEEDBACK_PER_DAY = 10;
const Body = z.object({ message: z.string().max(4000), rating: z.number().int().min(1).max(5).optional(), page: z.string().max(2000).optional(), orgId: z.string().max(100).optional() });

export async function feedbackRoutes(app: FastifyInstance, db: Db, mailer: Mailer, o: { opsEmail?: string; appUrl: string }) {
  app.post('/feedback', async (req, reply) => {
    if (!req.session) return reply.code(401).send({ error: 'not_logged_in' });
    const p = Body.safeParse(req.body ?? {});
    if (!p.success) return reply.code(400).send({ error: 'bad_request', message: 'Write up to 4,000 characters; rating is 1 to 5.' });
    const message = p.data.message.replace(/\r\n?/g, '\n').trim();
    if (!message) return reply.code(400).send({ error: 'bad_request', message: 'Write something first.' });
    const path = (p.data.page ?? '/').split(/[?#]/)[0];
    const page = /^\/[A-Za-z0-9/_.-]{0,299}$/.test(path) ? path : '/';
    const { userId, email } = req.session;
    const orgId = p.data.orgId && UUID.test(p.data.orgId) && (await db.query(`SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2`, [p.data.orgId, userId])).rows[0] ? p.data.orgId : null;
    const ins = await db.query(`INSERT INTO feedback (user_id, email, org_id, page, rating, message)
      SELECT $1, $2, $3, $4, $5, $6 WHERE (SELECT count(*) FROM feedback WHERE user_id = $1 AND at > now() - interval '1 day') < $7 RETURNING id`,
      [userId, email, orgId, page, p.data.rating ?? null, message, FEEDBACK_PER_DAY]);
    if (!ins.rows[0]) return reply.code(429).send({ error: 'rate_limited', message: `Thanks! You've sent ${FEEDBACK_PER_DAY} messages today. Send more tomorrow.` });
    if (o.opsEmail) mailer.send({ to: o.opsEmail, subject: `TestPilot feedback${p.data.rating ? ` (${p.data.rating}/5)` : ''} from ${email}`,
      text: `From: ${email}\nPage: ${o.appUrl}${page}\n${orgId ? `Organisation: ${orgId}\n` : ''}${p.data.rating ? `Rating: ${p.data.rating}/5\n` : ''}\n${message}\n` })
      .catch(e => req.log?.warn?.({ err: e?.message }, 'feedback email failed (it is saved)'));
    return reply.code(201).send({ message: 'Thanks! Your feedback was sent.' });
  });
}
