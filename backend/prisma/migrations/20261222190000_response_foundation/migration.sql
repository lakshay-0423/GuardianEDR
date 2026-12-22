-- CreateEnum
CREATE TYPE "ResponseState" AS ENUM ('CREATED', 'AWAITING_AUTHORIZATION', 'AUTHORIZED', 'AVAILABLE', 'ACKNOWLEDGED', 'STARTED', 'UNKNOWN', 'SUCCEEDED', 'FAILED', 'REJECTED', 'EXPIRED', 'CANCELED');

-- CreateEnum
CREATE TYPE "ResponseAction" AS ENUM ('DIAGNOSTICS');

-- CreateTable
CREATE TABLE "ResponseRequest" (
    "id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "endpointId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "action" "ResponseAction" NOT NULL,
    "schemaVersion" INTEGER NOT NULL,
    "parameters" JSONB NOT NULL,
    "fingerprint" VARCHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "state" "ResponseState" NOT NULL DEFAULT 'CREATED',
    "revision" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ResponseRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResponseAuthorization" (
    "id" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "authorizedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ResponseAuthorization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResponseCommand" (
    "id" UUID NOT NULL,
    "authorizationId" UUID NOT NULL,
    "issuedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ResponseCommand_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResponseExecutionAttempt" (
    "id" UUID NOT NULL,
    "commandId" UUID NOT NULL,
    "acknowledgedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResponseExecutionAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResponseResult" (
    "id" UUID NOT NULL,
    "attemptId" UUID NOT NULL,
    "outcome" "ResponseState" NOT NULL,
    "verified" BOOLEAN NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResponseResult_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResponseActivity" (
    "id" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "state" "ResponseState" NOT NULL,
    "recordedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ResponseActivity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ResponseRequest_endpointId_state_idx" ON "ResponseRequest"("endpointId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseRequest_ownerId_actorId_requestId_key" ON "ResponseRequest"("ownerId", "actorId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseRequest_id_actorId_key" ON "ResponseRequest"("id", "actorId");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseAuthorization_requestId_key" ON "ResponseAuthorization"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseAuthorization_requestId_actorId_key" ON "ResponseAuthorization"("requestId", "actorId");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseCommand_authorizationId_key" ON "ResponseCommand"("authorizationId");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseExecutionAttempt_commandId_key" ON "ResponseExecutionAttempt"("commandId");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseResult_attemptId_outcome_key" ON "ResponseResult"("attemptId", "outcome");

-- CreateIndex
CREATE UNIQUE INDEX "ResponseActivity_requestId_revision_key" ON "ResponseActivity"("requestId", "revision");

-- AddForeignKey
ALTER TABLE "ResponseRequest" ADD CONSTRAINT "ResponseRequest_endpointId_ownerId_fkey" FOREIGN KEY ("endpointId", "ownerId") REFERENCES "Endpoint"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ResponseAuthorization" ADD CONSTRAINT "ResponseAuthorization_requestId_actorId_fkey" FOREIGN KEY ("requestId", "actorId") REFERENCES "ResponseRequest"("id", "actorId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ResponseCommand" ADD CONSTRAINT "ResponseCommand_authorizationId_fkey" FOREIGN KEY ("authorizationId") REFERENCES "ResponseAuthorization"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ResponseExecutionAttempt" ADD CONSTRAINT "ResponseExecutionAttempt_commandId_fkey" FOREIGN KEY ("commandId") REFERENCES "ResponseCommand"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ResponseResult" ADD CONSTRAINT "ResponseResult_attemptId_fkey" FOREIGN KEY ("attemptId") REFERENCES "ResponseExecutionAttempt"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ResponseActivity" ADD CONSTRAINT "ResponseActivity_requestId_actorId_fkey" FOREIGN KEY ("requestId", "actorId") REFERENCES "ResponseRequest"("id", "actorId") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "ResponseRequest" ADD CONSTRAINT response_intent CHECK (
  "ownerId" = "actorId" AND "schemaVersion" = 1 AND action = 'DIAGNOSTICS'
  AND parameters = '{"profile":"HEALTH"}'::jsonb
  AND "expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + interval '10 minutes'
);
ALTER TABLE "ResponseResult" ADD CONSTRAINT response_outcome CHECK (
  outcome IN ('SUCCEEDED','FAILED','UNKNOWN') AND verified = (outcome <> 'UNKNOWN')
);
CREATE UNIQUE INDEX response_active_endpoint ON "ResponseRequest" ("endpointId")
  WHERE state IN ('AVAILABLE','ACKNOWLEDGED','STARTED','UNKNOWN');

CREATE FUNCTION response_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deadline timestamptz;
  allowed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'CREATED' OR NEW.revision <> 0 THEN RAISE EXCEPTION 'invalid initial state'; END IF;
    NEW."createdAt" := clock_timestamp();
    NEW.fingerprint := encode(sha256(convert_to(jsonb_build_array(NEW."ownerId", NEW."actorId",
      NEW."endpointId", NEW."requestId", NEW.action, NEW."schemaVersion", NEW.parameters,
      extract(epoch FROM NEW."expiresAt"))::text, 'UTF8')), 'hex');
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'state' - 'revision') <> (to_jsonb(OLD) - 'state' - 'revision')
     OR NEW.revision <> OLD.revision + 1 THEN RAISE EXCEPTION 'immutable intent or stale revision'; END IF;

  SELECT least(OLD."expiresAt", a."expiresAt", c."expiresAt") INTO deadline
    FROM "ResponseAuthorization" a LEFT JOIN "ResponseCommand" c ON c."authorizationId" = a.id
    WHERE a."requestId" = OLD.id;
  deadline := coalesce(deadline, OLD."expiresAt");
  IF OLD.state IN ('CREATED','AWAITING_AUTHORIZATION','AUTHORIZED','AVAILABLE','ACKNOWLEDGED') THEN
    IF NEW.state = 'EXPIRED' THEN
      IF deadline > clock_timestamp() THEN RAISE EXCEPTION 'still valid'; END IF;
      RETURN NEW;
    END IF;
    IF deadline <= clock_timestamp() THEN RAISE EXCEPTION 'expired'; END IF;
    IF NEW.state IN ('CANCELED','REJECTED') THEN RETURN NEW; END IF;
  END IF;
  allowed := CASE OLD.state
    WHEN 'CREATED' THEN NEW.state = 'AWAITING_AUTHORIZATION'
    WHEN 'AWAITING_AUTHORIZATION' THEN NEW.state = 'AUTHORIZED' AND EXISTS
      (SELECT FROM "ResponseAuthorization" WHERE "requestId" = OLD.id)
    WHEN 'AUTHORIZED' THEN NEW.state = 'AVAILABLE' AND EXISTS
      (SELECT FROM "ResponseCommand" c JOIN "ResponseAuthorization" a ON c."authorizationId" = a.id WHERE a."requestId" = OLD.id)
    WHEN 'AVAILABLE' THEN NEW.state = 'ACKNOWLEDGED' AND EXISTS
      (SELECT FROM "ResponseExecutionAttempt" e JOIN "ResponseCommand" c ON c.id = e."commandId"
       JOIN "ResponseAuthorization" a ON a.id = c."authorizationId" WHERE a."requestId" = OLD.id)
    WHEN 'ACKNOWLEDGED' THEN NEW.state = 'STARTED'
    WHEN 'STARTED' THEN NEW.state IN ('UNKNOWN','SUCCEEDED','FAILED')
    WHEN 'UNKNOWN' THEN NEW.state IN ('SUCCEEDED','FAILED')
    ELSE false END;
  IF NOT allowed OR (NEW.state IN ('UNKNOWN','SUCCEEDED','FAILED') AND NOT EXISTS (
    SELECT FROM "ResponseResult" r JOIN "ResponseExecutionAttempt" e ON e.id = r."attemptId"
    JOIN "ResponseCommand" c ON c.id = e."commandId" JOIN "ResponseAuthorization" a ON a.id = c."authorizationId"
    WHERE a."requestId" = OLD.id AND r.outcome = NEW.state
  )) THEN RAISE EXCEPTION 'invalid response transition'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER response_guard BEFORE INSERT OR UPDATE ON "ResponseRequest"
  FOR EACH ROW EXECUTE FUNCTION response_guard();

CREATE FUNCTION response_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target uuid;
  next_state "ResponseState";
  deadline timestamptz;
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'ResponseRequest' THEN
      INSERT INTO "ResponseActivity" (id,"requestId","actorId",revision,state,"recordedAt")
        VALUES (gen_random_uuid(),NEW.id,NEW."actorId",NEW.revision,NEW.state,clock_timestamp());
      RETURN NEW;
    WHEN 'ResponseAuthorization' THEN
      target := NEW."requestId";
      SELECT "expiresAt" INTO deadline FROM "ResponseRequest" WHERE id = target;
      next_state := 'AUTHORIZED';
    WHEN 'ResponseCommand' THEN
      SELECT "requestId","expiresAt" INTO target,deadline FROM "ResponseAuthorization" WHERE id = NEW."authorizationId";
      next_state := 'AVAILABLE';
    WHEN 'ResponseExecutionAttempt' THEN
      SELECT a."requestId" INTO target FROM "ResponseCommand" c JOIN "ResponseAuthorization" a
        ON a.id = c."authorizationId" WHERE c.id = NEW."commandId";
      next_state := 'ACKNOWLEDGED';
    WHEN 'ResponseResult' THEN
      SELECT a."requestId" INTO target FROM "ResponseExecutionAttempt" e JOIN "ResponseCommand" c
        ON c.id = e."commandId" JOIN "ResponseAuthorization" a ON a.id = c."authorizationId" WHERE e.id = NEW."attemptId";
      next_state := NEW.outcome;
  END CASE;
  IF deadline IS NOT NULL THEN
    IF NEW."expiresAt" > deadline OR NEW."expiresAt" <= clock_timestamp() THEN RAISE EXCEPTION 'invalid deadline'; END IF;
  END IF;
  UPDATE "ResponseRequest" SET state = next_state, revision = revision + 1 WHERE id = target;
  IF NOT FOUND THEN RAISE EXCEPTION 'missing response parent'; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION response_stamp() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_TABLE_NAME
    WHEN 'ResponseAuthorization' THEN NEW."authorizedAt" := clock_timestamp();
    WHEN 'ResponseCommand' THEN NEW."issuedAt" := clock_timestamp();
    WHEN 'ResponseExecutionAttempt' THEN NEW."acknowledgedAt" := clock_timestamp();
    WHEN 'ResponseResult' THEN NEW."recordedAt" := clock_timestamp();
    WHEN 'ResponseActivity' THEN
      IF pg_trigger_depth() < 2 THEN RAISE EXCEPTION 'system activity only'; END IF;
  END CASE;
  RETURN NEW;
END $$;

CREATE FUNCTION response_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable response history';
END $$;

DO $$
DECLARE
  tab text;
BEGIN
  FOREACH tab IN ARRAY ARRAY['ResponseRequest','ResponseAuthorization','ResponseCommand',
    'ResponseExecutionAttempt','ResponseResult','ResponseActivity'] LOOP
    EXECUTE format('CREATE TRIGGER protect_history BEFORE DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION response_immutable()', tab);
    IF tab <> 'ResponseRequest' THEN
      EXECUTE format('CREATE TRIGGER protect_update BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION response_immutable()', tab);
      EXECUTE format('CREATE TRIGGER server_stamp BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION response_stamp()', tab);
    END IF;
    IF tab <> 'ResponseActivity' THEN
      EXECUTE format('CREATE TRIGGER record_response AFTER INSERT %s ON %I FOR EACH ROW EXECUTE FUNCTION response_record()',
        CASE WHEN tab = 'ResponseRequest' THEN 'OR UPDATE' ELSE '' END, tab);
    END IF;
  END LOOP;
END $$;
