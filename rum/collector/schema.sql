CREATE TABLE IF NOT EXISTS groups (
  fp TEXT NOT NULL,          -- site|kind|page|target-or-message: one bug
  win INTEGER NOT NULL,      -- start of its 15-minute window (ms)
  site TEXT NOT NULL,
  kind TEXT NOT NULL,        -- error | dead_click | rage_click | vital
  page TEXT NOT NULL,
  sample TEXT NOT NULL,      -- one cleaned event, JSON
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (fp, win)
);
CREATE INDEX IF NOT EXISTS groups_last ON groups(last_at);
