-- 024: a queued recipient who is no longer allowed to get mailings (not
-- confirmed, bounced, unsubscribed) is skipped at send time, not mailed.
ALTER TABLE blast_recipients
  MODIFY status ENUM('queued','sent','failed','bounced','complained','confirmed','skipped') NOT NULL DEFAULT 'queued';
