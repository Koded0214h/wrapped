import http from 'node:http'
import { gunzipSync } from 'node:zlib'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { planWithOpenAI, setAiHooks } from './ai.mjs'
import { createBachsService, isPaid } from './services/bachs.mjs'
import { handleStats } from './stats.mjs'

const port = Number(process.env.PORT || 8787)
// Refuse to start on a typo: falling back to mock would hand out paid features for nothing.
if (process.env.VITE_PAYMENT_MODE && !['free','mock','bachs'].includes(process.env.VITE_PAYMENT_MODE)) throw new Error(`VITE_PAYMENT_MODE must be free, mock or bachs (got "${process.env.VITE_PAYMENT_MODE}")`)
const paymentMode = process.env.VITE_PAYMENT_MODE || 'mock'
const bachs = createBachsService()
const returnUrl = process.env.PAYMENT_RETURN_URL || 'https://chat-wrapped.kodedlabs.com/'
const dbPath = resolve(process.env.DATABASE_PATH || './data/chat-wrapped.sqlite')
mkdirSync(dirname(dbPath), { recursive: true })
const db = new DatabaseSync(dbPath)
db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts TEXT, session_id TEXT, name TEXT, props TEXT, app_version TEXT, device TEXT, os TEXT, browser TEXT);
  CREATE TABLE IF NOT EXISTS errors(id INTEGER PRIMARY KEY, ts TEXT, session_id TEXT, code TEXT, message_short TEXT, stack_hash TEXT, step TEXT, app_version TEXT, count INTEGER DEFAULT 1);
  CREATE TABLE IF NOT EXISTS parse_runs(id INTEGER PRIMARY KEY, ts TEXT, session_id TEXT, format TEXT, clock TEXT, date_order TEXT, message_count INTEGER, member_count INTEGER, parse_ms INTEGER, file_kb INTEGER, skipped_pct REAL, unknown_pct REAL, language_hint TEXT, error_code TEXT);
  CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, ts TEXT, reference TEXT UNIQUE, provider TEXT, channel TEXT, amount INTEGER, currency TEXT, status TEXT, email_hash TEXT, session_id TEXT);
  CREATE TABLE IF NOT EXISTS payment_log(id INTEGER PRIMARY KEY, ts TEXT, reference TEXT, step TEXT, ok INTEGER, detail TEXT);
  CREATE TABLE IF NOT EXISTS unlocks(id INTEGER PRIMARY KEY, ts TEXT, reference TEXT UNIQUE, session_id TEXT, granted_via TEXT);
  CREATE TABLE IF NOT EXISTS cards_generated(id INTEGER PRIMARY KEY, ts TEXT, session_id TEXT, layouts TEXT, fact_kinds TEXT, ai_tokens_in INTEGER, ai_tokens_out INTEGER, ai_cost_usd REAL);
  CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY, ts TEXT, type TEXT, detail TEXT, resolved INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS outreach(id INTEGER PRIMARY KEY, ts TEXT, posts INTEGER, dms INTEGER, replies INTEGER);
  CREATE TABLE IF NOT EXISTS payout_checklist(id INTEGER PRIMARY KEY, provider TEXT UNIQUE, payout_method TEXT, tested INTEGER DEFAULT 0, test_date TEXT);
`)
if(!db.prepare('PRAGMA table_info(payments)').all().some(column=>column.name==='product'))db.exec('ALTER TABLE payments ADD COLUMN product TEXT')
if(!db.prepare('PRAGMA table_info(payments)').all().some(column=>column.name==='provider_id'))db.exec('ALTER TABLE payments ADD COLUMN provider_id TEXT')

const insertEvent = db.prepare('INSERT INTO events(ts,session_id,name,props,app_version,device,os,browser) VALUES(?,?,?,?,?,?,?,?)')
const insertLog = db.prepare('INSERT INTO payment_log(ts,reference,step,ok,detail) VALUES(?,?,?,?,?)')
const rate = new Map()
const forbidden = /(?:\+?\d[\d\s().-]{7,}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/
const allowedEvents = new Set(['landing_view','chat_type_selected','export_guide_viewed','export_tab_switched','upload_started','upload_failed','parse_completed','parse_failed','story_viewed','card_viewed','paywall_viewed','checkout_opened','checkout_abandoned','payment_succeeded','payment_failed','unlock_confirmed','unlock_failed','recovery_started','recovery_succeeded','theme_changed','upgrade_clicked','card_shared','card_downloaded','hide_names_toggled','savage_toggled','referral_landing','support_clicked','error','timing'])
const prices = { everything: { NGN: 320000, USD: 399 }, theme: { NGN: 80000, USD: 99 }, font: { NGN: 80000, USD: 99 }, savage: { NGN: 80000, USD: 99 }, watermark: { NGN: 80000, USD: 99 }, awards: { NGN: 80000, USD: 99 } }

class HttpError extends Error { constructor(status,message){super(message);this.status=status} }
function json(res, status, value) { const body=JSON.stringify(value); res.writeHead(status, {'content-type':'application/json','content-length':Buffer.byteLength(body)}); res.end(body) }
function html(res, status, body) { res.writeHead(status, {'content-type':'text/html; charset=utf-8','content-length':Buffer.byteLength(body)}); res.end(body) }
function isFile(path) { return existsSync(path)&&statSync(path).isFile() }
const mimeTypes={'.js':'text/javascript','.css':'text/css','.html':'text/html','.woff2':'font/woff2','.woff':'font/woff','.png':'image/png','.svg':'image/svg+xml','.jpg':'image/jpeg','.webmanifest':'application/manifest+json','.txt':'text/plain','.mp3':'audio/mpeg'}
function now() { return new Date().toISOString() }
function hash(value) { return createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex') }
// X-Forwarded-For is only meaningful when our own proxy appends it, and then only the last entry.
function clientIp(req) { const forwarded=process.env.TRUST_PROXY==='true'?String(req.headers['x-forwarded-for']||'').split(',').at(-1).trim():'';return forwarded||String(req.socket.remoteAddress||'') }
const aiLimits={requests:Number(process.env.AI_DAILY_PLAN_LIMIT||200),costUsd:Number(process.env.AI_DAILY_COST_CAP_USD||20),chatChars:Number(process.env.AI_MAX_CHAT_CHARS||4000000),concurrent:Number(process.env.AI_MAX_CONCURRENT||4)}
const aiUsage={day:'',requests:0,active:0}
// Free mode has no accounts, so a global ceiling is what bounds the bill.
async function withAiBudget(work) {
  const day=now().slice(0,10);if(aiUsage.day!==day){aiUsage.day=day;aiUsage.requests=0}
  const spent=Number(db.prepare('SELECT COALESCE(SUM(ai_cost_usd),0) total FROM cards_generated WHERE ts>=?').get(day)?.total||0)
  if(aiUsage.requests>=aiLimits.requests||spent>=aiLimits.costUsd){if(!db.prepare('SELECT id FROM alerts WHERE type=?').get(`ai_daily_cap_${day}`))alert(`ai_daily_cap_${day}`,`${aiUsage.requests} requests, $${spent.toFixed(2)}`);throw new HttpError(429,'A-429: AI planning has reached today\u2019s limit.')}
  if(aiUsage.active>=aiLimits.concurrent)throw new HttpError(429,'A-429: AI planning is busy. Try again shortly.')
  aiUsage.requests++;aiUsage.active++
  try{return await work()}finally{aiUsage.active--}
}
function allowed(req, bucket='default', limit=120) { if(rate.size>10000)for(const [key,value] of rate)if(Date.now()>value.until)rate.delete(key);const key=`${clientIp(req)}:${bucket}`; const current=rate.get(key) || {count:0,until:Date.now()+60000}; if(Date.now()>current.until){current.count=0;current.until=Date.now()+60000} current.count++;rate.set(key,current);return current.count<=limit }
function safeObject(input) { const output={}; if(!input||typeof input!=='object'||Array.isArray(input))return output; for(const [key,value] of Object.entries(input)){ if(!['string','number','boolean'].includes(typeof value)&&value!==null)continue; if(typeof value==='string'&&(value.length>40||forbidden.test(value)))continue; output[key.slice(0,40)]=value } return output }
function logPayment(reference,step,ok,detail='') { insertLog.run(now(),reference,step,ok?1:0,String(detail).slice(0,120)) }

async function body(req, raw=false, maxBytes=512000) { const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>maxBytes)throw new Error('body too large');chunks.push(chunk)}const buffer=Buffer.concat(chunks);return raw?buffer:JSON.parse(buffer.toString('utf8')||'{}') }
function adminOk(req,url) { const secret=process.env.ADMIN_SECRET,supplied=String(req.headers['x-admin-secret']||url.searchParams.get('key')||'');return Boolean(secret)&&timingSafeEqual(Buffer.from(hashExact(supplied)),Buffer.from(hashExact(secret))) }
function hashExact(value) { return createHash('sha256').update(value).digest('hex') }

async function notify(text) {
  if(!process.env.TELEGRAM_BOT_TOKEN||!process.env.TELEGRAM_CHAT_ID)return false
  const response=await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:process.env.TELEGRAM_CHAT_ID,text:String(text).slice(0,4000)})})
  return response.ok
}
function alert(type,detail) { db.prepare('INSERT INTO alerts(ts,type,detail,resolved) VALUES(?,?,?,0)').run(now(),type,String(detail).slice(0,240));void notify(`Chat Wrapped alert\n${type}\n${String(detail).slice(0,500)}`) }
function checkCollectionCap() {
  const cap=Number(process.env.CAP_NGN||0);if(!cap)return
  const collected=Number(db.prepare("SELECT COALESCE(SUM(amount),0) total FROM payments WHERE status='success' AND currency='NGN'").get()?.total||0)/100
  for(const threshold of [70,85,95])if(collected>=cap*threshold/100&&!db.prepare("SELECT id FROM alerts WHERE type=?").get(`collection_cap_${threshold}`))alert(`collection_cap_${threshold}`,`₦${collected.toLocaleString()} of ₦${cap.toLocaleString()}`)
}

setAiHooks({alert,record:({sessionId,layouts,factKinds,tokensIn,tokensOut,cost})=>{db.prepare('INSERT INTO cards_generated(ts,session_id,layouts,fact_kinds,ai_tokens_in,ai_tokens_out,ai_cost_usd) VALUES(?,?,?,?,?,?,?)').run(now(),sessionId,JSON.stringify(layouts),JSON.stringify(factKinds),tokensIn,tokensOut,cost)}})

function collector(events) {
  if(!Array.isArray(events)||events.length>100)throw new Error('invalid batch')
  db.exec('BEGIN')
  try { for(const event of events){if(!event||!allowedEvents.has(event.name)||typeof event.sessionId!=='string'||event.sessionId.length>40)continue;const props=safeObject(event.props),ctx=safeObject(event.context);insertEvent.run(String(event.ts).slice(0,32),event.sessionId,event.name,JSON.stringify(props),String(ctx.appVersion||''),String(ctx.device||''),String(ctx.os||''),String(ctx.browser||''));if(event.name==='error'){const code=String(props.code||'U-500');const existing=db.prepare('SELECT id,count FROM errors WHERE code=? AND step=? AND app_version=?').get(code,String(props.step||ctx.step||''),String(ctx.appVersion||''));if(existing)db.prepare('UPDATE errors SET count=count+1,ts=? WHERE id=?').run(now(),existing.id);else db.prepare('INSERT INTO errors(ts,session_id,code,message_short,stack_hash,step,app_version,count) VALUES(?,?,?,?,?,?,?,1)').run(now(),event.sessionId,code,String(props.message||'').slice(0,40),String(props.stackHash||''),String(props.step||ctx.step||''),String(ctx.appVersion||''))}if(event.name==='parse_completed')db.prepare('INSERT INTO parse_runs(ts,session_id,format,clock,date_order,message_count,member_count,parse_ms,file_kb,unknown_pct,language_hint) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(now(),event.sessionId,String(props.format||''),String(props.clock||''),String(props.dateOrder||''),Number(props.messageCount||0),Number(props.memberCount||0),Number(props.parseMs||0),Number(props.fileKb||0),Number(props.unknownPct||0),String(props.languageHint||''))} db.exec('COMMIT') } catch(error) { db.exec('ROLLBACK'); throw error }
}

async function initPayment(payload) {
  if(paymentMode==='free')throw new Error('C-300: Payments are disabled during free launch.')
  if(paymentMode==='bachs'&&!bachs.configured)throw new Error('C-307: Bachs is enabled but BACHS_SECRET_KEY is missing.')
  const product=String(payload.product||''),currency=String(payload.currency||'NGN').toUpperCase()
  if(!Object.hasOwn(prices,product)||!prices[product][currency])throw new Error('unsupported price')
  if(currency==='USD'){const check=db.prepare("SELECT tested FROM payout_checklist WHERE provider='international'").get();if(process.env.USD_CHECKOUT_ENABLED!=='true'||!check?.tested)throw new Error('C-306: USD checkout is disabled until a Nigeria payout test is recorded.')}
  const amount=prices[product][currency],reference=`cw_${Date.now()}_${randomUUID().replaceAll('-','').slice(0,20)}`,email=String(payload.email||'')
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new Error('C-302: Enter a valid payment email.')
  const provider=paymentMode==='bachs'?'bachs':'mock'
  db.prepare('INSERT INTO payments(ts,reference,provider,channel,amount,currency,status,email_hash,session_id,product) VALUES(?,?,?,?,?,?,?,?,?,?)').run(now(),reference,provider,'hosted',amount,currency,'initialized',hash(email),String(payload.sessionId||'').slice(0,60),product);logPayment(reference,'checkout_init',true,product)
  if(provider==='mock')return {reference,mock:true}
  try{
    const checkout=await bachs.createCheckout({reference,product,amountSubunits:amount,currency,email,successUrl:returnUrl,cancelUrl:returnUrl})
    db.prepare('UPDATE payments SET provider_id=? WHERE reference=?').run(checkout.checkoutId,reference);logPayment(reference,'provider_init',true)
    return {reference,mock:false,checkoutUrl:checkout.checkoutUrl}
  }catch(error){logPayment(reference,'provider_init',false,error.message);throw new Error('C-303: Payment provider could not start checkout.')}
}

function grantUnlock(reference,sessionId,via) { const existing=db.prepare('SELECT reference FROM unlocks WHERE reference=?').get(reference);if(existing){logPayment(reference,'duplicate_ignored',true);return false}db.prepare('INSERT INTO unlocks(ts,reference,session_id,granted_via) VALUES(?,?,?,?)').run(now(),reference,sessionId,via);logPayment(reference,'unlock_granted',true,via);return true }
// The checkout as Bachs reports it is the only thing that marks a payment successful.
function settle(payment,session) {
  if(!isPaid(session))return 'pending'
  const matches=session.reference===payment.reference&&Math.round(Number(session.amount)*100)===payment.amount&&session.currency===payment.currency
  logPayment(payment.reference,matches?'amount_matched':'amount_mismatch',matches)
  if(!matches){alert('payment_amount_mismatch',payment.reference);return 'mismatch'}
  if(payment.status!=='success'){db.prepare("UPDATE payments SET status='success' WHERE reference=?").run(payment.reference);checkCollectionCap()}
  grantUnlock(payment.reference,payment.session_id,'webhook')
  return 'paid'
}
const findPayment=(id)=>db.prepare('SELECT * FROM payments WHERE reference=? OR provider_id=?').get(id,id)
async function handleWebhook(req) {
  const raw=await body(req,true)
  if(!bachs.verifyWebhook(raw,req.headers)){const type=`webhook_invalid_signature_${now().slice(0,10)}`;if(!db.prepare('SELECT id FROM alerts WHERE type=?').get(type))alert(type,'rejected a delivery');throw new HttpError(400,'invalid_signature')}
  const event=JSON.parse(raw.toString('utf8')||'{}')
  if(!['checkout.completed','collection.succeeded'].includes(event.type))return
  const checkoutId=String(event.data?.checkout_id||''),payment=findPayment(checkoutId)||findPayment(String(event.data?.reference||''))
  if(!payment){logPayment(checkoutId,'webhook_unknown_payment',false);return}
  logPayment(payment.reference,'webhook_received',true,event.type)
  // Anything but a clean answer from Bachs returns 5xx, so the delivery is retried.
  let outcome
  try{outcome=settle(payment,await bachs.getCheckout(payment.provider_id||checkoutId))}catch(error){console.error(error);throw new HttpError(502,'lookup_failed')}
  if(outcome==='pending')throw new HttpError(503,'not_completed_yet')
}

const maxRecoveries=Number(process.env.MAX_RECOVERIES_PER_REFERENCE||5)
// "core" was the old full-story unlock. The story is free now, so those buyers get everything.
function productFor(payment) { if(payment.product==='core')return 'everything';return Object.hasOwn(prices,payment.product||'')?payment.product:undefined }
async function recoverPayment(payload) {
  const id=String(payload.reference||'').trim().slice(0,80),sessionId=String(payload.sessionId||'').slice(0,60)
  let payment=id?findPayment(id):undefined
  // The browser can get back before the webhook lands, so ask Bachs directly.
  if(paymentMode==='bachs'&&bachs.configured&&payment?.status!=='success'){
    const checkoutId=payment?.provider_id||(id.startsWith('chk_')?id:'')
    const session=checkoutId?await bachs.getCheckout(checkoutId):null
    if(session){
      // Restores a paid checkout even if this database was lost.
      const product=String(session.metadata?.product||'')
      if(!payment&&isPaid(session)&&Object.hasOwn(prices,product)&&prices[product][session.currency])db.prepare('INSERT INTO payments(ts,reference,provider,channel,amount,currency,status,email_hash,session_id,product,provider_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(now(),String(session.reference),'bachs','hosted',prices[product][session.currency],session.currency,'initialized',hash(session.customer?.email||''),sessionId,product,checkoutId)
      payment=findPayment(checkoutId)||payment
      if(payment){settle(payment,session);payment=findPayment(payment.reference)}
    }
  }
  const product=payment?.status==='success'?productFor(payment):undefined
  if(!product)throw new HttpError(404,'K-401: No successful payment matched that reference.')
  const reference=payment.reference
  const unlock=db.prepare('SELECT session_id FROM unlocks WHERE reference=?').get(reference)
  if(!unlock)grantUnlock(reference,sessionId||payment.session_id,'recovery')
  else if(sessionId&&unlock.session_id!==sessionId){
    const used=Number(db.prepare("SELECT COUNT(*) n FROM payment_log WHERE reference=? AND step='moved'").get(reference).n)
    if(used>=maxRecoveries)throw new HttpError(403,'K-403: This reference has been restored too many times. Contact support.')
    db.prepare('UPDATE unlocks SET session_id=? WHERE reference=?').run(sessionId,reference);logPayment(reference,'moved',true)
  }
  return {ok:true,reference,product}
}

function summary() {
  const count=(name)=>Number(db.prepare('SELECT COUNT(DISTINCT session_id) n FROM events WHERE name=?').get(name)?.n||0)
  const payments=db.prepare("SELECT currency,SUM(amount) amount,COUNT(*) buyers FROM payments WHERE status='success' GROUP BY currency").all()
  return {funnel:['landing_view','upload_started','parse_completed','paywall_viewed','checkout_opened','payment_succeeded','card_shared'].map(name=>({name,count:count(name)})),payments,channels:db.prepare("SELECT channel,COUNT(*) attempts,SUM(CASE WHEN status='success' THEN 1 ELSE 0 END) successes FROM payments GROUP BY channel").all(),errors:db.prepare('SELECT code,SUM(count) count FROM errors GROUP BY code ORDER BY count DESC LIMIT 10').all(),alerts:db.prepare('SELECT * FROM alerts WHERE resolved=0 ORDER BY id DESC LIMIT 10').all(),parsing:db.prepare('SELECT format,clock,date_order,COUNT(*) runs,ROUND(AVG(parse_ms)) avg_ms,ROUND(AVG(unknown_pct),1) unknown_pct FROM parse_runs GROUP BY format,clock,date_order ORDER BY runs DESC').all(),cards:db.prepare('SELECT layouts,fact_kinds,COUNT(*) runs,ROUND(AVG(ai_cost_usd),4) avg_cost,SUM(ai_tokens_in+ai_tokens_out) tokens FROM cards_generated GROUP BY layouts,fact_kinds ORDER BY runs DESC LIMIT 20').all(),outreach:db.prepare('SELECT COALESCE(SUM(posts),0) posts,COALESCE(SUM(dms),0) dms,COALESCE(SUM(replies),0) replies FROM outreach').get(),paidLocked:Number(db.prepare("SELECT COUNT(*) n FROM payments p LEFT JOIN unlocks u ON p.reference=u.reference WHERE p.status='success' AND u.reference IS NULL").get()?.n||0)}
}

function adminPage(key,page='overview') {
  const data=summary(),nav=['overview','funnel','errors','parsing','payments','cards','alerts']
  const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));const table=(rows)=>`<table>${rows.map((row,i)=>`<tr>${Object.values(row).map(value=>`<${i?'td':'th'}>${esc(value)}</${i?'td':'th'}>`).join('')}</tr>`).join('')}</table>`
  let content=''
  const buyers=data.payments.reduce((n,p)=>n+Number(p.buyers),0),revenueNgn=data.payments.filter(p=>p.currency==='NGN').reduce((n,p)=>n+Number(p.amount)/100,0),midLaunch=process.env.MID_LAUNCH_DATE?new Date(process.env.MID_LAUNCH_DATE):null,freeze=Boolean(midLaunch&&Date.now()>=midLaunch.getTime()&&buyers<20)
  if(page==='overview')content=`${freeze?'<div class="banner">Feature freeze: fix preview and outreach</div>':''}<h1>Launch room</h1><p>Private operational data only—no chat text or names.</p><div class="numbers"><b>${data.funnel[0].count}<small>visits</small></b><b>${buyers}<small>buyers</small></b><b>${data.paidLocked}<small>paid but locked</small></b><b>₦${revenueNgn.toLocaleString()}<small>collected</small></b></div>${table([['Step','Sessions'],...data.funnel.map(x=>[x.name,x.count])])}<h2>Outreach</h2><p>${data.outreach.posts} posts · ${data.outreach.dms} DMs · ${data.outreach.replies} replies</p><form method="post" action="/admin/outreach?key=${encodeURIComponent(key)}"><input name="posts" type="number" min="0" placeholder="Posts"><input name="dms" type="number" min="0" placeholder="DMs"><input name="replies" type="number" min="0" placeholder="Replies"><button>Record today</button></form>`
  else if(page==='funnel')content=`<h1>Funnel</h1>${table([['Step','Sessions'],...data.funnel.map(x=>[x.name,x.count])])}`
  else if(page==='errors')content=`<h1>Errors</h1>${table([['Code','Count'],...data.errors.map(x=>[x.code,x.count])])}`
  else if(page==='parsing')content=`<h1>Parsing</h1>${table([['Format','Clock','Date order','Runs','Average ms','Unknown %'],...data.parsing.map(x=>Object.values(x))])}`
  else if(page==='payments'){const cap=Number(process.env.CAP_NGN||0),collected=data.payments.filter(p=>p.currency==='NGN').reduce((n,p)=>n+Number(p.amount)/100,0);content=`<h1>Payments</h1><p>Configured cap: ₦${cap.toLocaleString()} · remaining: ₦${Math.max(0,cap-collected).toLocaleString()}</p>${table([['Currency','Subunits','Buyers'],...data.payments.map(x=>[x.currency,x.amount,x.buyers])])}<h2>Channels</h2>${table([['Channel','Attempts','Successes'],...data.channels.map(x=>Object.values(x))])}<h2>International payout checklist</h2><form method="post" action="/admin/payout?key=${encodeURIComponent(key)}"><input name="method" placeholder="Payout method"><input name="date" type="date"><label><input name="tested" type="checkbox" value="1"> Tested to Nigeria</label><button>Save checklist</button></form>`}
  else if(page==='cards')content=`<h1>Cards</h1><p>AI generations, layout sequences, fact kinds, tokens and estimated cost.</p>${table([['Layouts','Fact kinds','Runs','Average cost','Tokens'],...data.cards.map(x=>Object.values(x))])}`
  else if(page==='alerts')content=`<h1>Alerts</h1>${table([['Type','Detail','Time'],...data.alerts.map(x=>[x.type,x.detail,x.ts])])}`
  else content=`<h1>${page[0].toUpperCase()+page.slice(1)}</h1><p>Data appears after full test runs.</p>`
  return `<!doctype html><meta name="viewport" content="width=device-width"><title>Chat Wrapped Admin</title><style>body{margin:0;font:15px system-ui;background:#17100e;color:#f8eee0;display:grid;grid-template-columns:220px 1fr;min-height:100vh}nav{padding:28px;background:#241915}nav b{display:block;font-size:20px;margin-bottom:25px}nav a{display:block;color:#cdbab1;padding:9px 0;text-decoration:none}main{padding:40px;max-width:1000px}h1{font-size:48px;margin:0 0 12px}.banner{padding:14px;background:#ffe45c;color:#21130f;font-weight:800}.numbers{display:flex;gap:12px;margin:30px 0;flex-wrap:wrap}.numbers b{background:#ff6544;color:#21130f;padding:20px;border-radius:14px;font-size:34px;min-width:130px}.numbers small{display:block;font-size:12px}table{border-collapse:collapse;width:100%;background:#241915;border-radius:14px;overflow:hidden}td,th{padding:12px;text-align:left;border-bottom:1px solid #43312a}form{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0 30px}input,button{min-height:40px;padding:0 12px;border:0;border-radius:8px}button{background:#ff6544;font-weight:800}@media(max-width:700px){body{grid-template-columns:1fr}nav{display:flex;overflow:auto;gap:16px}nav b{display:none}nav a{white-space:nowrap}main{padding:24px}.numbers{flex-wrap:wrap}}</style><nav><b>Chat Wrapped</b>${nav.map(item=>`<a href="/admin?key=${encodeURIComponent(key)}&page=${item}">${item}</a>`).join('')}</nav><main>${content}</main>`
}

async function dailySummary() { const data=summary(),revenue=data.payments.map(p=>`${p.currency} ${Number(p.amount)/100}`).join(', ')||'0',uploads=data.funnel[1].count,parsed=data.funnel[2].count,referrals=Number(db.prepare("SELECT COUNT(DISTINCT session_id) n FROM events WHERE name='referral_landing'").get()?.n||0),aiSpend=Number(db.prepare('SELECT COALESCE(SUM(ai_cost_usd),0) total FROM cards_generated').get()?.total||0),topErrors=data.errors.slice(0,3).map(row=>`${row.code}:${row.count}`).join(', ')||'none',midLaunch=process.env.MID_LAUNCH_DATE?new Date(process.env.MID_LAUNCH_DATE):null,buyers=data.payments.reduce((n,p)=>n+Number(p.buyers),0),freeze=Boolean(midLaunch&&Date.now()>=midLaunch.getTime()&&buyers<20);const text=`Daily summary\nVisits ${data.funnel[0].count}\nUploads ${uploads}\nParse success ${uploads?Math.round(parsed/uploads*100):0}%\nPaywall views ${data.funnel[3].count}\nPurchases ${data.funnel[5].count}\nRevenue ${revenue}\nErrors ${topErrors}\nShares ${data.funnel[6].count}\nReferral landings ${referrals}\nPaid but locked ${data.paidLocked}\nAI spend $${aiSpend.toFixed(4)}${freeze?'\nFeature freeze: fix preview and outreach':''}`;await notify(text);return text }
setInterval(()=>{const date=new Date();if(date.getHours()===8&&date.getMinutes()<5)void dailySummary()},5*60*1000).unref()

const server=http.createServer(async(req,res)=>{
  try {
    // The Host header is attacker-controlled, so never build the URL from it.
    const url=new URL(req.url||'/','http://localhost')
    if((url.pathname.startsWith('/admin')||url.pathname.startsWith('/api/jobs/')||url.pathname==='/api/outreach')&&!allowed(req,'admin',60))return json(res,429,{error:'rate_limited'})
    if((url.pathname==='/api/report'||url.pathname==='/api/privacy/delete')&&!allowed(req,'support',10))return json(res,429,{error:'rate_limited'})
    if(url.pathname==='/api/stats')return handleStats(req,res,(r)=>body(r,false,1000).catch(()=>({})))
    if(url.pathname==='/api/health')return json(res,200,{ok:true,db:true,paymentMode,bachs:paymentMode==='bachs'&&bachs.configured,openai:Boolean(process.env.OPENAI_API_KEY),bachsWebhook:bachs.webhookConfigured,telegram:Boolean(process.env.TELEGRAM_BOT_TOKEN)})
    if(url.pathname==='/api/collect'&&req.method==='POST'){if(!allowed(req,'collect',240))return json(res,429,{error:'rate_limited'});collector((await body(req)).events);return json(res,202,{accepted:true})}
    if(url.pathname==='/api/payments/init'&&req.method==='POST'){if(!allowed(req,'pay',20))return json(res,429,{error:'rate_limited'});return json(res,200,await initPayment(await body(req)))}
    if(url.pathname==='/api/payments/mock-complete'&&req.method==='POST'){if(paymentMode!=='mock')return json(res,404,{error:'not_found'});const payload=await body(req),payment=db.prepare("SELECT * FROM payments WHERE reference=? AND provider='mock'").get(String(payload.reference));if(!payment)return json(res,404,{error:'C-304'});if(payment.status!=='success'){db.prepare("UPDATE payments SET status='success' WHERE reference=?").run(payment.reference);logPayment(payment.reference,'mock_payment_succeeded',true);checkCollectionCap()}grantUnlock(payment.reference,payment.session_id,'webhook');return json(res,200,{ok:true,reference:payment.reference})}
    if(url.pathname==='/api/payments/webhook'&&req.method==='POST'){if(paymentMode!=='bachs')return json(res,404,{error:'not_found'});await handleWebhook(req);return json(res,200,{ok:true})}
    if(url.pathname==='/api/payments/recover'&&req.method==='POST'){if(paymentMode==='free')return json(res,404,{error:'not_found'});if(!allowed(req,'recover',10))return json(res,429,{error:'rate_limited'});return json(res,200,await recoverPayment(await body(req)))}
    if(url.pathname==='/api/cards/plan'&&req.method==='POST'){if(!allowed(req,'ai',8))return json(res,429,{error:'rate_limited'});const raw=await body(req,true,8000000),payload=JSON.parse((req.headers['x-body-encoding']==='gzip'?gunzipSync(raw,{maxOutputLength:8000000}):raw).toString('utf8')||'{}');return json(res,200,await withAiBudget(()=>planWithOpenAI(payload)))}
    if(url.pathname==='/api/report'&&req.method==='POST'){const payload=await body(req),code=String(payload.code||'U-500').slice(0,10),sessionId=String(payload.sessionId||'').slice(0,40);if(!/^[A-Z]-\d{3}$/.test(code)||!sessionId)return json(res,400,{error:'invalid_report'});db.prepare('INSERT INTO errors(ts,session_id,code,message_short,stack_hash,step,app_version,count) VALUES(?,?,?,?,?,?,?,1)').run(now(),sessionId,code,'user_report','','support','');return json(res,201,{ok:true})}
    if(url.pathname==='/api/privacy/delete'&&req.method==='POST'){const payload=await body(req),reference=String(payload.reference||''),email=String(payload.email||''),payment=db.prepare('SELECT email_hash FROM payments WHERE reference=?').get(reference);if(!payment||payment.email_hash!==hash(email))return json(res,404,{error:'D-404'});db.exec('BEGIN');try{db.prepare('DELETE FROM payment_log WHERE reference=?').run(reference);db.prepare('DELETE FROM unlocks WHERE reference=?').run(reference);db.prepare('DELETE FROM payments WHERE reference=?').run(reference);db.exec('COMMIT')}catch(error){db.exec('ROLLBACK');throw error}return json(res,200,{ok:true})}
    if(url.pathname==='/api/jobs/reconcile'&&req.method==='POST'){if(!adminOk(req,url))return json(res,401,{error:'unauthorized'});const paidLocked=db.prepare("SELECT p.reference FROM payments p LEFT JOIN unlocks u ON p.reference=u.reference WHERE p.status='success' AND u.reference IS NULL").all();const unlockedUnpaid=db.prepare("SELECT u.reference FROM unlocks u LEFT JOIN payments p ON p.reference=u.reference WHERE p.status!='success' OR p.reference IS NULL").all();return json(res,200,{paidLocked,unlockedUnpaid})}
    if(url.pathname==='/api/jobs/daily-summary'&&req.method==='POST'){if(!adminOk(req,url))return json(res,401,{error:'unauthorized'});return json(res,200,{sent:await dailySummary()})}
    if(url.pathname==='/api/outreach'&&req.method==='POST'){if(!adminOk(req,url))return json(res,401,{error:'unauthorized'});const p=await body(req);db.prepare('INSERT INTO outreach(ts,posts,dms,replies) VALUES(?,?,?,?)').run(now(),Number(p.posts||0),Number(p.dms||0),Number(p.replies||0));return json(res,201,{ok:true})}
    if(url.pathname==='/admin/outreach'&&req.method==='POST'){if(!adminOk(req,url))return html(res,401,'<h1>Admin access required</h1>');const form=new URLSearchParams((await body(req,true)).toString());db.prepare('INSERT INTO outreach(ts,posts,dms,replies) VALUES(?,?,?,?)').run(now(),Number(form.get('posts')||0),Number(form.get('dms')||0),Number(form.get('replies')||0));res.writeHead(303,{location:`/admin?key=${encodeURIComponent(String(url.searchParams.get('key')))}&page=overview`});return res.end()}
    if(url.pathname==='/admin/payout'&&req.method==='POST'){if(!adminOk(req,url))return html(res,401,'<h1>Admin access required</h1>');const form=new URLSearchParams((await body(req,true)).toString());db.prepare("INSERT INTO payout_checklist(provider,payout_method,tested,test_date) VALUES('international',?,?,?) ON CONFLICT(provider) DO UPDATE SET payout_method=excluded.payout_method,tested=excluded.tested,test_date=excluded.test_date").run(String(form.get('method')||'').slice(0,40),form.get('tested')==='1'?1:0,String(form.get('date')||'').slice(0,10));res.writeHead(303,{location:`/admin?key=${encodeURIComponent(String(url.searchParams.get('key')))}&page=payments`});return res.end()}
    if(url.pathname==='/admin'){if(!adminOk(req,url))return html(res,401,'<h1>Admin access required</h1>');return html(res,200,adminPage(String(url.searchParams.get('key')),String(url.searchParams.get('page')||'overview')))}
    const dist=resolve('./dist'),file=url.pathname==='/'?join(dist,'index.html'):resolve(dist,`.${url.pathname}`)
    if(file.startsWith(`${dist}/`)&&isFile(file)){const content=readFileSync(file);res.writeHead(200,{'content-type':mimeTypes[extname(file)]||'application/octet-stream'});return res.end(content)}
    if(isFile(join(dist,'index.html'))){const content=readFileSync(join(dist,'index.html'));res.writeHead(200,{'content-type':'text/html'});return res.end(content)}
    json(res,404,{error:'not_found'})
  } catch(error){console.error(error);if(res.headersSent)return res.end();json(res,error instanceof HttpError?error.status:400,{error:error instanceof Error?error.message:'bad_request'})}
})
server.listen(port,'127.0.0.1',()=>console.log(`Chat Wrapped server listening on http://127.0.0.1:${port}`))
