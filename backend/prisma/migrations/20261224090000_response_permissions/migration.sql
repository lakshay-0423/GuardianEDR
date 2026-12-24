-- Deployment-only attestations. Revoke by deleting, reissue with a fresh UUID.
CREATE TABLE response_grant (
  endpoint uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  generation uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  agent uuid NOT NULL REFERENCES "AgentSession"(id),
  permission text NOT NULL CHECK (permission='response.diagnose'),
  advertised_action text NOT NULL CHECK (advertised_action='DIAGNOSTICS'),
  advertised_version int NOT NULL CHECK (advertised_version=1),
  local_health_enabled boolean NOT NULL,
  valid_until timestamptz NOT NULL,
  FOREIGN KEY(endpoint,owner_id) REFERENCES "Endpoint"(id,"ownerId")
);
CREATE TRIGGER grant_replace BEFORE UPDATE ON response_grant FOR EACH ROW EXECUTE FUNCTION response_immutable();
CREATE TABLE response_opt_in (
  generation uuid NOT NULL, revision int NOT NULL CHECK(revision>0),
  actor uuid NOT NULL REFERENCES "User"(id), endpoint uuid NOT NULL,
  enabled boolean NOT NULL, recorded timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(generation,revision),
  FOREIGN KEY(endpoint,actor) REFERENCES "Endpoint"(id,"ownerId")
);
CREATE TABLE response_binding (
  request uuid PRIMARY KEY REFERENCES "ResponseRequest"(id),
  generation uuid NOT NULL, revision int NOT NULL, session_id uuid NOT NULL,
  FOREIGN KEY(generation,revision) REFERENCES response_opt_in(generation,revision)
);
CREATE TRIGGER opt_in_history BEFORE UPDATE OR DELETE OR TRUNCATE ON response_opt_in FOR EACH STATEMENT EXECUTE FUNCTION response_immutable();
CREATE TRIGGER binding_history BEFORE UPDATE OR DELETE OR TRUNCATE ON response_binding FOR EACH STATEMENT EXECUTE FUNCTION response_immutable();
CREATE TABLE response_rate (
  actor uuid REFERENCES "User"(id) ON DELETE CASCADE,
  bucket text CHECK(bucket IN ('read','write','proof')),
  window_start timestamptz NOT NULL, hits int NOT NULL, PRIMARY KEY(actor,bucket)
);
CREATE INDEX response_history ON "ResponseRequest" ("ownerId","endpointId","createdAt" DESC,id DESC);
