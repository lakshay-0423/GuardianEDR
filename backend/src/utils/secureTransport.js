const { BlockList, isIP } = require('node:net');
const env = require('../config/env');

const addressType = (address) => isIP(address) === 6 ? 'ipv6' : 'ipv4';
const trustedProxy = new BlockList();
if (env.ENROLLMENT_TRUSTED_PROXY_IP) {
  trustedProxy.addAddress(env.ENROLLMENT_TRUSTED_PROXY_IP, addressType(env.ENROLLMENT_TRUSTED_PROXY_IP));
}
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);
loopback.addAddress('::1', 'ipv6');
const containsAddress = (list, address) => Boolean(address && list.check(address, addressType(address)));

const hasSecureTransport = ({ socket, headers }) => {
  const forwardedProtocol = headers['x-forwarded-proto'];
  return Boolean(socket.encrypted)
    || (containsAddress(trustedProxy, socket.remoteAddress) && forwardedProtocol === 'https')
    || (env.NODE_ENV !== 'production'
      && env.ENROLLMENT_ALLOW_LOOPBACK_HTTP
      && containsAddress(loopback, socket.remoteAddress)
      && containsAddress(loopback, socket.localAddress)
      && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(headers.host ?? '')
      && !forwardedProtocol && !headers['x-forwarded-for'] && !headers.forwarded);
};

module.exports = hasSecureTransport;
