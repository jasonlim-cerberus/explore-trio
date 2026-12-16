const params = new URLSearchParams(location.search);
const owner = params.get('access') === 'owner';
const allowedPaths = owner ? ['/dashboard.html'] : ['/workspace.html', '/', '/scores.html'];
const destination = new URL(sessionStorage.getItem('trio-signin-return') || allowedPaths[0], location.origin);
const next = destination.origin === location.origin && allowedPaths.includes(destination.pathname) ? destination.href : allowedPaths[0];
const incoming = new URLSearchParams(location.hash.slice(1)).get('invite');
if (incoming && /^[A-Za-z0-9_-]{43}$/.test(incoming)) sessionStorage.setItem('trio-invitation', incoming);
history.replaceState(null, '', location.pathname + location.search);
const api = '/api/terminal?access=' + (owner ? 'owner' : 'workspace');
const notice = document.getElementById('notice');
function error(message) {
  notice.textContent = message;
  document.getElementById('retry').hidden = false;
}
document.getElementById('retry').onclick = () => location.reload();
async function start() {
  const response = await fetch(api + '&challenge=1', {cache:'no-store'});
  if (!response.ok) throw Error('Sign-in is temporarily unavailable.');
  const {clientId, nonce} = await response.json();
  if (!clientId || !nonce) throw Error('Google sign-in has not been enabled on this site.');
  const script = document.createElement('script');
  script.src = 'https://accounts.google.com/gsi/client';
  await new Promise((resolve,reject) => {
    script.onload = resolve;
    script.onerror = () => reject(Error('Could not load Google sign-in.'));
    document.head.append(script);
  });
  google.accounts.id.initialize({client_id:clientId, nonce, auto_select:false, callback:async ({credential}) => {
    document.getElementById('google-button').replaceChildren();
    notice.textContent = 'Opening your workspace…';
    try {
      const reply = await fetch(api, {method:'POST', headers:{'Content-Type':'application/json'},
        body:JSON.stringify({credential, invitation:sessionStorage.getItem('trio-invitation')})});
      if (!reply.ok) throw Error((await reply.json()).error || 'Sign-in failed.');
      sessionStorage.removeItem('trio-invitation');
      sessionStorage.removeItem('trio-signin-return');
      location.replace(next);
    } catch (e) { error(e.message); }
  }});
  google.accounts.id.renderButton(document.getElementById('google-button'), {type:'standard',theme:'outline',size:'large',text:'continue_with'});
}
start().catch(e => error(e.message));
