// Private BiliLens service. No account database, redirects, arbitrary outbound URLs or raw request logging.
import http from 'node:http'
import {randomBytes,createCipheriv,createDecipheriv,createHash,createHmac,timingSafeEqual} from 'node:crypto'
import {spawn,spawnSync} from 'node:child_process'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {pathToFileURL} from 'node:url'
const version='1.0.0'
const token=process.env.LENS_HD_AUTH
const cipherKey=createHash('sha256').update('hd/envelopes/1:'+token).digest()
const env={PATH:process.env.PATH,LANG:'C'}
const home='https://www.bilibili.com/'
const api='https://api.bilibili.com'
const passport='https://passport.bilibili.com/x/passport-login/web/qrcode/'
const src='main-fe-header'
const until=new Map(),seen=new Map()
const maxSession=30*86400000
const finiteInt=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max
const bad=(code='unavailable',status=502,retry=0,stage)=>{throw Object.assign(Error(code),{safe:true,status,retry,stage})}
const requireOK=(v,code='input',status=400)=>{if(!v)bad(code,status)}
const nonce=()=>randomBytes(16).toString('hex')
function seal(actor,kind,value,expires){
 const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',cipherKey,iv)
 c.setAAD(Buffer.from(kind+':'+actor))
 const data=Buffer.concat([c.update(JSON.stringify({value,expires})),c.final()])
 return Buffer.concat([iv,c.getAuthTag(),data]).toString('base64url')
}
function open(actor,kind,data){
 try{
  const buf=Buffer.from(data,'base64url'),c=createDecipheriv('aes-256-gcm',cipherKey,buf.subarray(0,12))
  c.setAuthTag(buf.subarray(12,28));c.setAAD(Buffer.from(kind+':'+actor))
  const j=JSON.parse(Buffer.concat([c.update(buf.subarray(28)),c.final()]).toString())
  if(j.expires>Date.now())return j.value
 }catch{}
 bad('expired',401)
}
const userAgent='BiliLens/2.6 (private video analysis)'
async function checkStatus(r,stage){
 if(r.ok)return
 const h=r.headers.get('retry-after')||''
 const wait=Number(h)||Math.ceil((Date.parse(h)-Date.now())/1000)||0
 if(stage==='video'&&r.status===403&&r.body){
  // Classify a bounded error prefix in memory; never log a response or URL.
  const reader=r.body.getReader()
  try{
   const {value}=await reader.read()
   const part=new TextDecoder().decode(value?.subarray(0,2048))
   const why=/expired|expiration|过期/i.test(part)?'expired_link'
    :/invalid range|range not satisfiable/i.test(part)?'invalid_range'
    :/geoblock|geo.blocked|not available in your (country|region)/i.test(part)?'region'
    :/ip mismatch|ip not match/i.test(part)?'network_mismatch'
    :/invalid signature|signature mismatch/i.test(part)?'invalid_link'
    :/access denied|forbidden/i.test(part)?'denied':'unspecified'
   console.warn('media_block',why)
  }catch{}finally{await reader.cancel().catch(()=>{})}
 }else await r.body?.cancel().catch(()=>{})
 // Only constant stage names and numeric status codes, never URLs or responses.
 console.warn('media_response',stage,r.status)
 if([403,412,429].includes(r.status))bad('upstream_'+r.status,r.status,Math.max(wait,120),stage)
 bad('upstream',502,0,stage)
}
async function getJSON(endpoint,params={},session=''){
 const url=new URL(endpoint)
 for(const [k,v] of Object.entries(params))url.searchParams.set(k,String(v))
 const stage=url.origin!==api?'passport':url.pathname.endsWith('/view')?'part':url.pathname.endsWith('/playurl')?'manifest':'account'
 const headers={accept:'application/json',referer:home,'user-agent':userAgent}
 if(stage==='manifest'||stage==='part')headers.origin=new URL(home).origin
 if(session){
  requireOK(url.origin===api&&/^[\x21-\x7e]{1,1500}$/.test(session)&&!session.includes(';'))
  headers.cookie='SESSDATA='+session
 }
 const r=await fetch(url,{headers,redirect:'manual',signal:AbortSignal.timeout(14000)})
 await checkStatus(r,stage)
 const j=await r.json()
 if(j.code!==0)console.warn('media_result',stage,Number.isSafeInteger(j.code)?j.code:'invalid')
 if(j.code===-101)bad('expired',401)
 if([-352,-412,-509,-799,-401,-403,-1200].includes(j.code)||j.data?.v_voucher||j.data?.gaia_voucher||j.v_voucher)bad('verify',429,120,stage)
 requireOK(j.code===0&&j.data,'upstream',502)
 return [j.data,r]
}
async function account({actor,op,ticket}){
 if(op==='start'){
  const [d]=await getJSON(passport+'generate',{source:src}),u=new URL(d.url)
  requireOK(u.origin==='https://account.bilibili.com'&&!u.username&&!u.password&&typeof d.qrcode_key==='string'&&d.qrcode_key.length>0&&u.searchParams.get('qrcode_key')===d.qrcode_key&&d.url.length<=1000,'bad_qr',502)
  const expires=Date.now()+165000
  return {url:u.href,expires,ticket:seal(actor,'qr',d.qrcode_key,expires)}
 }
 const key=open(actor,'qr',ticket)
 const [d,r]=await getJSON(passport+'poll',{qrcode_key:key,source:src})
 if(d.code===86101)return {status:'waiting'}
 if(d.code===86090)return {status:'confirm'}
 if(d.code===86038)return {status:'expired'}
 requireOK(d.code===0,'not_confirmed',403)
 const line=r.headers.getSetCookie().find(s=>s.startsWith('SESSDATA='))
 const session=line?.split(';')[0]?.slice('SESSDATA='.length)
 requireOK(session,'no_session',401)
 const [nav]=await getJSON(api+'/x/web-interface/nav',{},session)
 requireOK(nav.isLogin&&/^[1-9][0-9]{0,19}$/.test(String(nav.mid)),'expired',401)
 const exp=Date.parse(line.match(/expires=([^;]+)/i)?.[1]||'')
 const expires=Math.min(Number.isFinite(exp)?exp:Infinity,Date.now()+maxSession)
 requireOK(expires>Date.now()+30000,'expired',401)
 return {status:'connected',uid:String(nav.mid),expires,ticket:seal(actor,'video',{session,rev:nonce()},expires)}
}
function mediaURL(value){
 let u
 try{u=new URL(value)}catch{return}
 if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.href.length>8192)return
 if(!(/^[a-z0-9.-]+\.bilivideo\.(?:com|cn)$/.test(u.hostname)||/^upos-[a-z0-9-]+\.akamaized\.net$/.test(u.hostname)))return
 return u.href
}
const cache=new Map()
async function track(a,session,rev){
 const key=rev+':'+a.bvid+':'+a.page
 let record=cache.get(key)
 if(record?.expire>Date.now()){
  requireOK(!a.cid||record.cid===a.cid,'part',409)
  return record
 }
 const [m]=await getJSON(api+'/x/web-interface/view',{bvid:a.bvid},session)
 const part=m.pages?.find(x=>x.page===a.page)
 requireOK(m.bvid===a.bvid&&part&&finiteInt(part.cid,1,Number.MAX_SAFE_INTEGER)&&(!a.cid||a.cid===part.cid),'part',409)
 const [d]=await getJSON(api+'/x/player/playurl',{bvid:a.bvid,cid:part.cid,qn:80,fnval:16,fnver:0,fourk:0},session)
 requireOK(d.dash&&!d.is_drm&&!d.drm_tech_type&&!d.preview&&!d.is_preview,'track_unavailable',422)
 const vids=(d.dash.video||[]).filter(v=>finiteInt(v.id,1,80)&&finiteInt(v.width,1,4096)&&finiteInt(v.height,1,4096)&&!v.drm&&!v.drm_tech_type&&mediaURL(v.baseUrl||v.base_url))
 vids.sort((v,w)=>w.id-v.id||Number(w.codecid===7)-Number(v.codecid===7))
 const v=vids[0]
 requireOK(v,'track_unavailable',422)
 const [n,den='1']=String(v.frameRate||v.frame_rate||0).split('/')
 const fps=+n/+den,duration=Number(d.timelength)/1000
 requireOK(fps>0&&fps<=120&&duration>0&&Number.isFinite(duration),'track_unavailable',422)
 record={url:mediaURL(v.baseUrl||v.base_url),expire:Date.now()+150000,cid:part.cid,bvid:a.bvid,page:a.page,parts:m.pages.length,title:String(m.title||'').slice(0,160),part:String(part.part||'').slice(0,130),width:v.width,height:v.height,quality:v.id,codec:v.codecs,fps:fps.toFixed(3),duration,audio:!!d.dash.audio?.length}
 if(cache.size>=12)cache.delete(cache.keys().next().value)
 cache.set(key,record)
 return record
}
// Serve seeks out of bounded byte ranges. A track object belongs to one
// authorization revision. Nothing is written to disk or shared between tracks.
const pageSize=2*1024*1024
let recent
function ranges(t){
 if(recent?.t!==t){
  if(recent)clearTimeout(recent.timer)
  const entry={t,total:0,pages:new Map()}
  recent=entry
  const clear=setTimeout(()=>{if(recent===entry)recent=null},Math.min(150000,Math.max(1,(t.expire||Date.now()+150000)-Date.now())))
  clear.unref()
  entry.timer=clear
 }
 return recent
}
async function readPage(state,base,signal){
 const end=Math.min(state.total||Infinity,base+pageSize)-1
 const headers={range:'bytes='+base+'-'+end,referer:home,origin:new URL(home).origin,accept:'*/*','user-agent':userAgent}
 const r=await fetch(state.t.url,{headers,redirect:'manual',signal})
 await checkStatus(r,'video')
 const cr=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('content-range')||'')
 if(r.status!==206||!cr||!finiteInt(+cr[3],1,Number.MAX_SAFE_INTEGER)||+cr[1]!==base||+cr[2]!==Math.min(end,+cr[3]-1)||+cr[2]<base||
   (state.total&&state.total!==+cr[3])||(r.headers.has('content-length')&&Number(r.headers.get('content-length'))!==+cr[2]-base+1)){
  await r.body?.cancel().catch(()=>{})
  bad('invalid_range',502,0,'video')
 }
 state.total=+cr[3]
 const buf=Buffer.alloc(+cr[2]-base+1)
 let n=0
 for await(const chunk of r.body){
  if(n+chunk.length>buf.length)bad('invalid_range',502,0,'video')
  buf.set(chunk,n)
  n+=chunk.length
 }
 if(n!==buf.length)bad('invalid_range',502,0,'video')
 return buf
}
// Only FFmpeg on loopback may read this randomly named stream. It never sees
// private account data or a remote URL. Byte ranges avoid downloading full files.
async function serveTrack(t,run){
 const path='/'+nonce()+'.m4s',requests=new Set()
 const pending=new Set(),stop=new AbortController()
 let failed=null,count=0,misses=0
 const state=ranges(t)
 async function page(base){
  let p=state.pages.get(base)
  if(p)state.pages.delete(base)
  else{
   if(++misses>20)bad('size',413)
   p=readPage(state,base,AbortSignal.any([stop.signal,AbortSignal.timeout(20000)]))
   pending.add(p)
   p.then(()=>pending.delete(p),e=>{
    pending.delete(p)
    if(e.safe)failed=e
    if(state.pages.get(base)===p)state.pages.delete(base)
   })
  }
  if(state.pages.size>=12)state.pages.delete(state.pages.keys().next().value)
  state.pages.set(base,p)
  return p
 }
 const server=http.createServer(async(req,res)=>{
  if(req.method!=='GET'||req.url!==path||++count>18||failed){res.writeHead(403);res.end();return}
  const ctrl=new AbortController()
  requests.add(ctrl);res.once('close',()=>ctrl.abort())
  try{
   const m=/^bytes=(\d{1,15})-(\d{0,15})$/.exec(req.headers.range||'bytes=0-')
   requireOK(m)
   const start=+m[1],base=start-start%pageSize
   const head=await page(base)
   if(ctrl.signal.aborted)return
   const end=m[2]?Math.min(+m[2],state.total-1):state.total-1
   if(start>end){res.writeHead(416,{'content-range':'bytes */'+state.total});res.end();return}
   res.writeHead(206,{'content-type':'video/mp4','accept-ranges':'bytes','content-length':end-start+1,'content-range':'bytes '+start+'-'+end+'/'+state.total})
   async function* content(){
    for(let i=base;i<=end&&!ctrl.signal.aborted&&!failed;i+=pageSize){
     const buf=i===base?head:await page(i)
     if(ctrl.signal.aborted)return
     yield buf.subarray(Math.max(start-i,0),Math.min(end-i+1,buf.length))
    }
   }
   await pipeline(Readable.from(content(),{objectMode:false}),res)
  }catch(e){
   if(e.safe)failed=e
   if(!res.headersSent)res.writeHead(502)
   res.end()
  }finally{requests.delete(ctrl)}
 })
 await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
 try{
  const out=await run('http://127.0.0.1:'+server.address().port+path)
  if(failed)throw failed
  return out
 }catch(e){throw failed||e}
 finally{
  stop.abort()
  for(const c of requests)c.abort()
  server.closeAllConnections()
  server.close()
  await Promise.allSettled(pending)
 }
}
export async function decode(t,a){
 const start=a.start??0,grid=a.op==='watch',count=a.count??6,offset=a.offset??0,width=a.width??1920
 requireOK(Number.isFinite(start)&&start>=0&&start<t.duration&&finiteInt(count,1,12)&&finiteInt(offset,0,10000000)&&finiteInt(width,1,1920))
 const end=Math.min(t.duration,start+(grid?6:1))
 const [w,h,columns,rows]=t.width>=t.height?[224,126,5,6]:[126,224,6,5]
 const filter=['trim=start='+start+':end='+end]
 if(!grid)filter.push('trim=start_frame='+offset+':end_frame='+(offset+count))
 filter.push('showinfo')
 if(grid)filter.push('scale='+w+':'+h+':force_original_aspect_ratio=decrease','pad='+w+':'+h+':(ow-iw)/2:(oh-ih)/2:black','setsar=1','tile='+columns+'x'+rows)
 else if(width<t.width)filter.push('scale='+width+':-2')
 const {url,expire,...meta}=t
 return serveTrack(t,input=>new Promise((resolve,reject)=>{
  const params=['-hide_banner','-nostdin','-loglevel','info','-filter_threads','1','-threads','2','-copyts','-ss',String(start),'-protocol_whitelist','http,tcp','-f','mov','-i',input,'-an','-sn','-dn','-map','0:v:0','-vf',filter.join(','),'-fps_mode','passthrough','-c:v','mjpeg','-threads','1','-q:v',grid?'5':'3','-f','image2pipe','pipe:1']
  const ff=spawn('ffmpeg',params,{env,stdio:['ignore','pipe','pipe'],timeout:48000,killSignal:'SIGKILL'})
  let log='',size=0,over=false
  const output=[]
  ff.stdout.on('data',chunk=>{size+=chunk.length;if(size>6800000){over=true;ff.kill('SIGKILL')}else output.push(chunk)})
  ff.stderr.on('data',chunk=>{if(log.length<700000)log+=chunk.toString()})
  ff.on('error',()=>reject(Error('ffmpeg')))
  ff.on('close',exit=>{
   try{
    if(over)bad('size',413)
    requireOK(exit===0,'decode',502)
    const tb=log.match(/config in time_base:\s*(\d+)\/(\d+)/)
    requireOK(tb&&Number(tb[2])>0,'pts',502)
    const pts=Array.from(log.matchAll(/\bn:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:/g),m=>Number(m[1])*Number(tb[1])/Number(tb[2]))
    requireOK(pts.length>0&&pts.every((p,i)=>Number.isFinite(p)&&p>=start-.00005&&p<end+.00005&&(!i||p>pts[i-1])),'pts',502)
    const bin=Buffer.concat(output),images=[]
    for(let j=0;j<bin.length;){
     requireOK(bin[j]===255&&bin[j+1]===216,'jpeg',502)
     const last=bin.indexOf(Buffer.from([255,217]),j+2)
     requireOK(last>j,'jpeg',502)
     images.push(bin.subarray(j,last+2).toString('base64'));j=last+2
    }
    requireOK(images.length===Math.ceil(pts.length/(grid?columns*rows:1)),'decode',502)
    if(grid)return resolve({...meta,start,end,images,pts,columns,rows,cell:[w,h],returned:pts.length,next:end<t.duration?end:null})
    const more=pts.length===count&&pts.at(-1)+.6/Number(t.fps)<end
    const next=more?{start,offset:offset+pts.length}:end<t.duration?{start:end,offset:0}:null
    resolve({...meta,start,end,frames:images.map((jpeg,i)=>({jpeg,index:offset+i,pts:pts[i]})),next})
   }catch(e){reject(e)}
  })
 }))
}
async function processRequest(a){
 const {actor,op}=a
 requireOK(typeof actor==='string'&&actor.length>=32&&actor.length<=96)
 if(op==='probe')return {ready:true,version}
 if(['start','poll'].includes(op))return account(a)
 requireOK(['info','frames','watch','resolve'].includes(op)&&/^BV[a-zA-Z0-9]{10}$/.test(a.bvid)&&finiteInt(a.page,1,10000))
 const {session,rev}=open(actor,'video',a.ticket)
 const t=await track(a,session,rev)
 if(op==='info'||op==='resolve'){const {url,expire,...result}=t;return result}
 try{return await decode(t,a)}
 catch(e){
  if(/^upstream|^invalid_range/.test(e.message)){
   cache.delete(rev+':'+a.bvid+':'+a.page)
   if(recent?.t===t){clearTimeout(recent.timer);recent=null}
  }
  throw e
 }
}
export function createService(){
 requireOK(typeof token==='string'&&token.length>=43)
 const ok=spawnSync('ffmpeg',['-version'],{env,timeout:4500}).status===0
 let busy=false,block=null
 return http.createServer({maxHeaderSize:4096,requestTimeout:15000},async(req,res)=>{
  const reply=(code,value,retry=0)=>{res.writeHead(code,{'content-type':'application/json','cache-control':'private, no-store','x-content-type-options':'nosniff',...(retry?{'retry-after':String(retry)}:{})});res.end(JSON.stringify(value))}
  if(req.method==='GET'&&req.url==='/health')return reply(ok?200:503,{ok,version})
  if(req.method!=='POST'||req.url!=='/v1/hd')return reply(404,{error:'path'})
  try{
   const time=req.headers['x-hd-time'],id=req.headers['x-hd-id'],mac=req.headers['x-hd-signature']
   requireOK(/^\d{13}$/.test(time)&&Math.abs(Number(time)-Date.now())<90000&&/^[a-f\d-]{36}$/.test(id)&&/^[a-f0-9]{64}$/.test(mac),'auth',401)
   let body=''
   for await(const chunk of req){body+=chunk.toString();requireOK(body.length<12288,'size',413)}
   const sig=createHmac('sha256',token).update('bililens-hd/v1\n'+time+'\n'+id+'\n'+body).digest()
   requireOK(timingSafeEqual(sig,Buffer.from(mac,'hex')),'auth',401)
   for(const table of [seen,until])for(const [k,v] of table)if(v<Date.now())table.delete(k)
   requireOK(!seen.has(id),'replay',409)
   seen.set(id,Date.now()+180000)
   if(!ok)bad('offline',503)
   if(block?.until>Date.now())bad('cooldown',429,Math.ceil((block.until-Date.now())/1000),block.stage)
   const a=JSON.parse(body)
   if(busy)bad('busy',503,5)
   if(a.op==='start'||a.op==='poll'){
    const key=a.op+':'+a.actor
    if(until.get(key)>Date.now())bad('cooldown',429,Math.ceil((until.get(key)-Date.now())/1000))
    until.set(key,Date.now()+(a.op==='start'?15000:2100))
   }
   busy=true
   try{reply(200,await processRequest(a))}finally{busy=false}
  }catch(e){
   if(e.safe&&['pts','decode','track_unavailable','jpeg','size','invalid_range'].includes(e.message))console.warn('media_check',e.message)
   if(e.safe&&e.retry&&/^(?:upstream_|verify)/.test(e.message))block={until:Date.now()+e.retry*1000,stage:e.stage,reason:e.message}
   if(!res.headersSent)reply(e.safe?e.status:502,{error:e.safe?e.message:'unavailable',stage:e.safe?e.stage:undefined,reason:e.safe&&e.message==='cooldown'&&block?.until>Date.now()?block.reason:undefined},e.safe?e.retry:0)
  }
 })
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const port=Number(process.env.PORT||10000)
 createService().listen(port,'0.0.0.0',()=>console.info('BiliLens HD server ready',version))
}
