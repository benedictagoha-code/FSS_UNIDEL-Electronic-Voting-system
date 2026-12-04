-- Faculty administrators are first-class accounts, not student records.
-- Existing student rows and administrator roles remain intact.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS account_type VARCHAR(20) NOT NULL DEFAULT 'student'
    CHECK (account_type IN ('student','faculty_admin')),
  ADD COLUMN IF NOT EXISTS email VARCHAR(254);

ALTER TABLE users ALTER COLUMN matric_number DROP NOT NULL;
ALTER TABLE users ALTER COLUMN phone_e164 DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_ci
  ON users (LOWER(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS faculty_admin_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  full_name VARCHAR(180) NOT NULL,
  title VARCHAR(120) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT faculty_admin_user_type_check
    CHECK (user_id IS NOT NULL)
);

CREATE OR REPLACE FUNCTION enforce_faculty_admin_profile_type()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE account_kind TEXT;
BEGIN
  SELECT account_type INTO account_kind FROM users WHERE id = NEW.user_id;
  IF account_kind IS DISTINCT FROM 'faculty_admin' THEN
    RAISE EXCEPTION 'Faculty administrator profile requires a faculty_admin account';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS faculty_admin_profile_type_guard ON faculty_admin_profiles;
CREATE TRIGGER faculty_admin_profile_type_guard
BEFORE INSERT OR UPDATE ON faculty_admin_profiles
FOR EACH ROW EXECUTE FUNCTION enforce_faculty_admin_profile_type();

-- Student accounts retain their existing required identity fields.
ALTER TABLE users ADD CONSTRAINT users_identity_by_account_type
CHECK (
  (account_type = 'student' AND matric_number IS NOT NULL AND phone_e164 IS NOT NULL)
  OR
  (account_type = 'faculty_admin' AND email IS NOT NULL AND matric_number IS NULL)
);
