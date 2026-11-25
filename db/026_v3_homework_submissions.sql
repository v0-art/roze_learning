-- Existing assignments remain unmodified when their originating session is unknown.
ALTER TABLE v3_sessions ADD CONSTRAINT v3_sessions_homework_source_unique
 UNIQUE (course_id, student_id, item_id, id);
ALTER TABLE v3_homework ADD COLUMN source_session_id text;
ALTER TABLE v3_homework ADD CONSTRAINT v3_homework_source_session_fk
 FOREIGN KEY (course_id, student_id, source_item_id, source_session_id)
 REFERENCES v3_sessions (course_id, student_id, item_id, id);

CREATE TABLE v3_homework_submissions (
 id text PRIMARY KEY,
 course_id text NOT NULL,
 student_id text NOT NULL,
 source_item_id text NOT NULL,
 homework_id text NOT NULL,
 answer text NOT NULL CHECK (char_length(answer) BETWEEN 1 AND 20000 AND octet_length(answer) <= 80000),
 submitted_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (course_id, student_id, source_item_id, homework_id)
  REFERENCES v3_homework (course_id, student_id, source_item_id, id),
 UNIQUE (course_id, student_id, source_item_id, homework_id)
);
