const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, generateKeyPairSync, createHash } = require('node:crypto');
const { fork, spawn } = require('node:child_process');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const { openFixtures, prismaMigrate } = require('./disposableDatabase');
const { configureFixture } = require('./httpFixture');
const pair = () => generateKeyPairSync('ec',{ namedCurve:'prime256v1' });
const pem = key => key.publicKey.export({ type:'spki',format:'pem' });

test('scoped ES256 delivery survives lost response and restart, renews and acknowledges without starting', async t => {
  const [url] = await openFixtures(['GUARDIAN_BROWSER_TEST_DATABASE_URL']);
  prismaMigrate('deploy',url);
  configureFixture(url);
  const db = require('../src/config/prisma');
  const { issue } = require('../scripts/signHealth.cjs');
  let child, base;
  async function restart() {
    if (child) { child.kill(); await once(child,'exit'); }
    child = fork(require.resolve('./responseServer.fixture.cjs'),[],{ silent:true });
    child.stdout.resume();
    child.stderr.resume();
    [base] = await once(child,'message');
  }
  t.after(async () => { child?.kill(); await db.$disconnect(); });
  await restart();
  async function api(path,body,token,headers={},status=200,method='POST') {
    const res = await fetch(base+'/api/'+path,{ method, headers:{ 'content-type':'application/json',
      ...(token ? { authorization:'Bearer '+token } : {}), ...headers },body:JSON.stringify(body) });
    assert.equal(res.status,status,path+' HTTP '+res.status);
    const result = await res.json();
    return result.data ?? result;
  }
  async function enroll() {
    const password = 'Fixture7'+randomUUID();
    const { tokens } = await api('auth/register',{ email:randomUUID()+'@example.test',password },null,{},201);
    const { token } = await api('enrollment-tokens',{},tokens.accessToken,{},201);
    const c = await api('agent/register',{ hostname:'health-fixture',operatingSystem:'Windows',deviceUuid:randomUUID(),
      architecture:'X64',username:'fixture',agentVersion:'1' },null,{ 'x-enrollment-token':token },201);
    const device = pair();
    await db.$executeRaw`INSERT INTO response_device(agent,pem) VALUES (${c.credentialSessionId}::uuid,${pem(device)})`;
    return { c,device,password,access:tokens.accessToken };
  }
  const a = await enroll(), b = await enroll();
  const { c,device,password,access } = a;
  const root = 'response/'+c.endpointId+'/';
  await require('./responseOperator.fixture').provision(db,c.endpointId);
  const { generation } = await api(root+'capabilities',undefined,access,{},200,'GET');
  const configure = (revision,enabled) => api(root+'configuration',{ generation,revision,enabled },access,{},200,'PUT');
  await configure(0,true);
  const signer = pair();
  async function trust(kid,key,seconds) {
    await db.$executeRaw`INSERT INTO response_signer VALUES
      (${kid},${pem(key)},now()-interval '1 minute',now()+make_interval(secs=>${seconds}::double precision),false)`;
  }
  await trust('one',signer,600);
  async function approve() {
    const row = await api(root+'requests',{ requestId:randomUUID(),action:'DIAGNOSTICS',schemaVersion:1,
      parameters:{ profile:'HEALTH' } },access);
    await api(root+'requests/'+row.id+'/confirm',{ fingerprint:row.fingerprint,revision:1,password },access);
    return row.id;
  }
  const state = id => db.responseRequest.findUniqueOrThrow({ where:{ id } });
  const cancel = async id => api(root+'requests/'+id+'/cancel',{ revision:(await state(id)).revision },access);
  const poll = (who,status=200,headers={},key=who.device) => api('agent/response',{ ack:'',
    proof:jwt.sign({ aud:'guardian.response.v1',sid:who.c.credentialSessionId,ack:'',ms:Date.now(),
      token:createHash('sha256').update(who.c.agentToken).digest('hex') },key.privateKey,{ algorithm:'ES256' }) },
    who.c.agentToken,headers,status);
  const id = await approve();
  await assert.rejects(issue(id,'missing',signer.privateKey));
  await assert.rejects(issue(id,'one',pair().privateKey));
  const command = await issue(id,'one',signer.privateKey);
  assert.equal((await poll(b)).command,null);
  await poll(a,403,{},b.device);
  await assert.rejects(poll(a,200,{ 'x-fixture-loss':'1' }),/fetch failed/);
  assert.equal((await state(id)).state,'AVAILABLE');
  await restart();
  const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
  await pause(5100);
  const { compact } = (await db.$queryRaw`SELECT compact FROM response_envelope WHERE command=${command}::uuid`)[0];
  assert.ok((await poll(a)).command===compact);
  await poll(a,429);
  await pause(5100);
  const agent = spawn('dotnet',['../agent.tests/bin/Debug/net8.0-windows/Guardian.Agent.EnrollmentTests.dll','--response-fixture'],
    { windowsHide:true, timeout:20000 });
  agent.stderr.resume();
  agent.stdin.end(JSON.stringify({ base,credentials:c,compact,device:device.privateKey.export({ type:'pkcs8',format:'pem' }),
    pin:{ Kid:'one',Pem:pem(signer),From:1,Until:Math.floor(Date.now()/1000)+600,Revoked:false,
      EndpointId:c.endpointId,SessionId:c.credentialSessionId,HealthEnabled:true } })+'\n');
  assert.equal((await once(agent,'exit'))[0],0);
  assert.equal((await state(id)).state,'ACKNOWLEDGED');
  assert.equal(await db.responseExecutionAttempt.count(),1);
  assert.equal((await db.$queryRaw`SELECT count(*)::int n FROM response_offer`)[0].n,3);
  await cancel(id);
  await pause(5100);
  assert.equal((await poll(a)).command,null);
  const next = await approve();
  await configure(1,false);
  await assert.rejects(issue(next,'one',signer.privateKey));
  await configure(2,true);
  await assert.rejects(issue(next,'one',signer.privateKey));
  const rotated = pair();
  const late = await approve();
  await trust('two',rotated,3);
  await issue(late,'two',rotated.privateKey);
  await pause(5200);
  assert.equal((await poll(a)).command,null);
  const last = await approve();
  await issue(last,'one',signer.privateKey);
  assert.equal((await state(late)).state,'EXPIRED');
  await db.$executeRaw`UPDATE response_signer SET revoked=true WHERE kid='one'`;
  await pause(5100);
  await poll(a,403);
  await cancel(last);
  const disabled = await approve();
  const pairForDisable = pair();
  await trust('three',pairForDisable,600);
  await issue(disabled,'three',pairForDisable.privateKey);
  await configure(3,false);
  await pause(5100);
  await poll(a,403);
  await db.agentSession.update({ where:{ id:c.credentialSessionId },data:{ revokedAt:new Date() } });
  await poll(a,401);
});
