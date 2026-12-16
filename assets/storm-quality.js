(function(root){
  'use strict';
  // A time without an explicit offset is not a UTC instant. Do not let
  // the viewer's device zone change how old a cyclone position appears.
  function instant(stamp){return typeof stamp==='string'&&/(?:Z|[+-]\d{2}:?\d{2})$/i.test(stamp)?Date.parse(stamp):NaN;}
  function utcLabel(stamp){const t=instant(stamp);return Number.isFinite(t)?new Date(t).toISOString().slice(0,16).replace('T',' ')+' UTC':'时间未确认';}
  function age(stamp,now){const t=instant(stamp);return Number.isFinite(t)?(now-t)/3600000:Infinity;}
  function fixAgeLabel(stamp,now=Date.now()){
    const elapsed=now-instant(stamp);
    if(!Number.isFinite(elapsed))return '观测时间未确认';
    if(elapsed<0)return '观测时间晚于当前';
    if(elapsed>12*3600000)return '位置已过期';
    const m=Math.floor(elapsed/60000);
    return m===0?'不足1分钟前':(m>=60?Math.floor(m/60)+'小时':'')+(m%60?m%60+'分钟':'')+'前';
  }
  function normalizeSnapshot(raw){
    if(!raw||!Array.isArray(raw.storms)||!Array.isArray(raw.errors))return null;
    if(raw.storms.some(s=>!s||typeof s!=='object'))return null;
    if(raw.providerStatus&&raw.providerUpdated)return raw;
    // Older published files have no independent verified inventory per source.
    // Use dated, observed positives only; an empty legacy file is not an all-clear.
    if(!Array.isArray(raw.sources)||!Number.isFinite(Date.parse(raw.updated)))return null;
    const status={};
    for(const p of ['CMA','NHC'])status[p]=raw.sources.includes(p)&&!raw.errors.some(e=>String(e).startsWith(p))?'partial':'unavailable';
    return {...raw,providerStatus:status,providerUpdated:{CMA:raw.updated,NHC:raw.updated}};
  }
  function forecastPoints(storm,now=Date.now()){
    const points=[];let rejected=0;
    for(const p of Array.isArray(storm.forecast)?storm.forecast:[]){
      if(!p||!Number.isFinite(p.lat)||!Number.isFinite(p.lon)||Math.abs(p.lat)>90||Math.abs(p.lon)>180){rejected++;continue;}
      const base=instant(p.baseTime),lead=p.leadH;
      const explicit=instant(p.time);
      const anchored=Number.isFinite(base)&&Number.isFinite(lead)&&lead>0&&lead<=240;
      const time=anchored?base+lead*3600000:explicit;
      // Never shift an older forecast using the latest observation time.
      if(!Number.isFinite(time)||((p.baseTime!=null||lead!=null)&&!anchored)||(anchored&&(age(p.baseTime,now)<-1||age(p.baseTime,now)>24))||
        (anchored&&Number.isFinite(explicit)&&Math.abs(explicit-time)>1000)||time>now+240*3600000){rejected++;continue;}
      if(time<=now)continue;
      points.push({...p,time:new Date(time).toISOString()});
    }
    points.sort((a,b)=>Date.parse(a.time)-Date.parse(b.time));
    return {points:points.filter((p,i)=>!i||p.time!==points[i-1].time),rejected};
  }
  const noaaPointsUrl='https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather_summary/MapServer/5/query?where=1%3D1&outFields=stormname,stormtype,basin,stormnum,lat,lon,maxwind,mslp,tcdir,tcspd,tau,validtime,idp_filedate,advisnum,tcdvlp&returnGeometry=false&f=json';
  // VALIDTIME is DD/HHMM UTC. The file date anchors the month, never the fix time.
  function fixTime(a,now){
    const fields=/^(\d\d)\/(\d\d)(\d\d)$/.exec(a.validtime);
    if(!fields||!Number.isFinite(a.idp_filedate)||a.idp_filedate>now+3600000||
       now-a.idp_filedate>12*3600000||+fields[2]>23||+fields[3]>59)return null;
    const ref=new Date(a.idp_filedate);
    for(const delta of [-1,0,1]){
      const t=Date.UTC(ref.getUTCFullYear(),ref.getUTCMonth()+delta,+fields[1],+fields[2],+fields[3]);
      if(new Date(t).getUTCDate()===+fields[1]&&Math.abs(t-a.idp_filedate)<=12*3600000&&
         t<=now&&now-t<=12*3600000)return t;
    }
    return null;
  }
  function noaaTracks(payload,parse,now){
    if(!Array.isArray(payload?.features)||payload.error||payload.exceededTransferLimit)return null;
    const within=(x,min,max)=>Number.isFinite(x)&&x>=min&&x<=max?x:null;
    const groups=new Map(),storms=new Map();
    for(const row of payload.features){
      const a=row?.attributes;
      if(!a||!['AL','EP','CP'].includes(a.basin)||!Number.isInteger(a.stormnum)||!within(a.stormnum,1,99)||
         !/^\d{1,3}[a-z]?$/i.test(a.advisnum)||within(a.lat,-90,90)==null||within(a.lon,-180,180)==null||
         !Number.isInteger(a.tau)||within(a.tau,0,120)==null)continue;
      const key=[a.basin,a.stormnum,a.advisnum].join(':');
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(a);
    }
    for(const points of groups.values()){
      const centers=points.filter(a=>a.tau===0);
      if(centers.length!==1)continue;
      const a=centers[0],base=fixTime(a,now);
      if(base==null||!['TS','TD','HU','MH','PTC','SD','SS'].includes(a.stormtype))continue;
      const id=a.basin.toLowerCase()+String(a.stormnum).padStart(2,'0')+new Date(base).getUTCFullYear();
      const point=(p,time)=>parse({id,name:typeof p.stormname==='string'?p.stormname:id,
        latitudeNumeric:p.lat,longitudeNumeric:p.lon,classification:p.stormtype,
        lastUpdate:new Date(time).toISOString(),intensity:within(p.maxwind,0,250),
        pressure:within(p.mslp,800,1100),movementDir:within(p.tcdir,0,360),movementSpeed:within(p.tcspd,0,150)});
      const storm=point(a,base);
      storm.dataSource='NOAA 路径';
      storm.track[0]={...storm.track[0],kind:'noaa-center',pressure:storm.pressure,gradeZh:storm.gradeZh};
      for(const p of points){
        if(!p.tau)continue;
        const time=base+p.tau*3600000;
        const iso=new Date(time).toISOString();
        if(p.validtime!==iso.slice(8,10)+'/'+iso.slice(11,13)+iso.slice(14,16))continue;
        const f=point(p,time);
        storm.forecast.push({...f.track[0],kind:'forecast',gradeZh:f.gradeZh,pressure:f.pressure,baseTime:storm.time,leadH:p.tau});
      }
      storm.forecast=forecastPoints(storm,now).points;
      storm.ageHours=age(storm.time,now);
      if(!storms.has(id)||instant(storms.get(id).time)<base)storms.set(id,storm);
    }
    return {storms:[...storms.values()],empty:payload.features.length===0};
  }
  function supplementNoaa(quality,tracks,snapshot){
    if(!tracks||quality.status.NHC==='live')return;
    let added=0;
    for(const storm of tracks.storms){
      const at=quality.storms.findIndex(s=>s.id===storm.id);
      // A path may linger after the storm has left a verified inventory.
      if(at<0&&quality.status.NHC==='snapshot'&&instant(snapshot?.providerUpdated?.NHC)>=instant(storm.time))continue;
      if(at<0)quality.storms.push(storm);
      else if(instant(quality.storms[at].time)<instant(storm.time))quality.storms[at]=storm;
      else continue;
      added++;
    }
    if(added){
      quality.status.NHC='partial';quality.complete=false;
      quality.notes.push('NOAA 路径补充 '+added+' 个气旋，非完整活动清单');
    }else if(tracks.empty&&quality.status.NHC==='unavailable'){
      quality.notes.push('NOAA 未返回路径，活动状态未知');
    }
  }
  function merge(live,snapshot,now=Date.now()){
    const storms=[],notes=[],status={};
    const recent=stamp=>age(stamp,now)>=-1&&age(stamp,now)<=3;
    const validPosition=s=>age(s.time,now)>=-1&&age(s.time,now)<=12&&Number.isFinite(s.lat)&&Number.isFinite(s.lon)&&Math.abs(s.lat)<=90&&Math.abs(s.lon)<=180;
    for(const provider of ['CMA','NHC']){
      const result=live[provider];
      const freshLive=Array.isArray(result);
      const partialLive=!freshLive&&result&&Array.isArray(result.storms)&&Array.isArray(result.activeIds);
      // A null per-provider time means "never verified", not the file timestamp.
      const sourceStamp=snapshot?.providerUpdated?snapshot.providerUpdated[provider]:snapshot?.updated;
      const snapshotOk=recent(sourceStamp)&&!(snapshot?.errors||[]).some(x=>String(x).startsWith(provider))&&(!snapshot?.providerStatus?.[provider]||snapshot.providerStatus[provider]==='available');
      const partialSnapshot=snapshot?.providerStatus?.[provider]==='partial';
      const snapshotRows=(snapshot?.storms||[]).filter(s=>s.provider===provider);
      const fallback=snapshotRows.filter(s=>(snapshotOk||partialSnapshot)&&recent(s.fetchedAt||sourceStamp));
      // An empty successful response is authoritative; never resurrect old storms.
      let rows=null;
      if(freshLive){rows=result.map(s=>({...s,dataSource:'源站'}));status[provider]='live';}
      else if(partialLive){
        const ids=new Set(result.storms.map(s=>s.id)),active=new Set(result.activeIds);
        rows=result.storms.filter(s=>active.has(s.id)).map(s=>({...s,dataSource:'源站'}));
        rows.push(...fallback.filter(s=>active.has(s.id)&&!ids.has(s.id)).map(s=>({...s,dataSource:'快照补充'})));
        status[provider]='partial';notes.push(provider+' 部分详情未更新，保留有效资料；不能据此判断全部活动状态');
      }else if(snapshotOk){
        rows=fallback.map(s=>({...s,dataSource:'快照'}));status[provider]='snapshot';
        if(fallback.length!==snapshotRows.length){status[provider]='partial';notes.push(provider+' 部分详情下载时间已过期，未作为当前资料展示');}
      }
      else if(partialSnapshot&&(recent(sourceStamp)||recent(snapshot.providerInventory?.[provider]?.updated)||fallback.length)){
        const inventory=snapshot?.providerInventory?.[provider];
        rows=fallback.filter(s=>!inventory||!recent(inventory.updated)||!Array.isArray(inventory.ids)||inventory.ids.includes(s.id)).map(s=>({...s,dataSource:'部分快照'}));
        status[provider]='partial';notes.push(provider+' 快照更新不完整，仅显示仍在有效期内的资料');
      }
      if(!rows){
        status[provider]='unavailable';
        const minutes=Math.floor(age(sourceStamp,now)*60);
        const reason=Number.isFinite(minutes)&&age(sourceStamp,now)>3
          ? '快照距今'+Math.floor(minutes/60)+'小时'+(minutes%60?minutes%60+'分钟':'')+'，已过期'
          : '数据缺失或时间未确认';
        notes.push(provider+' '+reason+'，当前活动状态未知');
        continue;
      }
      let excluded=0;
      for(let s of rows){
        if(s.status && s.status!=='start')continue;
        // Respect the live inventory. Only recover an unusable fix for the same active ID.
        if(s.dataSource==='源站' && s.id && !validPosition(s)){
          const fix=fallback.find(x=>x.id===s.id && (!x.status||x.status==='start') && validPosition(x));
          if(fix){s={...fix,dataSource:'快照补充'};status[provider]='partial';notes.push(provider+' 源站位置无效，已使用有效快照位置；以标注的观测时间为准');}
        }
        const hours=age(s.time,now);
        if(!validPosition(s)){excluded++;continue;}
        const forecast=forecastPoints(s,now);
        storms.push({...s,ageHours:hours,forecast:forecast.points,forecastNote:forecast.rejected?'部分预报缺少可靠起报时间或已失效，未展示对应路径':''});
        if(forecast.rejected)notes.push(provider+' '+(s.nameZh||s.nameEn||s.id||'气旋')+' 的部分未来路径时效无法确认');
      }
      if(excluded){status[provider]='partial';notes.push(provider+' 有'+excluded+'条过期/无有效时空信息的资料，未作为当前台风展示');}
    }
    return {storms,notes,status,complete:Object.values(status).every(s=>s==='live'||s==='snapshot')};
  }
  const coverageNote='台风资料源为 CMA / NHC，尚非全球所有洋区完整覆盖；未接入或缺失资料不能理解为没有台风。';
  root.StormQuality={merge,age,fixAgeLabel,utcLabel,forecastPoints,coverageNote,normalizeSnapshot,noaaPointsUrl,noaaTracks,supplementNoaa};
})(typeof window!=='undefined'?window:globalThis);
