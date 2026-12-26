const { loopbackServer } = require('./httpFixture');
const app = require('../src/app');
let lose = true;
loopbackServer((req,res) => {
  if (req.url === '/api/agent/response' && req.headers['x-fixture-loss'] && lose) {
    lose = false;
    res.end = () => req.socket.destroy();
  }
  app(req,res);
}).then(({base}) => process.send(base));
