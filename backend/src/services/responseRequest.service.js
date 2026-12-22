const { request, id } = require('../validations/response.validation');
const HttpError = require('../utils/httpError');

// Internal persistence only. The caller supplies a trusted session principal.
const recordRequest = async (db, principal, input) => {
  const actorId = id.parse(principal);
  const intent = request.parse(input);
  const key = { ownerId: actorId, actorId, requestId: intent.requestId };
  return db.$transaction(async (tx) => {
    const owned = await tx.endpoint.findFirst({ where: { id: intent.endpointId, ownerId: actorId }, select: { id: true } });
    if (!owned) throw new HttpError(404, 'Endpoint not found');
    const read = () => tx.responseRequest.findUnique({ where: { ownerId_actorId_requestId: key } });
    let row = await read();
    if (!row) {
      await tx.responseRequest.createMany({ data: [{ ...intent, ...key, fingerprint: '' }], skipDuplicates: true });
      row = await read();
    }
    if (!row || row.endpointId !== intent.endpointId || row.action !== intent.action
      || row.schemaVersion !== intent.schemaVersion || row.parameters.profile !== intent.parameters.profile
      || +row.expiresAt !== +intent.expiresAt) throw new HttpError(409, 'Request identity conflict');
    return row;
  });
};

module.exports = { recordRequest };
