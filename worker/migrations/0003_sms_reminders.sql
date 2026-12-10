ALTER TABLE appointments ADD COLUMN reminder_channel TEXT NOT NULL DEFAULT 'none';
ALTER TABLE appointments ADD COLUMN reminder_at INTEGER;
ALTER TABLE appointments ADD COLUMN reminder_claimed_at INTEGER;
ALTER TABLE appointments ADD COLUMN reminder_sent_at TEXT;

CREATE INDEX IF NOT EXISTS idx_appointments_due_reminder
ON appointments(reminder_channel, reminder_at, reminder_sent_at);
