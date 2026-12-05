import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {randomBytes, sign} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import https from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {OAuth2Client} from 'google-auth-library';
import WebSocket, {WebSocketServer} from 'ws';

const dir = mkdtempSync(join(tmpdir(),'trio-signin-test-'));
const root = fileURLToPath(new URL('../../', import.meta.url));
const site = 'https://explore-trio.vercel.app';
const actor = {primary:{email:'first@example.test',sub:'100'}, research:{email:'second@example.test',sub:'200'}};
const servers = [];
const clientId = 'test.apps.googleusercontent.com';
let service, endpoint, certs, originalCerts;

function directoryPython(code, payload) {
  return execFileSync('python3',['-c', 'import trio_identity as identity,json,sys\n' +
    'db=identity.connect(sys.argv[1])\nvalue=json.load(sys.stdin)\n' + code, join(dir,'directory')],
    {cwd:root,input:JSON.stringify(payload),encoding:'utf8'}).trim();
}
function certificates(name) {
  const key = join(dir,name + '.key'), cert = join(dir,name + '.pem');
  execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj','/CN='+name,
    '-addext','subjectAltName=DNS:localhost,IP:127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'});
  return {key:readFileSync(key,'utf8'),cert:readFileSync(cert,'utf8')};
}
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function credential(profile, nonce, override={}, key=certs.key) {
  const now = Math.floor(Date.now()/1000);
  const data = encode({alg:'RS256',kid:'test'}) + '.' + encode({aud:clientId,iss:'https://accounts.google.com',
    iat:now-5,exp:now+150,nonce,email_verified:true,email:profile.email,sub:profile.sub,...override});
  return data + '.' + sign('RSA-SHA256',Buffer.from(data),key).toString('base64url');
}
async function origin(name) {
  const tls = certificates(name);
  const tickets = new Map();
  const rooms = new Set(['shared','room-' + (name === 'primary'?'1':'2').repeat(32)]);
  const http = https.createServer({...tls,requestCert:true,rejectUnauthorized:true,ca:[certs.cert]},async(req,res)=>{
    if (req.url === '/trio/identity' && name === 'primary') {
      let body=''; for await(const piece of req) body+=piece;
      const reply = directoryPython('try: print(json.dumps(identity.handle(db,value)))\nexcept identity.Denied: print("null")', JSON.parse(body));
      res.writeHead(reply==='null'?403:200);return res.end(reply);
    }
    if(req.url !== '/cockpit/login') {res.writeHead(404);return res.end();}
    const pair = Buffer.from((req.headers.authorization||'').split(' ')[1]||'','base64').toString();
    if(![name==='primary'?'trio-archive:owner':'','trio-access:'+name].filter(Boolean).includes(pair)) {res.writeHead(401);return res.end();}
    const id=randomBytes(16).toString('hex');
    tickets.set(id,pair.startsWith('trio-archive')?86400:604800);
    res.writeHead(200,{'Set-Cookie':'cockpit='+id+'; Secure'}); res.end();
  });
  const ws = new WebSocketServer({server:http});
  ws.on('connection',(socket,req)=>{
    const ticket=req.headers.cookie?.slice(8);
    const ttl=tickets.get(ticket);
    const control = fields => socket.send('\n'+JSON.stringify(fields));
    control({command:'init',...(ttl?{}:{problem:'no-session'})});
    const channels=new Map();
    socket.on('message', buf=>{
      const [ch,...rest]=String(buf).split('\n');
      if(!ch) {
        const cmd=JSON.parse(rest.join('\n'));
        if(cmd.command==='logout'){tickets.delete(ticket);return socket.close();}
        if(cmd.command==='open'){
          channels.set(cmd.channel,cmd.spawn);
          control({command:'ready',channel:cmd.channel});
          if(cmd.spawn.includes('/opt/trio/app/trio_web.py')){
            socket.send(cmd.channel+'\n'+JSON.stringify({sessions:[...rooms],available:rooms.has(cmd.spawn.at(-1))})+'\n');
          }
        }
      } else if(channels.get(ch)?.includes('/opt/trio/app/trio_session_lease.py')){
        socket.send(ch+'\nheld '+ttl+'\n');
      }
    });
  });
  await new Promise(done=>http.listen(0,'127.0.0.1',done));
  servers.push({http,ws});
  return {origin:'https://'+(name==='primary'?'127.0.0.1':'localhost')+':'+http.address().port,ca:tls.cert,cert:certs.cert,key:certs.key,password:name};
}
before(async()=>{
  certs=certificates('gateway');
  // The real verifier still checks signatures, nonce, issuer and audience against a test issuer key.
  originalCerts=OAuth2Client.prototype.getFederatedSignonCertsAsync;
  OAuth2Client.prototype.getFederatedSignonCertsAsync=async()=>({certs:{test:certs.cert}});
  const primary=await origin('primary'), other=await origin('research');
  Object.assign(process.env,{TRIO_GOOGLE_CLIENT_ID:clientId,TRIO_ORIGIN:primary.origin,TRIO_ORIGIN_CA:primary.ca,
    TRIO_ORIGIN_CLIENT_CERT:primary.cert,TRIO_ORIGIN_CLIENT_KEY:primary.key,TRIO_PRIMARY_PASSWORD:'primary',TRIO_PRIMARY_OWNER_PASSWORD:'owner',
    TRIO_PRIVATE_ORIGINS:JSON.stringify({research:other})});
  for(const [name,user] of Object.entries(actor)){
    user.invitation=directoryPython('print(identity.invite(db,value["email"],value["backend"]))',{email:user.email,backend:name});
  }
  service=(await import('../api/terminal.js')).default;
  await new Promise(done=>service.listen(0,'127.0.0.1',done));
  endpoint='http://127.0.0.1:'+service.address().port+'/api/terminal';
});
after(async()=>{
  OAuth2Client.prototype.getFederatedSignonCertsAsync=originalCerts;
  if(service){service.closeAllConnections();service.close();}
  for(const {http,ws} of servers){for(const c of ws.clients)c.terminate();ws.close();http.closeAllConnections();http.close();}
  rmSync(dir,{recursive:true,force:true});
});
function request(scope, query='', method='GET', cookie='', data) {
  const url=new URL(endpoint);
  url.search='access='+scope+query;
  // node:http preserves Host for this local test of the production canonical-host gate.
  return import('node:http').then(({default:http})=>new Promise((resolve,reject)=>{
    const req=http.request(url,{method,headers:{Host:new URL(site).host,Origin:site,Cookie:cookie,'Content-Type':'application/json'}},res=>{
      let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(text),cookies:res.headers['set-cookie']||[]}));
    });
    req.on('error',reject);req.end(data?JSON.stringify(data):undefined);
  }));
}
async function login(user,scope='workspace', override={}, invitation=user.invitation, signingKey) {
  const challenge=await request(scope,'&challenge=1');
  assert.equal(challenge.status,200);
  const proof=credential(user,challenge.body.nonce,override,signingKey);
  return request(scope,'','POST',challenge.cookies[0].split(';')[0],{credential:proof,invitation});
}
function catalog(cookie,room,view='compare'){
  const ws=new WebSocket(endpoint.replace('http:','ws:')+'?view='+view+'&session='+room,{headers:{Host:new URL(site).host,Origin:site,Cookie:cookie}});
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{reject(Error('No catalog reply')); ws.terminate();},6000);
    ws.on('message',buf=>{
      if(buf.toString().startsWith('{')){clearTimeout(timer);resolve(JSON.parse(buf));ws.close();}
    });
    ws.on('close',code=>{clearTimeout(timer);resolve(code);});
    ws.on('error',reject);
  });
}
test('two invited identities retain separate origins on login, copied room links, reconnect and logout',async()=>{
  const a=await login(actor.primary), b=await login(actor.research);
  assert.equal(a.status,200); assert.equal(b.status,200);
  const ac=a.cookies.at(-1).split(';')[0], bc=b.cookies.at(-1).split(';')[0];
  const first='room-'+'1'.repeat(32), second='room-'+'2'.repeat(32);
  assert.deepEqual((await catalog(ac,first)).sessions,['shared',first]);
  assert.deepEqual((await catalog(bc,second)).sessions,['shared',second]);
  assert.equal((await catalog(bc,first)).available,false);
  assert.equal((await catalog(ac,second)).available,false);
  assert.equal((await request('workspace','','GET',bc)).body.session,true);
  assert.equal((await login(actor.research,'owner')).status,403);
  assert.equal(await catalog(bc.replace('-workspace=','-owner='),'shared','dashboard'),4401);
  assert.equal((await login(actor.primary,'owner')).status,200);
  assert.equal((await request('workspace','','DELETE',bc)).status,200);
  assert.equal(await catalog(bc,second),4401);
  assert.equal((await request('workspace','','GET',ac)).body.session,true);
});
test('invalid Google proofs, uninvited accounts, and passwords fail in Google mode',async()=>{
  for(const bad of [{aud:'other'},{exp:1},{iss:'other'},{email_verified:false},{nonce:'wrong'}]){
    assert.equal((await login(actor.primary,'workspace',bad)).status,401);
  }
  assert.equal((await login(actor.primary,'workspace',{},null,certificates('unknown').key)).status,401);
  assert.equal((await login({...actor.primary,email:'unknown@example.test'})).status,403);
  assert.equal((await login({...actor.primary,sub:'reassigned-subject'})).status,403);
  assert.equal((await request('workspace','','POST','',{password:'primary'})).status,401);
  assert.equal((await request('workspace','','GET','__Host-trio=legacy')).body.session,false);
});
