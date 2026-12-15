'use strict';
// Receiver requests are shared per warm function. All clients also honor Retry-After.
const memo=new Map(),pending=new Map(),until=new Map();
let nextPersonal=0;
const num=x=>x==null||typeof x==='boolean'||String(x).trim()===''?null:Number.isFinite(Number(x))?Number(x):null;
function timestamp(value){
 const n=num(value),t=n==null?Date.parse(value||''):(n>1e11?n:n*1000);
 return Number.isFinite(t)&&Date.now()-t<55000&&t<=Date.now()+5000?t:null;
}
function waitSeconds(value,fallback=90){
 if(value!=null&&String(value).trim()){
  const n=Number(value),d=Number.isFinite(n)?n:(Date.parse(value)-Date.now())/1000;
  if(Number.isFinite(d))return Math.max(2,Math.ceil(d));
 }
 return fallback;
}
function error(status,retryAfter){
 return Object.assign(new Error(status===429?'ADS-B request limit reached':'No recent receiver report'),{status,retryAfter});
}
function latest(raw){
 const at=timestamp(raw?.now??raw?.ctime??raw?.timestamp??raw?.asOf);
 const list=raw?.ac??raw?.aircraft;
 if(!at||!Array.isArray(list))throw error(503,20);
 const unique=new Map();
 for(const a of list){
  if(!a||a.simulated||a.predicted||a.radarOnly||a.simulatedDeparture||a.localLanding)continue;
  const lat=num(a.lat),lon=num(a.lon),hex=String(a.hex??a.id??'').trim().toLowerCase();
  const seen_pos=num(a.seen_pos??a.seenPos??a.ageSec);
  if(!/^~?[a-f0-9]{6}$/.test(hex)||lat===null||lon===null||Math.abs(lat)>90||Math.abs(lon)>180||
    seen_pos===null||seen_pos<0||seen_pos*1000+Math.max(0,Date.now()-at)>60000)continue;
  if(unique.has(hex)&&unique.get(hex).seen_pos<=seen_pos)continue;
  const ground=a.alt_baro==='ground'||a.alt_geom==='ground'||a.onGround===true||a.on_ground===true;
  unique.set(hex,{hex,lat,lon,seen_pos,flight:String(a.flight||a.callsign||'').toUpperCase().replace(/[^A-Z0-9 -]/g,'').trim().slice(0,14),
   t:String(a.t||a.type||'').toUpperCase().replace(/[^A-Z0-9-]/g,'').slice(0,12),
   r:String(a.r||a.registration||'').toUpperCase().replace(/[^A-Z0-9-]/g,'').slice(0,16),
   alt_baro:ground?'ground':num(a.alt_baro)??num(a.alt_geom)??num(a.altFt),
   gs:num(a.gs??a.speedKt),track:num(a.track??a.true_heading??a.mag_heading??a.heading),
   baro_rate:num(a.baro_rate??a.geom_rate??a.verticalRateFpm??a.verticalRate)});
 }
 return {ac:[...unique.values()],now:at};
}
function remember(key,val){
 if(memo.size>=24&&!memo.has(key))memo.delete(memo.keys().next().value);
 memo.set(key,val);return val;
}
async function read(lat,lon,radius=110,personal=false){
 const source=personal?'adsb.fi':'adsb.lol',now=Date.now();
 if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)throw error(400,30);
 const key=[source,lat.toFixed(4),lon.toFixed(4),radius].join(':');
 const prev=memo.get(key),ttl=personal?14000:26500;
 if(prev&&now-prev.fetched<ttl&&now-prev.now<40000)return prev;
 if(pending.has(key))return pending.get(key);
 const hold=until.get(source)||0;
 if(hold>now)throw error(429,Math.ceil((hold-now)/1000));
 if(personal&&nextPersonal>now)throw error(429,2);
 if(personal)nextPersonal=now+1100;
 const job=(async()=>{
  const url=personal?'https://opendata.adsb.fi/api/v3/lat/'+lat+'/lon/'+lon+'/dist/'+radius:
    'https://api.adsb.lol/v2/point/'+lat+'/'+lon+'/'+radius;
  const headers={Accept:'application/json','User-Agent':'JetlineCaptain/269 (+https://jetlinecaptain.vercel.app/)'};
  const apiKey=String(process.env.ADSB_LOL_API_KEY||'').trim();
  if(apiKey&&!personal)headers['x-api-key']=apiKey;
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5700);
  try{
   const res=await fetch(url,{headers,signal:controller.signal,redirect:'error'});
   if(!res.ok){
    const hold=waitSeconds(res.headers?.get('retry-after'),res.status===429?120:20);
    if(res.status===429||res.status===503||res.status===401||res.status===403)
     until.set(source,Math.max(until.get(source)||0,Date.now()+hold*1000));
    throw error(res.status===429?429:503,hold);
   }
   const normalized=latest(await res.json());
   if(prev&&normalized.now<prev.now)throw error(503,20);
   return remember(key,{...normalized,provider:source,fetched:Date.now()});
  }catch(e){if(e.status)throw e;throw error(503,20)}
  finally{clearTimeout(timer)}
 })();
 pending.set(key,job);
 try{return await job}finally{pending.delete(key)}
}
module.exports={read,latest};

