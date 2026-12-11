-- PostgreSQL 16+: a role that creates another role receives ADMIN OPTION on it, but not the right
-- to SET ROLE to it. On a managed database (the owner is not a superuser) 001_init therefore saw
-- pg_has_role(..., 'MEMBER') = true, skipped its GRANT, and every `SET LOCAL ROLE docschat_app`
-- failed with "permission denied to set role". Grant SET explicitly when it is missing.
-- No-op for superusers and for the Docker setup, where the init script already granted membership.
DO $$
BEGIN
  IF current_setting('server_version_num')::int >= 160000
     AND NOT pg_has_role(current_user, 'docschat_app', 'SET') THEN
    EXECUTE format('GRANT docschat_app TO %I WITH SET TRUE', current_user);
  END IF;
END
$$;
