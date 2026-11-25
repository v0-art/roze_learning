-- Existing issued sessions remain 1.0; no package bytes or reports are modified.
ALTER TABLE v3_sessions ADD COLUMN contract_version text NOT NULL DEFAULT '1.0'
 CHECK (contract_version IN ('1.0','1.1'));
CREATE TABLE v3_homework_reviews (
 submission_id text PRIMARY KEY REFERENCES v3_homework_submissions(id),
 session_id text NOT NULL REFERENCES v3_reports(session_id),
 status text NOT NULL CHECK (status IN ('checked','checked_with_errors')),
 feedback text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
