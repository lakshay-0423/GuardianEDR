CREATE TABLE response_signer (
  kid text PRIMARY KEY CHECK(kid ~ '^[a-zA-Z0-9_-]{1,48}$'),
  pem text NOT NULL CHECK(length(pem) BETWEEN 80 AND 512),
  valid_from timestamptz NOT NULL, valid_until timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT false, CHECK(valid_until>valid_from)
);
CREATE TABLE response_device (
  agent uuid PRIMARY KEY REFERENCES "AgentSession"(id),
  pem text UNIQUE NOT NULL CHECK(length(pem) BETWEEN 80 AND 512),
  last_proof bigint NOT NULL DEFAULT 0,
  next_poll timestamptz, next_ack timestamptz
);
CREATE TABLE response_envelope (
  command uuid PRIMARY KEY REFERENCES "ResponseCommand"(id),
  kid text NOT NULL REFERENCES response_signer(kid),
  compact varchar(3072) NOT NULL
);
CREATE TRIGGER sealed BEFORE UPDATE OR DELETE OR TRUNCATE ON response_envelope
  FOR EACH STATEMENT EXECUTE FUNCTION response_immutable();
CREATE TABLE response_offer (
  command uuid REFERENCES response_envelope(command),
  offered timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(command,offered)
);
CREATE TRIGGER offer_history BEFORE UPDATE OR DELETE OR TRUNCATE ON response_offer
  FOR EACH STATEMENT EXECUTE FUNCTION response_immutable();
