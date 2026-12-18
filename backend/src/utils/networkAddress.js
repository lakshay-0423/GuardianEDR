const { isIP } = require('node:net');

// Validate before using WHATWG serialization, which otherwise accepts IPv4 aliases.
const canonicalAddress = (value) => {
  if (typeof value !== 'string' || value.length > 64 || !isIP(value)) return null;
  const [address, scope] = value.split('%');
  if (scope !== undefined && (!/^[0-9]{1,10}$/.test(scope) || Number(scope) > 4294967295)) return null;
  if (isIP(address) === 4) return address;
  const host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  return scope === undefined ? host : `${host}%${Number(scope)}`;
};

const addressEquals = (observed, expected) => {
  const normalized = canonicalAddress(observed);
  return normalized !== null && normalized === canonicalAddress(expected);
};

module.exports = { canonicalAddress, addressEquals };
