/**
 * Jetline Captain v12 — Aviationstack SIN flight → gate board with SQ targeted lookup.
 * Vercel Node serverless API, no browser key; no HTML scraping.
 *
 * Set AVIATIONSTACK_API_KEY in Vercel Production, then redeploy.
 * Optional: AVIATIONSTACK_INCLUDE_ARRIVALS=true (default),
 * AVIATIONSTACK_MAX_PAGES=1 (default; 1 provider request per page and direction),
 * AVIATIONSTACK_LOOKAHEAD_HOURS=24 (default).
 *
 * Provider quota: FREE 100 requests per month as of November 2026.
 * 1 page per direction uses up to 2 provider calls on each cache MISS.
 * For wider coverage use a suitable plan and increase MAX_PAGES (max 12).
 * CDN caching helps but is not a reliable quota limiter; do not turn on
 * automatic frequent polling on a public game without shared persistent cache.
 *
 * This endpoint exposes ASSIGNMENTS, NOT proof of parking or occupancy.
 */
const TERMINALS = Object.freeze({A:'T3',B:'T3',C:'T1',D:'T1',E:'T2',F:'T2',G:'T4',H:'T4'});
const str=(value,max=80)=>String(value==null?'':value).trim().slice(0,max);
const upper=(value,max=60)=>str(value,max).toUpperCase();
const gateId=value=>upper(value,36).replace(/^GATE\s*/,'').replace(/[ -]/g,'');
const sgtClock = value => new Date(value).toISOString();
const statusSafe = x => upper(x||'UNKNOWN',36);
const flightId = (f) => upper(f?.flight?.iata || f?.flight?.icao || (
 (f?.airline?.iata || f?.airline?.icao || '') + (f?.flight?.number || '')
),20).replace(/[^A-Z0-9]/g,'');
const isValidGate = gate => /^[A-H][0-9]{1,3}[A-Z]?$/.test(gate);
const normTerminal=x=>{const d=str(x,10).replace(/\D/g,'');return /^[1-4]$/.test(d)?'T'+d:'';};
const safeDate = value => {
 if(!value) return '';
 const ms=Date.parse(value);
 return Number.isFinite(ms)?new Date(ms).toISOString():'';
};
function flightRows(data,direction,now,lookaheadHours){
 const rows=[];
 for (const f of data){
  if(!f||typeof f!=='object')continue;
  const at=f[direction]||{};
  const station=upper(at.icao,8),iata=upper(at.iata,6);
  if((station&&station!=='WSSS')||(iata&&iata!=='SIN'))continue;
  const raw=gateId(at.gate);
  const gate=isValidGate(raw)?raw:'';
  // Preserve a terminal-only report separately from actual gate assignments.
  if(!gate&&!(direction==='arrival'&&normTerminal(at.terminal)))continue;
  const flight=flightId(f);
  if(!flight)continue;
  const status=statusSafe(f.flight_status);
  const scheduled=safeDate(at.scheduled);
  const estimated=safeDate(at.estimated);
  const actual=safeDate(at.actual);
  const timeRef=actual||estimated||scheduled;
  // Keep nearby flight operations only. Old and future records must not be
  // mistaken for current activity at a gate.
  if(!timeRef)continue;
  const hours=(Date.parse(timeRef)-now)/3600000;
  if(hours < -6 || hours > lookaheadHours)continue;
  const mapped=TERMINALS[gate[0]];
  const terminal=normTerminal(at.terminal)||mapped||'';
  const dest=direction==='departure'?(f.arrival||{}):(f.departure||{});
  const codeShare=f.flight?.codeshared;
  const delay=Number(at.delay);
  rows.push({
   gate,terminal,flight,direction,status,
   ident_icao:upper(f.flight?.icao,16),ident_iata:upper(f.flight?.iata,16),
   arrivalIcao:upper(f.arrival?.icao,4),
   scheduled,estimated,actual,
   // Both legs are included, with real ISO timestamps, for the ground terminal board.
   // Departure / arrival times may refer to different airport time zones;
   // Jetline always renders them converted to Singapore time (SGT).
   departureScheduled:safeDate(f.departure?.scheduled),
   departureEstimated:safeDate(f.departure?.estimated),
   departureActual:safeDate(f.departure?.actual),
   arrivalScheduled:safeDate(f.arrival?.scheduled),
   arrivalEstimated:safeDate(f.arrival?.estimated),
   arrivalActual:safeDate(f.arrival?.actual),
   departureAirport:str(f.departure?.airport,85),
   arrivalAirport:str(f.arrival?.airport,85),
   departureIata:upper(f.departure?.iata,5),
   arrivalIata:upper(f.arrival?.iata,5),
   destination:str(dest.airport||dest.iata||dest.icao,85),
   destinationIata:upper(dest.iata,5),
   airline:str(f.airline?.name,75),
   airlineIata:upper(f.airline?.iata,5),
   aircraft:upper(f.aircraft?.iata||f.aircraft?.icao||f.aircraft?.model,32),
   registration:upper(f.aircraft?.registration,32),
   delayMinutes:Number.isFinite(delay)?delay:null,
   codeshare:!!codeShare,
   operatingFlight:upper(codeShare?.flight_icao||codeShare?.flight_iata||codeShare?.flight?.icao||codeShare?.flight?.iata,20),
   confirmedParked:false,
  });
 }
 return rows;
}
const headers = res => {
 res.setHeader('Content-Type','application/json; charset=utf-8');
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('Access-Control-Allow-Origin','*');
 // 1h CDN cache; browser may still reload for manual freshness checks.
 res.setHeader('Cache-Control','public, s-maxage=3600, stale-while-revalidate=300');
};
export default async function handler(req,res){
 headers(res);
 if(req.method!=='GET')return res.status(405).json({error:'METHOD_NOT_ALLOWED'});
 // Query ?airline=SQ prioritizes Singapore Airlines results in a separately
 // paginated provider search; ordinary SIN queries alone omit most SQ flights.
 const requestedAirline=str(req.query?.airline,8).toUpperCase();
 if(requestedAirline && requestedAirline!=='SQ')return res.status(400).json({error:'UNSUPPORTED_AIRLINE_FILTER'});
 const sqOnly=requestedAirline==='SQ';
 const key=process.env.AVIATIONSTACK_API_KEY;
 if(!key)return res.status(503).json({error:'AVIATIONSTACK_API_KEY_MISSING',message:'Set AVIATIONSTACK_API_KEY in Vercel and redeploy.'});
 const maxPages=Math.min(12,Math.max(1,parseInt(process.env.AVIATIONSTACK_MAX_PAGES||'1',10)||1));
 const lookaheadHours=Math.min(48,Math.max(6,parseInt(process.env.AVIATIONSTACK_LOOKAHEAD_HOURS||'24',10)||24));
 const directions=process.env.AVIATIONSTACK_INCLUDE_ARRIVALS==='false'?['departure']:['departure','arrival'];
 const now=Date.now();
 const entries=[], warnings=[];
 const coverage={directions,airlineFilter:sqOnly?'SQ':'ALL',limitPerPage:100,maxPages,scannedPages:{},providerTotals:{},incomplete:false,requests:0};
 try{
  for (const direction of directions){
   coverage.scannedPages[direction]=0;
   let finished=false, lastTotal=null;
   for(let page=0;page<maxPages;page++){
    const url=new URL('https://api.aviationstack.com/v1/flights');
    url.searchParams.set('access_key',key);
    url.searchParams.set(direction==='departure'?'dep_iata':'arr_iata','SIN');
    if(sqOnly)url.searchParams.set('airline_iata','SQ');
    url.searchParams.set('limit','100');
    url.searchParams.set('offset',String(page*100));
    const reply=await fetch(url,{headers:{Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(14000)});
    coverage.requests++;
    let body;
    try {body=await reply.json();}catch {body=null;}
    if(!reply.ok||body?.error){
     const err=body?.error||{};
     const rawMsg=str(err.message||err.info||err.code||('Upstream HTTP '+reply.status),140).replaceAll(key,'[REDACTED]');
     const quota=/limit|quota|usage|request/i.test(rawMsg)||reply.status===429;
     const msg=(quota?'Aviationstack monthly/request quota reached. ':'Aviationstack request failed. ')+rawMsg;
     if(!entries.length)return res.status(quota?429:502).json({error:quota?'AVIATIONSTACK_QUOTA':'AVIATIONSTACK_UPSTREAM_ERROR',message:msg});
     coverage.incomplete=true;warnings.push(direction+' page '+(page+1)+': '+msg);finished=true;break;
    }
    if(!Array.isArray(body?.data)){
     if(!entries.length)return res.status(502).json({error:'AVIATIONSTACK_BAD_RESPONSE',message:'Provider did not return data[].'});
     coverage.incomplete=true;warnings.push('Provider returned invalid data for '+direction);finished=true;break;
    }
    coverage.scannedPages[direction]++;
    const meta=body.pagination||{};
    if(Number.isFinite(+meta.total))lastTotal=+meta.total;
    // Guard against non-matching results from the upstream provider.
    const parsed=flightRows(body.data,direction,now,lookaheadHours);
    entries.push(...(sqOnly?parsed.filter(r=>r.airlineIata==='SQ'||/^SQ[0-9]/.test(r.flight)):parsed));
    const count=body.data.length;
    const offset=page*100;
    if(count<100||(lastTotal!=null&&offset+count>=lastTotal)) {finished=true;break;}
   }
   coverage.providerTotals[direction]=lastTotal;
   if(!finished){coverage.incomplete=true;warnings.push('Only the first '+(coverage.scannedPages[direction]*100)+' '+(sqOnly?'SQ ':'')+direction+' records were scanned; increase AVIATIONSTACK_MAX_PAGES on a suitable plan for wider coverage.');}
  }
  const seen=new Set();
  // Preserve multiple sequential flights at the same gate; only remove exact
  // duplicate provider rows. Codeshares may appear as different flight numbers.
  const records=entries.filter(r=>{
   const k=[r.gate,r.terminal,r.direction,r.flight,r.operatingFlight,r.scheduled,r.estimated,r.actual].join('|');
   if(seen.has(k))return false;seen.add(k);return true;
  }).sort((a,b)=>a.gate.localeCompare(b.gate,undefined,{numeric:true})||
    Date.parse(a.estimated||a.scheduled||a.actual)-Date.parse(b.estimated||b.scheduled||b.actual));
  const flights=records.filter(r=>r.gate);
  const terminalArrivals=records.filter(r=>!r.gate&&r.direction==='arrival');
  return res.status(200).json({terminalArrivals,source:sqOnly?'Aviationstack · SIN · SQ filtered':'Aviationstack · SIN gate assignments',scope:sqOnly?'SQ':'ALL',updatedAt:new Date().toISOString(),
   airport:'WSSS',flights,flightCount:flights.length,
   assignedGateCount:new Set(flights.map(f=>f.gate)).size,
   coverage:{...coverage,complete:!coverage.incomplete},warnings,
   gateOccupancyVerified:false,
   note:'Provider-reported flight-to-gate assignments only, not verified aircraft parking or SIA operating carrier. SQ numbers may be codeshares. All available matching records from scanned pages; blank gate/time fields cannot be filled.'});
 }catch(error){
  return res.status(502).json({error:'AVIATIONSTACK_REQUEST_FAILED',message:'Flight-data request failed or timed out. Check provider status and Vercel logs.'});
 }
}

