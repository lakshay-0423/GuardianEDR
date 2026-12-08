const { createHash, randomBytes } = require('node:crypto');

const tokenPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const generateEnrollmentToken = () => randomBytes(32).toString('base64url');
const digestEnrollmentToken = (token) => createHash('sha256').update(token).digest('hex');

module.exports = { digestEnrollmentToken, generateEnrollmentToken, tokenPattern };
