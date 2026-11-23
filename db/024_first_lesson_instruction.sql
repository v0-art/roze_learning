ALTER TABLE courses ADD COLUMN first_lesson_instruction text;
ALTER TABLE courses ADD COLUMN first_lesson_instruction_revision integer NOT NULL DEFAULT 1 CHECK (first_lesson_instruction_revision > 0);
ALTER TABLE v3_sessions ADD COLUMN first_lesson_instruction_revision integer CHECK (first_lesson_instruction_revision > 0);
