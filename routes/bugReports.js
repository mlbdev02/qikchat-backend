import { Router } from 'express';
import VerifToken from '../security/VerifJwt.js';
import { pool } from '../db/db.js';
import { bugReportRateLimit } from '../middleware/rateLimit.js';
import { sendBugReportToDeveloper } from '../services/bubbleReports.js';

const router = Router();

router.post('/api/bug-reports', VerifToken, bugReportRateLimit, async (req, res) => {
  const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const steps = typeof req.body?.steps === 'string' ? req.body.steps.trim() : '';
  if (!summary || summary.length > 120 || !description || description.length > 5000 || steps.length > 3000) {
    return res.status(400).json({
      code: 400,
      msg: 'Add a summary and description. Keep the summary under 120 characters, description under 5000, and steps under 3000.',
    });
  }

  try {
    const { rows } = await pool.query(
      'SELECT name, email FROM users WHERE id = $1 LIMIT 1',
      [req.user],
    );
    if (!rows[0]) return res.status(401).json({ code: 401, msg: 'Your account could not be verified.' });

    await sendBugReportToDeveloper({
      reporterId: req.user,
      reporterName: rows[0].name,
      reporterEmail: rows[0].email,
      summary,
      description,
      steps,
    });
    return res.status(201).json({ code: 200, ok: true, msg: 'Bug report sent. Thank you.' });
  } catch (error) {
    console.error('Could not send bug report:', error?.message || error);
    return res.status(500).json({ code: 500, msg: 'Could not send your bug report. Please try again.' });
  }
});

export default router;
