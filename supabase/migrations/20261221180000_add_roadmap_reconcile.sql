-- The guard now admits a write which is the same age as the row, where it used to demand a strictly newer one. A row can be wrong
-- without being old: the name of a project or a status is copied onto each issue, so renaming one can change what the row should
-- say without the issue itself counting as updated. The reconcile could see that drift, and never repair it. An older
-- delivery is still refused. One of the same age is not, so a retry sent before such a rename can bring the old name back, until
-- the next reconcile repairs it.
-- NOTE: replacing a function keeps its grants, so this stays callable by `service_role` alone.
CREATE OR REPLACE FUNCTION sync_roadmap_issue(
  p_linear_id uuid,
  p_identifier varchar,
  p_title varchar,
  p_state_name varchar,
  p_state_type varchar,
  p_project_name varchar,
  p_created_at timestamptz,
  p_updated_at timestamptz,
  p_completed_at timestamptz
)
RETURNS void
LANGUAGE sql
AS $$
INSERT INTO roadmap_issue (
  linear_id, identifier, title, state_name, state_type, project_name, created_at, updated_at, completed_at
)
VALUES (
  p_linear_id, p_identifier, p_title, p_state_name, p_state_type, p_project_name, p_created_at, p_updated_at, p_completed_at
)
ON CONFLICT (linear_id) DO UPDATE
SET
  identifier = excluded.identifier,
  title = excluded.title,
  state_name = excluded.state_name,
  state_type = excluded.state_type,
  project_name = excluded.project_name,
  created_at = excluded.created_at,
  updated_at = excluded.updated_at,
  completed_at = excluded.completed_at
WHERE excluded.updated_at >= roadmap_issue.updated_at;
$$;

-- Repairs whatever the webhook missed, once a day. The url of the project and its secret key are read out of the vault, since
-- neither belongs in a migration. Where either is absent, which includes every local database, the join matches no row, and no
-- request is made. The timeout is spelled out because a run outlasts the default of `pg_net`.
SELECT cron.schedule(
    'Reconcile roadmap',
    '30 0 * * *',
    $$
        SELECT net.http_post(
            url := project_url.decrypted_secret || '/functions/v1/roadmap/reconcile',
            headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', secret_key.decrypted_secret),
            timeout_milliseconds := 60000
        )
        FROM vault.decrypted_secrets AS project_url
        CROSS JOIN vault.decrypted_secrets AS secret_key
        WHERE project_url.name = 'project_url' AND secret_key.name = 'secret_key'
    $$
);
