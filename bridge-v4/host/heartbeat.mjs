import { readFileSync } from 'node:fs';
import { createSign } from 'node:crypto';

const sheet = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(process.env.TALOS_SHEET_ID || '') + '/values/';
const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');

async function tokenFor(key) {
  const now = Math.floor(Date.now()/1000);
  const url = 'https://oauth2.googleapis.com/token';
  const claims = {iss:key.client_email, scope:'https://www.googleapis.com/auth/spreadsheets', aud:url, iat:now, exp:now+3600};
  const body = encode({alg:'RS256',typ:'JWT'}) + '.' + encode(claims);
  const signature = createSign('RSA-SHA256').update(body).sign(key.private_key,'base64url');
  const response = await fetch(url,{method:'POST',signal:AbortSignal.timeout(10000),
    body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion:body+'.'+signature})});
  if (!response.ok) throw Error('AUTH_'+response.status);
  return (await response.json()).access_token;
}

export async function publishHeartbeat(userId, token, request=fetch, now=Date.now()) {
  const headers = {Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const users = await request(sheet+'Users!A2:A',{headers,signal:AbortSignal.timeout(10000)});
  if (!users.ok) throw Error('USERS_'+users.status);
  const rows = (await users.json()).values || [];
  const matches = rows.flatMap(([id],i)=>id===userId ? [i+2] : []);
  if (!userId || matches.length!==1) throw Error('USER_MISSING_OR_DUPLICATE');
  // TALOS uses Asia/Jakarta (UTC+7). Store a numeric Sheets datetime.
  const stamp = 25569 + now/86400000 + 7/24;
  const result = await request(sheet+'Users!G'+matches[0]+'?valueInputOption=RAW',{
    method:'PUT',headers,signal:AbortSignal.timeout(10000),body:JSON.stringify({values:[[stamp]]})});
  if (!result.ok || (await result.json()).updatedCells!==1) throw Error('WRITE_'+result.status);
}

export async function publishProjectStatus(
  { userId, projectId, status },
  token,
  request = fetch,
  now = Date.now()
) {
  if (!status) return { skipped: true, reason: 'NO_OBSERVED_STATUS' };
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };

  const projects = await request(sheet + 'Projects!A2:L', { headers, signal: AbortSignal.timeout(10000) });
  if (!projects.ok) throw Error('PROJECTS_' + projects.status);
  const projectRows = (await projects.json()).values || [];
  const matches = projectRows.flatMap((row, i) =>
    row[0] === userId && row[1] === projectId ? [{ rowNum: i + 2, row }] : []
  );
  if (!userId || !projectId || matches.length !== 1) throw Error('PROJECT_MISSING_OR_DUPLICATE');

  const stamp = 25569 + now / 86400000 + 7 / 24;
  const { rowNum: projRow, row } = matches[0];
  const nextStatus = String(status);
  const prevStatus = String(row[9] ?? '');
  const statusChanged = nextStatus !== prevStatus;

  if (statusChanged) {
    const projRes = await request(sheet + `Projects!J${projRow}:L${projRow}?valueInputOption=RAW`, {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ values: [[nextStatus, stamp, stamp]] }),
    });
    if (!projRes.ok || (await projRes.json()).updatedCells !== 3) throw Error('WRITE_PROJECT_' + projRes.status);
  } else {
    const projRes = await request(sheet + `Projects!L${projRow}?valueInputOption=RAW`, {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ values: [[stamp]] }),
    });
    if (!projRes.ok || (await projRes.json()).updatedCells !== 1) throw Error('WRITE_PROJECT_' + projRes.status);
  }

  return { ok: true, projectRow: projRow, status: nextStatus, statusChanged, stamp };
}

export function startHeartbeat(userId, getProjectStatuses = null) {
  const file = process.env.TALOS_GOOGLE_KEY;
  if (!file || !userId || !/^[a-zA-Z0-9_-]+$/.test(process.env.TALOS_SHEET_ID || '')) {
    console.warn('TALOS_MONITORING_DISABLED: check TALOS_SHEET_ID and TALOS_GOOGLE_KEY');
    return () => {};
  }
  let token, refreshAt=0, busy=false;
  async function tick() {
    if (busy) return;
    busy=true;
    try {
      if (Date.now()>=refreshAt) {
        token=await tokenFor(JSON.parse(readFileSync(file,'utf8')));
        refreshAt=Date.now()+3000000;
      }
      await publishHeartbeat(userId,token);
      if (typeof getProjectStatuses === 'function') {
        const statuses = await getProjectStatuses();
        if (Array.isArray(statuses)) {
          for (const item of statuses) {
            if (item?.projectId && item?.status) {
              await publishProjectStatus({ userId: item.userId || userId, projectId: item.projectId, status: item.status }, token);
            }
          }
        }
      }
    } catch (error) {
      console.error('TALOS_HEARTBEAT',/^(AUTH_|USERS_|PROJECTS_|WRITE_|USER_MISSING|PROJECT_MISSING)/.test(error.message)?error.message:'CHECK_KEY_OR_NETWORK');
    } finally { busy=false; }
  }
  void tick();
  const timer=setInterval(tick,60000);
  return ()=>clearInterval(timer);
}
