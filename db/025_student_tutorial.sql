ALTER TABLE platform_accounts ADD COLUMN student_tutorial_completed_at timestamptz;
-- Existing students who have already signed in are not new users. Students
-- created before deployment but yet to sign in still receive the introduction.
UPDATE platform_accounts a SET student_tutorial_completed_at=now()
WHERE EXISTS (SELECT 1 FROM platform_account_roles r WHERE r.account_id=a.id AND r.role='student')
  AND EXISTS (SELECT 1 FROM account_sessions s WHERE s.account_id=a.id);
