DELETE FROM "user";
INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, role) VALUES
  ('seed-user-a', 'Seed A', 'a@example.com', 1, 0, 0, 'admin'),
  ('seed-user-b', 'Seed B', 'b@example.com', 1, 0, 0, 'user');
