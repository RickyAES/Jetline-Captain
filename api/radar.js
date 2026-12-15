// Jetline Captain /api/radar — live volunteer ADS-B positions, NOT simulator traffic.
// Endpoint: /api/radar?airport=WSSS or /api/radar?airport=EGLL&lat=...&lon=...
'use strict';
const AIRPORTS = require('../airports.json');
const feed=require('../lib/radar-feed');
const legacy=require('../lib/adsb');
// Runway geometry: CAAS AIP. This is a display-only synthetic grouping,
// not an operational airport or a source of ATC clearances.
const SG_AIRFIELDS={
 WSSS:{name:'Changi',lat:1.3501,lon:103.9947,groundRadiusKm:8.5,nearRadiusKm:24},
 WSSL:{name:'Seletar',lat:1.4169,lon:103.8677,groundRadiusKm:2.8,nearRadiusKm:12},
 WSAP:{name:'Paya Lebar',lat:1.3604,lon:103.9095,groundRadiusKm:4.3,nearRadiusKm:14}
};
const SG_OVERVIEW={name:'Singapore Airports',lat:1.3600,lon:103.9300};
function distanceKm(lat1,lon1,lat2,lon2){
  const radians=Math.PI/180;
  const a=Math.sin((lat2-lat1)*radians/2)**2+
    Math.cos(lat1*radians)*Math.cos(lat2*radians)*Math.sin((lon2-lon1)*radians/2)**2;
  return 12742*Math.asin(Math.min(1,Math.sqrt(a)));
}
module.exports=async function handler(req,res){
  res.setHeader('Access-Control-Allow-Origin','https://jetlinecaptain.higgsfield.app');
  res.setHeader('Access-Control-Expose-Headers','Retry-After');
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method!=='GET')return res.status(405).json({error:'GET only'});
  const icao=String(req.query?.airport||'WSSS').trim().toUpperCase();
  const known=icao==='SGALL'?SG_OVERVIEW:(SG_AIRFIELDS[icao]||null)|| (Object.prototype.hasOwnProperty.call(AIRPORTS,icao)?AIRPORTS[icao]:null);
  let airport=known;
  if(!known){
    // Worldwide airport locations are supplied from the public-domain international
    // airport directory on the radar page. This is a display-only geographic query.
    const lat=Number(req.query?.lat),lon=Number(req.query?.lon);
    const name=String(req.query?.name||icao).replace(/[<>]/g,'').slice(0,80);
    const allowed=req.query?.lat!=null&&req.query?.lon!=null&&String(req.query.lat).trim()!==''&&String(req.query.lon).trim()!==''&&/^[A-Z0-9]{3,5}$/.test(icao)
      && Number.isFinite(lat)&&Number.isFinite(lon)
      && lat>=-85&&lat<=85&&lon>=-180&&lon<=180;
    if(allowed)airport={lat,lon,name};
  }
  if(!airport)return res.status(400).json({error:'Unknown airport or invalid airport coordinates.'});
  // One point query covers the entire Singapore selector. Clip every response
  // around the requested centre, including airport-specific ground reports.
  const regional=icao==='SGALL'||!!SG_AIRFIELDS[icao],origin=regional?SG_AIRFIELDS.WSSS:airport;
  const personal=req.query?.feed==='fi';
  let radiusKm=200;
  try{
    let payload;
    try{
      payload=await feed.read(Number(origin.lat),Number(origin.lon),regional?120:110,personal);
    }catch(primary){
      // Independently authorized network only. Do not re-hit a throttled provider.
      if(process.env.AIRPLANES_LIVE_ENABLED!=='1'||!legacy.AIRPORTS[icao])throw primary;
      try{
        const backup=await legacy.fetchAirplanesLive(icao,legacy.AIRPORTS[icao].radiusNm);
        payload={...feed.latest(backup),provider:'Airplanes.live'};
        radiusKm=Math.floor(legacy.AIRPORTS[icao].radiusNm*1.852);
      }catch(_){throw primary}
    }
    const aircraft=[];
    const coverage={reportedAircraft:payload.ac.length,withPosition:0,freshPosition:0,
      groundSignal:0,groundWithPosition:0,groundNearChangi:0,taxiing:0,stopped:0,
      nearbyAirborne:0,groundNoPosition:0,sgGround:0,sgTaxiing:0,sgStopped:0,sgClimbing:0,sgDescending:0};
    // ADS-B v2 feeds can report `now` in milliseconds; normalize before constructing ISO dates.
    const rawNow=Number(payload.now);
    const nowMs=Number.isFinite(rawNow)&&rawNow>0?(rawNow>1e11?rawNow:rawNow*1000):Date.now();
    if(!Number.isFinite(nowMs)||Date.now()-nowMs>55000||nowMs>Date.now()+5000)throw new Error('Stale aircraft feed');
    for(const a of payload.ac){
      const groundSignal=a.alt_baro==='ground';
      if(groundSignal)coverage.groundSignal++;
      if(!Number.isFinite(a.lat)||!Number.isFinite(a.lon)){
        if(groundSignal)coverage.groundNoPosition++;
        continue;
      }
      coverage.withPosition++;
      const dist=distanceKm(airport.lat,airport.lon,a.lat,a.lon);
      if(dist>radiusKm+.0001)continue;
      const age=Number(a.seen_pos??a.seen??0);
      if(!Number.isFinite(age)||age<0||Math.max(0,Date.now()-nowMs)+age*1000>60000)continue; // do not show stale positions as live
      coverage.freshPosition++;
      const callsign=String(a.flight||'').trim().toUpperCase().slice(0,14);
      const onGround=groundSignal;
      if(onGround)coverage.groundWithPosition++;
      const speedKt=a.gs!=null&&Number.isFinite(Number(a.gs))?Math.round(Number(a.gs)):null;
      // Surface ADS-B includes stationary aircraft. Previous 1-35kt condition hid
      // aircraft holding short or stopped on the apron. Include all recent on-ground
      // observations near WSSS; do not imply that 'stopped' means ready to depart.
      // This radius is an APPROXIMATE airport area, not a surveyed taxiway polygon.
      const altFt=a.alt_baro!=null&&Number.isFinite(Number(a.alt_baro))?Math.round(Number(a.alt_baro)):null;
      const rawRate=a.baro_rate??a.geom_rate;
      const verticalRateFpm=rawRate!=null&&Number.isFinite(Number(rawRate))?Math.round(Number(rawRate)):null;
      // Nearest Singapore airfield is approximate association, not verified
      // departure/arrival destination. Do NOT infer taxiway or clearance status.
      const nearAirfields=Object.entries(SG_AIRFIELDS).map(([code,field])=>({code,field,km:distanceKm(field.lat,field.lon,a.lat,a.lon)}));
      // Outside Singapore, associate low-altitude/ground positions with the selected
      // airport only when geographically nearby. This is an approximation, never
      // a confirmed airport departure, stand or runway assignment.
      if(icao!=='SGALL'&&!SG_AIRFIELDS[icao])nearAirfields.push({code:icao,field:{name:airport.name,groundRadiusKm:airport.type==='large_airport'?7:4.5,nearRadiusKm:21},km:dist});
      nearAirfields.sort((x,y)=>x.km-y.km);
      const near=nearAirfields[0],nearAirport=near?.code||null;
      const groundAtAirport=!!(onGround&&near&&near.km<=near.field.groundRadiusKm&&Number.isFinite(age)&&age<=100);
      const groundAtChangi=groundAtAirport&&nearAirport==='WSSS';
      const taxiing=groundAtAirport&&Number.isFinite(speedKt)&&speedKt>2&&speedKt<=45;
      const stopped=groundAtAirport&&Number.isFinite(speedKt)&&speedKt<=2;
      const groundUnknown=groundAtAirport&&!Number.isFinite(speedKt);
      const nearbyAirfield=!!(near&&near.km<=near.field.nearRadiusKm&&altFt!==null&&altFt<=8000);
      let trafficPhase='AIRBORNE';
      if(groundAtAirport){
        trafficPhase=taxiing?'TAXIING':stopped?'STOPPED':groundUnknown?'ON GROUND':'GROUND ROLL';
      }else if(!onGround&&nearbyAirfield&&verticalRateFpm!==null){
        trafficPhase=verticalRateFpm<=-250?'DESCENDING':verticalRateFpm>=250?'CLIMBING':'AIRBORNE';
      }else if(onGround){trafficPhase='GROUND POSITION UNASSOCIATED';}
      const groundState=groundAtAirport
        ? (taxiing?'TAXIING (REPORTED MOVEMENT)':stopped?'STOPPED (PARKED / HOLDING UNKNOWN)':groundUnknown?'ON GROUND · SPEED UNKNOWN':'GROUND ROLL')
        : '';
      if(groundAtChangi)coverage.groundNearChangi++;
      if(taxiing&&groundAtChangi)coverage.taxiing++;
      if(stopped&&groundAtChangi)coverage.stopped++;
      if(icao==='WSSS'&&!onGround&&dist<=10)coverage.nearbyAirborne++;
      if(groundAtAirport){coverage.sgGround++;if(taxiing)coverage.sgTaxiing++;if(stopped)coverage.sgStopped++;}
      if(trafficPhase==='CLIMBING')coverage.sgClimbing++;
      if(trafficPhase==='DESCENDING')coverage.sgDescending++;
      aircraft.push({
        hex:String(a.hex||'').slice(0,14),callsign,
        lat:a.lat,lon:a.lon,km:Math.round(dist*10)/10,
        heading:a.track!=null&&Number.isFinite(Number(a.track))?((Math.round(a.track)%360)+360)%360:null,
        altFt:onGround?0:altFt,verticalRateFpm,verticalRate:verticalRateFpm,seenPos:age,
        speedKt,onGround,taxiing,groundAtChangi,stopped,groundUnknown,groundState,
        groundAtAirport,nearAirport,nearAirportName:near?.field.name||null,
        nearAirportKm:near?Math.round(near.km*10)/10:null,
        trafficPhase,phaseEstimated:trafficPhase==='CLIMBING'||trafficPhase==='DESCENDING',
        ageSec:Number.isFinite(age)?Math.max(0,Math.round(age)):null,
        type:String(a.t||'').trim().slice(0,16),
        registration:String(a.r||'').trim().slice(0,16),
        airline:callsign.startsWith('SIA')?'Singapore Airlines':null
      });
    }
    aircraft.sort((a,b)=>a.km-b.km);
    const ttl=Math.max(0,Math.floor(Math.min(personal?14:26,32-(Date.now()-nowMs)/1000)));
    res.setHeader('Cache-Control',personal?'private, no-store':'public, max-age=0, s-maxage='+ttl+', must-revalidate');
    return res.status(200).json({
      airport:{icao,name:airport.name,lat:airport.lat,lon:airport.lon},
      radiusKm,asOf:new Date(nowMs).toISOString(),
      fetchedAt:new Date().toISOString(),provider:payload.provider,
      groundSupplement:icao==='WSSS'&&(!!process.env.ADSBX_API_KEY||process.env.AIRPLANES_LIVE_ENABLED==='1'),
      sourceUrl:payload.provider==='adsb.fi'?'https://adsb.fi/':payload.provider==='Airplanes.live'?'https://airplanes.live/':'https://www.adsb.lol/',
      license:payload.provider==='adsb.lol'?'ODbL-1.0':payload.provider==='adsb.fi'?'Personal, non-commercial use only':'Provider terms',
      aircraft,groundCoverage:coverage,
      coverage:'Volunteer ADS-B coverage: only positioned reports displayed. Climbing/descending near airports suggests possible departure/arrival, not confirmed itinerary or runway clearance.'
    });
  }catch(err){
    const status=err.status===429?429:503,seconds=Math.max(1,Math.ceil(err.retryAfter||20));
    res.setHeader('Retry-After',String(seconds));res.setHeader('Cache-Control','private, no-store');
    return res.status(status).json({error:status===429?'ADS-B request limit reached':'Receiver temporarily unavailable',retryAfter:seconds,provider:personal?'adsb.fi':'adsb.lol'});
  }
};
