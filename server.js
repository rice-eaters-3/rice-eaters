'use strict';
// One server for the app library, solo Mars saves, and realtime mystery rooms.
// Node.js 20.12+; no npm packages or external services required.
require('./private/load-env.js').loadEnv();
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {requireOperator}=require('./private/studio-auth.js');
const d1Case = require('./mystery-content/d1-gaming.case.json');
const actionEngine = require('./mystery-content/action-engine.js');
const endingEngine = require('./apps/murder-mystery/ending-engine.js');
const mapDirection = require('./apps/murder-mystery/map-direction.js');
const clueFront = require('./apps/murder-mystery/clue-front.js');
const privateMysteries = {
  'midnight-manor':require('./mystery-content/midnight-manor.js'),
  'd1-crown-of-ashes':{...d1Case.game,spawn:d1Case.spawn},
  ...Object.fromEntries([
    'cruel-heart-island','neon-memory-quarantine','stellar-academy-first-case',
    'jeju-lab-conference','multiplayer-test'
  ].map(id=>{
    const pkg=require('./mystery-content/'+id+'.case.json');
    return [id,{...pkg.game,spawn:pkg.spawn}];
  }))
};

const ROOT = __dirname;
// Railway volumes expose this automatically; DATA_DIR can override for other hosts.
const DATA_DIR = path.resolve(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || path.join(ROOT, 'data'));
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOG_FILE = path.join(DATA_DIR, 'activity.jsonl');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
function voiceIceServers(){
  try{
    const configured=JSON.parse(process.env.WEBRTC_ICE_SERVERS_JSON||'[]');
    if(Array.isArray(configured)&&configured.length&&configured.every(s=>s&&s.urls))return configured;
  }catch(e){console.warn('[voice] invalid WEBRTC_ICE_SERVERS_JSON; using public STUN only');}
  return [{urls:'stun:stun.l.google.com:19302'}];
}
const VOICE_ICE_SERVERS=voiceIceServers();
const VOICE_ICE_POLICY=process.env.WEBRTC_ICE_TRANSPORT_POLICY==='relay'?'relay':'all';
fs.mkdirSync(DATA_DIR, {recursive: true});
const live2dService = require('./private/live2d/service.js').createService({dataDir:DATA_DIR});

const STORIES = require('./mystery-content/stories.js');
const validateMystery = require('./mystery-content/validate.js').validate;
function storyById(id){return STORIES.find(s=>s.id===id)||db.customStories?.[id]?.story||null;}
// Only the built-in QA case has a variable cast. Normal stories retain their full cast.
function storyForRoom(room){
  const story=storyById(room.storyId);
  if(story.id!=='multiplayer-test')return story;
  const count=Number.isInteger(room.targetPlayers)&&room.targetPlayers>=3&&room.targetPlayers<=7?room.targetPlayers:7;
  return {...story,players:count,characters:story.characters.slice(0,count)};
}
const cleanName = (name) => typeof name === 'string' ? name.trim().replace(/\s+/g,' ').slice(0,18) : '';
const randomId = (n=20) => crypto.randomBytes(n).toString('hex');
const readState = () => {
  try {
    const parsed=JSON.parse(fs.readFileSync(STATE_FILE,'utf8'));
    return {rooms:parsed.rooms||{},sessions:parsed.sessions||{},mars:parsed.mars||{},customStories:parsed.customStories||{}};
  } catch(e) {
    if(e.code==='ENOENT') return {rooms:{},sessions:{},mars:{},customStories:{}};
    throw e; // never silently overwrite a corrupted save
  }
};
const db=readState();
const streams=new Map();
// Polling presence is required for Cloudflare Quick Tunnels, which do not support SSE.
// This map is intentionally ephemeral; an online player must have a live connection
// or have fetched their room recently.
const recentPresence=new Map();
const lastMoves=new Map(); // per-session movement cooldown; never persisted
const signals=new Map(); // ephemeral targeted WebRTC signaling; never persisted
const reservationTtl=90000;
const phaseDefault={synopsis:5,characters:5,study:20,investigation1:20,discussion1:15,
  investigation2:20,discussion2:20,action:10,ending:15};
function gameFor(room){
  const game=privateMysteries[room.storyId]||db.customStories?.[room.storyId]?.game||{};
  if(room.storyId!=='multiplayer-test')return game;
  const cast=new Set(storyForRoom(room).characters.map(c=>c.id));
  return {...game,investigation:{...game.investigation,cards:game.investigation.cards.filter(c=>!c.owner||cast.has(c.owner))}};
}
function floorsFor(room){const g=gameFor(room);return g.floors|| (g.floorplan?[{...g.floorplan,id:'ground',portals:[]}]:[])}
function floorFor(room,id){return floorsFor(room).find(f=>f.id===id)}
function positionFor(room,p){const pos=room.mapPositions?.[p.id];return pos?{floor:pos.floor||'ground',x:pos.x,y:pos.y}:null}
function doorState(room,floor,door){
  const key=floor.id+':'+door.id;
  const unlocked=!door.locked||!!room.openDoors?.[key]||!!room.unlockedDoors?.[key];
  const isOpen=room.doorStates?.[key]?.open??(room.openDoors?.[key]?true:door.closed===false);
  return {locked:!unlocked,open:unlocked&&!!isOpen};
}
const ADVANCE_NEXT={synopsis:'characters',characters:'study',study:'investigation1',
  investigation1:'discussion1',discussion1:'investigation2',
  investigation2:'discussion2',discussion2:'action',action:'ending'};
const INVESTIGATION_PHASES=['investigation1','investigation2'];
const PLAY_PHASES=['study','investigation1','discussion1','investigation2','discussion2','action','ending'];
const POST_INVESTIGATION_PHASES=['investigation1','discussion1','investigation2','discussion2','action','ending'];
function phaseReadiness(room){
  const next=ADVANCE_NEXT[room.phase]||null;
  const ready=room.phase==='synopsis'?room.players.filter(p=>p.read).length:
    room.phase==='characters'?room.players.filter(p=>p.characterId).length:
    room.phase==='study'?room.players.filter(p=>p.studyReady).length:
    next?room.players.filter(p=>room.advanceVotes?.[p.id]===true).length:0;
  return {next,ready,total:room.players.length,canAdvance:!!next&&
    room.players.length===storyForRoom(room).players&&ready===room.players.length&&
    (room.phase!=='action'||!gameFor(room).action||room.actions?.done===true)&&
    (room.phase!=='discussion2'||room.verdict?.resolved===true)};
}
function ballotView(room,member){
  const v=room.verdict||{};
  return {round:v.round||1,myVote:Object.hasOwn(v.ballots||{},member.id)?v.ballots[member.id]:undefined,
    eligible:v.tiedCandidates||[null,...room.players.filter(p=>p.characterId&&!endingStatus(room).dead.includes(p.characterId))
      .map(p=>p.characterId)],resolved:!!v.resolved,
    results:v.history||[],waitingFor:(room.players||[]).filter(p=>p.characterId&&!Object.hasOwn(v.ballots||{},p.id)).length};
}
function recordNotification(room,playerId,type,text){
  const player=room.players.find(p=>p.id===playerId);if(!player)return;
  player.notifications||=[];
  player.notifications.push({id:randomId(6),type,text,at:Date.now()});
  if(player.notifications.length>20)player.notifications.splice(0,player.notifications.length-20);
}
function occupantCount(room,pos,exceptId){
  return room.players.filter(p=>p.id!==exceptId&&positionFor(room,p)?.floor===pos.floor
    &&positionFor(room,p)?.x===pos.x&&positionFor(room,p)?.y===pos.y).length;
}
function tilePlayers(room,pos){return room.players.filter(p=>{const q=positionFor(room,p);
  return q?.floor===pos.floor&&q.x===pos.x&&q.y===pos.y;})}
function activeReservation(room,id){
  const r=room.investigation?.reserved?.[id];
  if(r&&r.expiresAt>Date.now())return r;
  if(r)delete room.investigation.reserved[id];
  return null;
}
function cardUnlocked(card,room){
  if(card.availableFromPhase==='investigation2'&&
    !['investigation2','discussion2','action','ending'].includes(room.phase))return false;
  return (card.requires||[]).every(id=>room.investigation?.discovered?.[id]?.length);
}
// Legacy room migration: prior versions stored discovery history, but not card
// ownership. Create one holding per original discovery, once per saved game.
function exchangeFor(room){
  const inv=room.investigation;
  if(!inv)return null;
  if(!Array.isArray(inv.holdings)){
    inv.holdings=Object.entries(inv.discovered||{}).flatMap(([cardId,found])=>
      (Array.isArray(found)?found:[]).filter(r=>room.players.some(p=>p.id===r.playerId))
        .map(r=>({id:randomId(8),cardId,ownerId:r.playerId,createdAt:r.at||Date.now()})));
  }
  inv.publicCards||={};
  inv.selectiveShares||=[];
  inv.offers||=[];
  inv.tokens||={};
  inv.collected||={};
  inv.reserved||={};
  inv.discovered||={};
  return inv;
}
function sameTile(room,a,b){
  if(!a||!b||a===b)return false;
  const x=positionFor(room,a),y=positionFor(room,b);
  return !!(x&&y&&x.floor===y.floor&&x.x===y.x&&x.y===y.y);
}
function pruneExchanges(room){
  const inv=exchangeFor(room);
  if(!inv)return;
  inv.selectiveShares=inv.selectiveShares.filter(x=>{
    const owner=room.players.find(p=>p.id===x.ownerId);
    const receiver=room.players.find(p=>p.id===x.toId);
    const pos=owner&&positionFor(room,owner);
    return owner&&receiver&&inv.holdings.some(h=>h.id===x.holdingId&&h.ownerId===owner.id)&&
      sameTile(room,owner,receiver)&&pos.floor===x.floor&&pos.x===x.x&&pos.y===x.y;
  });
  inv.offers=inv.offers.filter(o=>{
    const from=room.players.find(p=>p.id===o.fromId),to=room.players.find(p=>p.id===o.toId);
    const pos=from&&positionFor(room,from);
    return from&&to&&o.expiresAt>Date.now()&&sameTile(room,from,to)&&
      pos.floor===o.floor&&pos.x===o.x&&pos.y===o.y&&
      (o.type==='card'?inv.holdings.some(h=>h.id===o.holdingId&&h.ownerId===from.id):
        Number.isInteger(o.amount)&&o.amount>0);
  });
}
function investigationView(room,member){
  if(!member||!POST_INVESTIGATION_PHASES.includes(room.phase))return null;
  const spec=gameFor(room).investigation;
  const data=exchangeFor(room);
  if(!spec||!data)return null;
  pruneExchanges(room);
  const frontTitles=clueFront.labels(spec.cards,storyForRoom(room).characters,floorsFor(room));
  const sequence=clueFront.sequenceAfter(spec.cards,floorsFor(room));
  const discovered=data.discovered||{};
  const held=data.holdings.filter(h=>h.ownerId===member.id);
  const nearby=tilePlayers(room,positionFor(room,member)||{floor:null,x:-1,y:-1})
    .filter(p=>p.id!==member.id).map(p=>({id:p.id,name:p.name}));
  const cards=spec.cards.flatMap(card=>{
    if(clueFront.isConcealedCard(card,floorsFor(room),(f,d)=>doorState(room,f,d)))return [];
    const owned=held.filter(h=>h.cardId===card.id);
    const shares=data.selectiveShares.filter(x=>x.toId===member.id&&
      data.holdings.some(h=>h.id===x.holdingId&&h.cardId===card.id));
    const globallyPublic=!!data.publicCards[card.id];
    const canRead=owned.length>0||shares.length>0||globallyPublic;
    const unlocked=cardUnlocked(card,room);
    const previous=sequence[card.id];
    const sequenceLocked=!!previous&&!(discovered[previous]||[]).length;
    const placeLimitReached=clueFront.placeInvestigationUsed(
      spec.cards,floorsFor(room),discovered,member.id,room.phase,card);
    const personLimitReached=card.type==='belonging'&&clueFront.personalInvestigationUsed(
      spec.cards,discovered,member.id,room.phase,card.owner);
    if(!unlocked&&card.visibility==='hidden'&&!canRead)return [];
    const found=discovered[card.id]||[],reservation=activeReservation(room,card.id);
    return [{
      id:card.id,frontTitle:frontTitles[card.id],
      title:canRead?card.title:null,subtitle:canRead?card.subtitle:null,type:card.type,
      location:card.location||null,locked:!unlocked||sequenceLocked,
      sequenceLocked,sequenceAfter:sequenceLocked?frontTitles[previous]:null,
      personLimitReached,placeLimitReached,
      requiresPresence:card.requiresPresence===true,
      atLocation:!!(card.location&&positionFor(room,member)?.floor===card.location.floor&&
        positionFor(room,member)?.x===card.location.x&&positionFor(room,member)?.y===card.location.y),
      excluded:card.owner===member.characterId||(card.blockedFor||[]).includes(member.characterId),
      taken:found.length>0&&!card.repeatable,repeatable:!!card.repeatable,
      transferable:card.transferable!==false,public:globallyPublic,
      heldByMe:owned.length,sharedToMe:shares.length>0,
      reservedBy:reservation?.playerId||null,
      acquiredBy:found.map(f=>f.playerId),
      revealed:canRead?[{at:data.publicCards[card.id]?.at||found[0]?.at||Date.now(),
        back:card.back,grant:card.grant||null,
        insight:card.insights?.[member.characterId]||null}]:[]
    }];
  });
  const myCards=held.flatMap(h=>{
    const card=spec.cards.find(c=>c.id===h.cardId);
    return card?[{id:h.id,cardId:h.cardId,title:card.title,subtitle:card.subtitle,
      back:card.back,transferable:card.transferable!==false,
      insight:card.insights?.[member.characterId]||null,
      public:!!data.publicCards[card.id],
      sharedWith:data.selectiveShares.filter(x=>x.holdingId===h.id)
        .map(x=>({id:x.toId,name:room.players.find(p=>p.id===x.toId)?.name||''}))}]:[];
  });
  return {
    tokens:data.tokens[member.id]??0,totalTokens:spec.tokensPerPlayer,
    canInvestigate:INVESTIGATION_PHASES.includes(room.phase),
    cards,myCards,nearby,
    incomingOffers:data.offers.filter(o=>o.toId===member.id).map(o=>{
      const card=o.type==='card'?spec.cards.find(c=>c.id===data.holdings.find(h=>h.id===o.holdingId)?.cardId):null;
      return {id:o.id,type:o.type,amount:o.amount||null,cardTitle:card?frontTitles[card.id]:null,
        fromName:room.players.find(p=>p.id===o.fromId)?.name||'',expiresAt:o.expiresAt};
    }),
    outgoingOffers:data.offers.filter(o=>o.fromId===member.id)
      .map(o=>({id:o.id,type:o.type,toName:room.players.find(p=>p.id===o.toId)?.name||'',
        amount:o.amount||null,expiresAt:o.expiresAt})),
    collected:data.collected?.[member.id]||[]
  };
}
function whisperState(room){
  room.whispers ||= {groups:[],proposals:[]};
  return room.whispers;
}
function pruneWhispers(room){
  const ws=whisperState(room);
  for(const g of ws.groups){
    g.members=g.members.filter(id=>{
      const p=room.players.find(v=>v.id===id);
      const pos=p&&positionFor(room,p);
      return pos&&pos.floor===g.floor&&pos.x===g.x&&pos.y===g.y;
    });
  }
  ws.groups=ws.groups.filter(g=>g.members.length>=2);
  ws.proposals=ws.proposals.filter(v=>v.expiresAt>Date.now()&&
    [...new Set([...v.voters,v.candidate])].every(id=>{
      const p=room.players.find(z=>z.id===id),pos=p&&positionFor(room,p);
      return pos&&pos.floor===v.floor&&pos.x===v.x&&pos.y===v.y;
    }));
}
function publicWhispers(room,member){
  pruneWhispers(room);
  const ws=whisperState(room);
  return {
    groups:ws.groups.map(g=>({id:g.id,members:g.members,floor:g.floor,x:g.x,y:g.y})),
    proposals:ws.proposals.filter(p=>member&&[...p.voters,p.candidate].includes(member.id))
      .map(p=>({id:p.id,kind:p.kind,candidate:p.candidate,voters:p.voters,yes:p.yes,
        floor:p.floor,x:p.x,y:p.y,expiresAt:p.expiresAt}))
  };
}
function phaseChange(room,phase,sid){
  room.phase=phase;room.phaseStartedAt=Date.now();
  room.advanceVotes={};
  if(phase==='discussion2')room.verdict={round:1,ballots:{},history:[],resolved:false,tiedCandidates:null,goals:{},statuses:{}};
  if(phase==='ending'&&room.verdict?.arrestedCharacterId&&
    endingStatus(room).dead.includes(room.verdict.arrestedCharacterId)){
    room.verdict.arrestedCharacterId=null;
  }
  if(room.investigation&&!INVESTIGATION_PHASES.includes(phase)){
    room.investigation.selectiveShares=[];
    room.investigation.offers=[];
    room.investigation.reserved={};
  }
  logActivity('phase_'+phase,sid,{room:room.id});
}
const PRESENCE_TTL_MS=30000;
function touchPresence(room, sid){
  let members=recentPresence.get(room.id);
  if(!members){members=new Map();recentPresence.set(room.id,members)}
  members.set(sid,Date.now());
}
const now=()=>new Date().toISOString();
function persist(){
  const tmp=STATE_FILE+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db,null,2),{mode:0o600});
  fs.renameSync(tmp,STATE_FILE);
}
function logActivity(action, sessionId, detail={}){
  const entry={at:now(),action,user:sessionId.slice(0,12),...detail};
  fs.appendFileSync(LOG_FILE,JSON.stringify(entry)+'\n',{mode:0o600});
  console.log('[activity]',JSON.stringify(entry));
}
function fail(status,message){const e=new Error(message);e.status=status;throw e;}
function sessionFor(req,res){
  const cookie=String(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('rice_session='));
  const token=cookie && cookie.slice('rice_session='.length);
  if(token && /^[a-f0-9]{40}$/.test(token) && db.sessions[token]) return token;
  const id=randomId();
  db.sessions[id]={createdAt:now()};
  persist();
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto']==='https';
  res.setHeader('Set-Cookie','rice_session='+id+'; Path=/; HttpOnly; SameSite=Lax'+(secure?'; Secure':''));
  logActivity('session_created',id);
  return id;
}
function json(res,status,data){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(data));
}
function requestBody(req,maxBytes=1024*1024){
  if(!String(req.headers['content-type']||'').startsWith('application/json')) fail(415,'JSON 요청만 지원합니다.');
  return new Promise((resolve,reject)=>{
    let size=0;const parts=[];
    req.on('data',chunk=>{
      size+=chunk.length;
      if(size>maxBytes){reject(Object.assign(new Error('요청 크기 제한을 초과했습니다.'),{status:413}));req.resume();return;}
      parts.push(chunk);
    });
    req.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(parts).toString('utf8')))}catch(e){reject(Object.assign(new Error('잘못된 JSON입니다.'),{status:400}))}});
    req.on('error',reject);
  });
}
function ownedPlayer(room,sid){
  const player=room.players.find(p=>p.sid===sid);
  if(!player)fail(403,'먼저 이 방에 참가해주세요.');
  return player;
}
function roomOrFail(id){
  const room=db.rooms[id];
  if(!room) fail(404,'방을 찾을 수 없습니다.');
  return room;
}
function online(room,p){
  return !!streams.get(room.id)?.get(p.sid)?.size ||
    Date.now()-(recentPresence.get(room.id)?.get(p.sid)||0)<PRESENCE_TTL_MS;
}
function publicStory(story){
  return {id:story.id,victim:story.victim,artTheme:story.artTheme||'',title:story.title,subtitle:story.subtitle,teaser:story.teaser,genre:story.genre,minutes:story.minutes,players:story.players,...(story.testOnly?{testOnly:true,minPlayers:story.minPlayers,maxPlayers:story.maxPlayers}:{})};
}
function endingStatus(room){
  const toCharacter=ids=>(ids||[]).map(id=>room.players.find(p=>p.id===id)?.characterId).filter(Boolean);
  const result={dead:toCharacter(room.actions?.dead),
    restrained:toCharacter(room.actions?.restrained),escaped:toCharacter(room.actions?.escaped)};
  // Authoritative action outcomes remain intact. Host corrections are applied
  // only to the epilogue snapshot and can be reset to automatic resolution.
  for(const [id,status] of Object.entries(room.verdict?.statuses||{})){
    if(!room.players.some(p=>p.characterId===id))continue;
    for(const list of Object.values(result)){
      const index=list.indexOf(id);if(index>=0)list.splice(index,1);
    }
    if(['dead','restrained','escaped'].includes(status))result[status].push(id);
  }
  return result;
}
function roomView(room,sid){
  const story=storyForRoom(room),game=gameFor(room);
  const member=room.players.find(p=>p.sid===sid),isMember=!!member;
  const char=member&&story.characters.find(c=>c.id===member.characterId);
  const notes=isMember&&PLAY_PHASES.includes(room.phase)&&char?game.booklets?.[char.id]:null;
  const booklet=notes?{
    basic:{id:char.id,name:char.name,role:char.role,hint:char.hint,symbol:char.symbol,accent:char.accent},
    background:notes.background,timeline:notes.timeline,inventory:notes.inventory,
    culprit:notes.culprit,objectives:notes.objectives,notes:notes.notes,
    actionOrder:game.action?.order?.indexOf(char.id)+1||null,
    actionNotes:notes.actionNotes||null,
    actionAbilities:game.action?.roles?.[char.id]||[],
    shared:{synopsis:story.synopsis,characters:story.characters}
  }:null;
  const myPos=member&&positionFor(room,member);
  const floor=myPos&&floorFor(room,myPos.floor);
  const visibleFloor=floor&&clueFront.playerFloor(floor,(f,d)=>doorState(room,f,d));
  const map=visibleFloor&&PLAY_PHASES.includes(room.phase)?{
    title:visibleFloor.title,legend:visibleFloor.legend,tiles:visibleFloor.tiles,rooms:visibleFloor.rooms,objects:visibleFloor.objects||[],
    floorId:visibleFloor.id,floors:floorsFor(room).map(f=>({id:f.id,title:f.title})),
    portals:visibleFloor.portals||[],areas:visibleFloor.areas||[],
    doors:(visibleFloor.doors||[]).map(d=>({
      id:d.id,name:d.name,x:d.x,y:d.y,
      ...doorState(room,floor,d),requiresItem:d.requiresItem||null
    })),
    capacity:game.investigation?.maxTileOccupants||3,
    avatars:room.players.filter(p=>p.characterId&&positionFor(room,p)?.floor===floor.id).map(p=>{
      const c=story.characters.find(ch=>ch.id===p.characterId);
      return {id:p.id,name:p.name,characterId:p.characterId,characterName:c.name,
        symbol:c.symbol,accent:c.accent,facing:mapDirection.facing(room.mapFacings?.[p.id]),...positionFor(room,p)};
    })
  }:null;
  const castingFloor=isMember&&room.phase==='characters'?floorsFor(room)[0]:null;
  const showVerdict=isMember&&['discussion2','action','ending'].includes(room.phase);
  const statuses=showVerdict?endingStatus(room):null;
  const arrested=room.verdict?.arrestedCharacterId||null;
  return {
    code:room.id,phase:room.phase,story:publicStory(story),
    voiceIceServers:isMember?VOICE_ICE_SERVERS:undefined,
    voiceIceTransportPolicy:isMember?VOICE_ICE_POLICY:undefined,
    castingMap:castingFloor?{title:castingFloor.title,tiles:castingFloor.tiles}:null,
    progress:phaseReadiness(room),
    advanceVotes:isMember?Object.fromEntries(room.players.map(p=>[p.id,room.advanceVotes?.[p.id]===true])):null,
    clock:room.gameStartedAt?{gameStartedAt:room.gameStartedAt,
      phaseStartedAt:room.phaseStartedAt||room.gameStartedAt,
      phaseMinutes:{...phaseDefault,...(game.phaseMinutes||{})},
      serverNow:Date.now()}:null,
    hostId:room.players.find(p=>p.sid===room.host)?.id||null,
    me:member?.id||null,
    players:room.players.map(p=>({id:p.id,name:p.name,read:!!p.read,
      studyReady:!!p.studyReady,characterId:!['lobby','synopsis'].includes(room.phase)?p.characterId:null,
      online:online(room,p),position:isMember?positionFor(room,p):null,
      facing:isMember&&positionFor(room,p)?mapDirection.facing(room.mapFacings?.[p.id]):null})),
    synopsis:isMember&&room.phase!=='lobby'?story.synopsis:null,
    characters:isMember&&!['lobby','synopsis'].includes(room.phase)?story.characters:null,
    booklet,map,investigation:investigationView(room,member),
    action:isMember&&['action','ending'].includes(room.phase)&&room.actions?
      actionEngine.view(room,member,game):null,
    notifications:isMember?(member.notifications||[]).slice(-12):null,
    verdict:showVerdict?{
      isHost:room.host===sid,
      arrestedCharacterId:statuses.dead.includes(arrested)?null:arrested,
      ballot:ballotView(room,member),
      candidates:room.players.filter(p=>p.characterId).map(p=>({
        id:p.characterId,name:story.characters.find(c=>c.id===p.characterId)?.name||p.name,
        dead:statuses.dead.includes(p.characterId)}))
    }:null,
    ending:isMember&&room.phase==='ending'&&char?
      endingEngine.summary(story,game,room.verdict||{},statuses,char.id,room.host===sid):null,
    whispers:isMember&&PLAY_PHASES.includes(room.phase)?publicWhispers(room,member):null
  };
}

function sendState(room){
  const peers=streams.get(room.id);
  if(!peers)return;
  for(const [sid,connections] of peers){
    const payload='event: state\ndata: '+JSON.stringify(roomView(room,sid))+'\n\n';
    for(const res of connections){try{res.write(payload)}catch(e){/* closed */}}
  }
}
function subscribe(req,res,room,sid){
  res.writeHead(200,{
    'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-transform',
    'Connection':'keep-alive','X-Accel-Buffering':'no'
  });
  res.write('retry: 2000\n\n');
  let peers=streams.get(room.id);
  if(!peers){peers=new Map();streams.set(room.id,peers)}
  let own=peers.get(sid);
  if(!own){own=new Set();peers.set(sid,own)}
  own.add(res);
  touchPresence(room,sid);
  sendState(room);
  const ping=setInterval(()=>{try{res.write(': heartbeat\n\n')}catch(e){}},20000);
  res.on('close',()=>{
    clearInterval(ping);
    own.delete(res);
    if(!own.size)peers.delete(sid);
    if(!peers.size)streams.delete(room.id);
    sendState(room);
  });
}
function roomCode(){
  const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let id;
  do{id=Array.from(crypto.randomBytes(6),b=>alphabet[b%alphabet.length]).join('')}while(db.rooms[id]);
  return id;
}
function validateOrigin(req){
  const origin=req.headers.origin;
  if(origin && origin!==('http://'+req.headers.host) && origin!==('https://'+req.headers.host)) fail(403,'다른 출처의 요청은 허용되지 않습니다.');
}
async function api(req,res,url,sid){
  const pathname=url.pathname;
  if(pathname.startsWith('/api/novels/'))return require('./private/novels.js').handle(req,res,url,{DATA_DIR,json,fail,requestBody});
  if(pathname.startsWith('/api/live2d/')){
    requireOperator(req,res);
    return live2dService.handle(req,res,url,sid);
  }
  if(pathname==='/api/editor'||pathname.startsWith('/api/editor/')){
    requireOperator(req,res);
    if(!['GET','HEAD'].includes(req.method)){validateOrigin(req);if(req.headers['sec-fetch-site']==='cross-site')fail(403,'다른 출처의 요청은 허용되지 않습니다.');}
  }
  if(req.method==='GET'&&pathname==='/api/stories')
    return json(res,200,{stories:[...STORIES,...Object.values(db.customStories).map(v=>v.story)].map(publicStory)});
  // Preview sources contain every character secret and clue back. Expose them
  // only after operator authentication, including through a public tunnel.
  if(req.method==='GET'&&pathname==='/api/editor/test-library'){
    const builtins=STORIES.map(s=>({id:s.id,title:s.title,players:s.players,source:'built-in'}));
    const own=Object.entries(db.customStories)
      .map(([id,v])=>({id,title:v.story.title,players:v.story.players,source:'published'}));
    return json(res,200,{stories:[...builtins,...own]});
  }
  const testCase=pathname.match(/^\/api\/editor\/test-case\/([a-z0-9-]+)$/);
  if(req.method==='GET'&&testCase){
    const storyId=testCase[1],story=STORIES.find(s=>s.id===storyId);
    if(story){
      const game=privateMysteries[storyId];
      if(!game)fail(404,'시나리오 테스트 파일이 없습니다.');
      return json(res,200,{format:'rice-mystery-v1',story,game,spawn:game.spawn||game.floorplan?.spawn||{}});
    }
    const entry=db.customStories[storyId];
    if(!entry)fail(404,'등록된 시나리오가 없습니다.');
    return json(res,200,{format:'rice-mystery-v1',story:entry.story,
      game:entry.game,spawn:entry.game.spawn||{}});
  }
  if(req.method==='POST'&&pathname==='/api/editor/test-validate'){
    validateOrigin(req);
    const payload=await requestBody(req,2*1024*1024);
    const pkg=(()=>{try{return validateMystery(payload.package)}catch(e){fail(400,e.message)}})();
    // Return the validated temporary copy for preview only: do not publish or persist.
    return json(res,200,{format:'rice-mystery-v1',story:pkg.story,game:pkg.game,spawn:pkg.spawn});
  }
  if(req.method==='POST'&&pathname==='/api/editor/publish'){
    validateOrigin(req);
    // User-authored secrets must not be writable by anonymous internet visitors.
    const body=await requestBody(req,2*1024*1024);
    if(Object.keys(db.customStories).length>=80)fail(503,'서버 저장 가능 시나리오가 가득 찼습니다.');
    const parsed=(()=>{try{return validateMystery(body.package)}catch(e){fail(400,e.message)}})();
    const id='custom-'+randomId(5),entry={owner:'server-operator',story:{...parsed.story,id},game:{...parsed.game,spawn:parsed.spawn}};
    db.customStories[id]=entry;persist();logActivity('scenario_published',sid,{story:id});
    return json(res,201,{story:publicStory(entry.story),id});
  }
  if(req.method==='GET'&&pathname==='/api/editor/own'){
    return json(res,200,{stories:Object.entries(db.customStories).map(([id,v])=>({id,title:v.story.title}))});
  }
  const editorId=pathname.match(/^\/api\/editor\/own\/([a-z0-9-]+)$/);
  if(req.method==='GET'&&editorId){
    const entry=db.customStories[editorId[1]];
    if(!entry)fail(404,'등록된 시나리오가 없습니다.');
    return json(res,200,{format:'rice-mystery-v1',story:entry.story,game:entry.game,spawn:entry.game.spawn});
  }
  if(req.method==='GET'&&pathname==='/api/mars/data'){
    return json(res,200,db.mars[sid]||{progress:null,records:[]});
  }
  if(req.method==='GET'&&pathname==='/api/events'){
    const room=roomOrFail(String(url.searchParams.get('room')||'').toUpperCase());
    ownedPlayer(room,sid);
    return subscribe(req,res,room,sid);
  }
  const match=pathname.match(/^\/api\/rooms\/([A-Z2-9]{6})(?:\/(join|start|act|advance|advance-vote|advance-unvote|read|character|leave|study-ready|move|interact|reserve|release|investigate|card-public|card-share|card-unshare|exchange-offer|exchange-reply|exchange-cancel|whisper-request|whisper-vote|whisper-leave|verdict-vote|verdict-arrest|verdict-goal|verdict-status|signal|signals))?$/);
  if(req.method==='GET'&&match&&match[2]==='signals'){
    const room=roomOrFail(match[1]),me=ownedPlayer(room,sid);
    const after=Math.max(0,Number(url.searchParams.get('after'))||0);
    const queue=signals.get(room.id)||[];
    return json(res,200,{signals:queue.filter(v=>v.id>after&&v.to===me.id).slice(-60),
      cursor:queue.length?queue[queue.length-1].id:after});
  }
  if(req.method==='GET'&&match&&!match[2]){
    const room=roomOrFail(match[1]);
    // A member polling this endpoint also keeps their 'online' presence alive.
    // Visitors who merely preview an invitation never count as players.
    if(room.players.some(p=>p.sid===sid)){
      const player=room.players.find(p=>p.sid===sid);
      const wasOnline=online(room,player);
      touchPresence(room,sid);
      if(!wasOnline)sendState(room);
    }
    return json(res,200,roomView(room,sid));
  }
  if(!['POST','DELETE'].includes(req.method))fail(404,'API를 찾을 수 없습니다.');
  validateOrigin(req);
  const body=req.method==='POST'?await requestBody(req,6*1024*1024):{};
  if(pathname==='/api/rooms'&&req.method==='POST'){
    const story=storyById(body.storyId),name=cleanName(body.name);
    if(!story||!name)fail(400,'스토리와 표시 이름을 확인해주세요.');
    if(Object.keys(db.rooms).length>=200)fail(503,'현재 생성 가능한 방 수를 초과했습니다.');
    const targetPlayers=story.id==='multiplayer-test'?(body.playerCount??7):story.players;
    if(story.id==='multiplayer-test'&&(!Number.isInteger(targetPlayers)||targetPlayers<3||targetPlayers>7))
      fail(400,'테스트 시나리오는 3~7인으로 설정하세요.');
    const code=roomCode(),player={id:randomId(8),sid,name,read:false,characterId:null};
    const room={id:code,storyId:story.id,targetPlayers,host:sid,phase:'lobby',players:[player],createdAt:now(),whispers:{groups:[],proposals:[]}};
    db.rooms[code]=room;persist();logActivity('room_created',sid,{room:code,story:story.id});
    return json(res,201,roomView(room,sid));
  }
  if(pathname==='/api/mars/progress'&&req.method==='POST'){
    if(typeof body.progress!=='object'||!body.progress||body.progress.version!==3)fail(400,'저장할 게임 데이터가 잘못되었습니다.');
    db.mars[sid] ||= {progress:null,records:[]};
    db.mars[sid].progress=body.progress;persist();
    return json(res,200,{ok:true});
  }
  if(pathname==='/api/mars/progress'&&req.method==='DELETE'){
    db.mars[sid] ||= {progress:null,records:[]};
    db.mars[sid].progress=null;persist();logActivity('mars_progress_cleared',sid);
    return json(res,200,{ok:true});
  }
  if(pathname==='/api/mars/records'&&req.method==='POST'){
    if(!Array.isArray(body.records)||body.records.length>3000)fail(400,'게임 기록 형식이 잘못되었습니다.');
    db.mars[sid] ||= {progress:null,records:[]};
    db.mars[sid].records=body.records;persist();logActivity('mars_records_saved',sid,{count:body.records.length});
    return json(res,200,{ok:true});
  }
  if(!match||!match[2]||req.method!=='POST')fail(404,'API를 찾을 수 없습니다.');
  const room=roomOrFail(match[1]),action=match[2];
  if(action==='join'){
    const name=cleanName(body.name);
    if(!name)fail(400,'표시 이름을 입력해주세요.');
    if(room.phase!=='lobby')fail(409,'이미 시작한 방입니다.');
    if(room.players.some(p=>p.sid===sid))return json(res,200,roomView(room,sid));
    if(room.players.length>=storyForRoom(room).players)fail(409,'방이 가득 찼습니다.');
    if(room.players.some(p=>p.name===name))fail(409,'이미 사용 중인 이름입니다.');
    room.players.push({id:randomId(8),sid,name,read:false,characterId:null});
    persist();logActivity('room_joined',sid,{room:room.id});
    sendState(room);return json(res,200,roomView(room,sid));
  }
  const player=ownedPlayer(room,sid);
  if(action==='leave'){
    if(room.phase!=='lobby')fail(409,'게임 시작 후에는 퇴장할 수 없습니다.');
    room.players=room.players.filter(p=>p.sid!==sid);
    if(room.host===sid)room.host=room.players[0]?.sid||null;
    recentPresence.get(room.id)?.delete(sid);
    lastMoves.delete(room.id+':'+sid);
    if(!room.players.length){
      delete db.rooms[room.id];
      recentPresence.delete(room.id);
    }
    persist();logActivity('room_left',sid,{room:room.id});
    if(room.players.length)sendState(room);
    return json(res,200,{ok:true});
  }
  if(action==='start'){
    if(room.host!==sid)fail(403,'방장만 게임을 시작할 수 있습니다.');
    if(room.phase!=='lobby')fail(409,'이미 게임이 시작되었습니다.');
    if(room.players.length!==storyForRoom(room).players)fail(409,'정원이 모두 모여야 시작할 수 있습니다.');
    if(!room.players.every(p=>online(room,p)))fail(409,'모든 참가자가 온라인이어야 시작할 수 있습니다.');
    phaseChange(room,'synopsis',sid);room.gameStartedAt=room.phaseStartedAt;
    room.players.forEach(p=>{p.read=false;p.characterId=null});
    logActivity('game_started',sid,{room:room.id});persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  if(action==='read'){
    if(room.phase!=='synopsis')fail(409,'현재 시놉시스 확인 단계가 아닙니다.');
    player.read=true;
    logActivity('synopsis_read',sid,{room:room.id});persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  if(action==='character'){
    if(room.phase!=='characters')fail(409,'현재 캐릭터 선택 단계가 아닙니다.');
    const char=storyForRoom(room).characters.find(c=>c.id===body.characterId);
    if(!char)fail(400,'존재하지 않는 캐릭터입니다.');
    if(room.players.some(p=>p!==player&&p.characterId===char.id))fail(409,'다른 참가자가 이미 선택한 캐릭터입니다.');
    player.characterId=char.id;
    // Cast stays in selection until the host presses Next.
    logActivity('character_selected',sid,{room:room.id,character:char.id});
    persist();sendState(room);return json(res,200,roomView(room,sid));
  }
  if(action==='study-ready'){
    if(room.phase!=='study')fail(409,'캐릭터 숙지 단계가 아닙니다.');
    if(!player.characterId)fail(403,'캐릭터가 배정되지 않았습니다.');
    player.studyReady=true;
    logActivity('study_ready',sid,{room:room.id});
    persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  if(action==='advance-vote'||action==='advance-unvote'){
    if(!POST_INVESTIGATION_PHASES.includes(room.phase)||!phaseReadiness(room).next)
      fail(409,'현재 단계에서는 진행 동의를 할 수 없습니다.');
    room.advanceVotes||={};
    room.advanceVotes[player.id]=action==='advance-vote';
    logActivity(action==='advance-vote'?'phase_vote_yes':'phase_vote_removed',sid,{room:room.id,phase:room.phase});
    persist();sendState(room);return json(res,200,roomView(room,sid));
  }
  if(action==='advance'){
    if(room.host!==sid)fail(403,'방장만 다음 단계로 진행할 수 있습니다.');
    const progress=phaseReadiness(room);
    if(!progress.next)fail(409,'아직 구현되지 않은 다음 단계로 진행할 수 없습니다.');
    if(!progress.canAdvance)fail(409,'모든 참가자가 현재 단계의 준비를 마쳐야 합니다.');
    if(progress.next==='study'){
      const game=gameFor(room);
      room.players.forEach(p=>p.studyReady=false);
      room.mapPositions={};room.mapFacings={};
      if(game?.floorplan||game?.floors?.length){
        for(const p of room.players){
          const spawn=game.spawn?.[p.characterId]||game.floorplan?.spawn?.[p.characterId];
          if(spawn)room.mapPositions[p.id]={floor:spawn.floor||'ground',x:spawn.x,y:spawn.y};
        }
      }
    }
    if(progress.next==='investigation1'){
      const info=gameFor(room).investigation;
      room.investigation={tokens:Object.fromEntries(room.players.map(p=>[p.id,info?.tokensPerPlayer??4])),
        reserved:{},discovered:{},collected:{},
        holdings:[],publicCards:{},selectiveShares:[],offers:[]};
    }
    if(progress.next==='investigation2'){
      const spec=gameFor(room).investigation;
      const inv=exchangeFor(room);
      for(const p of room.players)
        inv.tokens[p.id]=(inv.tokens[p.id]||0)+(spec?.tokensPerSecondInvestigation??4);
      inv.reserved={};
    }
    if(progress.next==='action'&&gameFor(room).action)
      actionEngine.init(room,gameFor(room));
    phaseChange(room,progress.next,sid);
    persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  if(action==='verdict-vote'){
    if(room.phase!=='discussion2')fail(409,'최종 투표는 2차 토론 단계에서만 할 수 있습니다.');
    room.verdict||={round:1,ballots:{},history:[],resolved:false,tiedCandidates:null,goals:{},statuses:{}};
    const v=room.verdict;
    if(v.resolved)fail(409,'투표 결과가 이미 확정되었습니다.');
    const raw=body.characterId===null||body.characterId===''?null:body.characterId;
    const eligible=v.tiedCandidates||room.players.filter(p=>p.characterId&&!endingStatus(room).dead.includes(p.characterId)).map(p=>p.characterId);
    if(raw!==null&&!eligible.includes(raw))fail(400,'현재 투표에서 선택할 수 없는 대상입니다.');
    v.ballots||={};v.ballots[player.id]=raw;
    const voters=room.players.filter(p=>p.characterId);
    if(voters.every(p=>Object.hasOwn(v.ballots,p.id))){
      const counts={};for(const p of voters){const key=v.ballots[p.id]||'';counts[key]=(counts[key]||0)+1;}
      const max=Math.max(...Object.values(counts));
      const tied=Object.keys(counts).filter(key=>counts[key]===max);
      v.history||=[];v.history.push({round:v.round||1,counts,votes:Object.fromEntries(voters.map(p=>[p.characterId,v.ballots[p.id]]))});
      if(tied.length===1){v.arrestedCharacterId=tied[0]||null;v.resolved=true;v.tiedCandidates=null;}
      else{v.tiedCandidates=tied.map(key=>key||null);v.round=(v.round||1)+1;v.ballots={};}
    }
    logActivity('verdict_vote',sid,{room:room.id,round:v.round,complete:!!v.resolved});
    persist();sendState(room);return json(res,200,roomView(room,sid));
  }
  if(['verdict-arrest','verdict-goal','verdict-status'].includes(action)){
    if(action==='verdict-arrest')fail(403,'구속 대상은 참가자 전체의 투표 결과로 결정됩니다.');
    if(room.host!==sid)fail(403,'개인 목표와 최종 상태 판정은 방장만 지정할 수 있습니다.');
    if(!['discussion2','action','ending'].includes(room.phase))fail(409,'최종 결정 단계 이후에만 사용할 수 있습니다.');
    room.verdict||={arrestedCharacterId:null,goals:{}};
    if(action==='verdict-arrest'){
      const id=body.characterId===null||body.characterId===''?null:body.characterId;
      const target=id?room.players.find(p=>p.characterId===id):null;
      if(id&&!target)fail(400,'구속 대상 배역을 찾을 수 없습니다.');
      if(target&&endingStatus(room).dead.includes(id))fail(409,'사망한 참가자는 구속할 수 없습니다.');
      room.verdict.arrestedCharacterId=id;
    }else if(action==='verdict-status'){
      if(room.phase!=='ending')fail(409,'캐릭터 최종 상태는 결말 단계에서만 정정할 수 있습니다.');
      if(!storyForRoom(room).characters.some(c=>c.id===body.characterId))
        fail(400,'존재하지 않는 캐릭터입니다.');
      if(!['auto','alive','dead','restrained','escaped'].includes(body.status))
        fail(400,'최종 상태는 자동·생존·사망·제압·탈출 중 하나여야 합니다.');
      room.verdict.statuses||={};
      if(body.status==='auto')delete room.verdict.statuses[body.characterId];
      else room.verdict.statuses[body.characterId]=body.status;
      if(endingStatus(room).dead.includes(room.verdict.arrestedCharacterId))
        room.verdict.arrestedCharacterId=null;
    }else{
      if(!storyForRoom(room).characters.some(c=>c.id===body.characterId))
        fail(400,'목표를 평가할 캐릭터를 찾을 수 없습니다.');
      if(body.achieved!==true&&body.achieved!==false&&body.achieved!==null)
        fail(400,'목표 결과는 달성·실패·미판정 중 하나여야 합니다.');
      room.verdict.goals||={};
      room.verdict.goals[body.characterId]=body.achieved;
    }
    logActivity(action==='verdict-arrest'?'final_arrest':action==='verdict-status'?'final_status':'final_goal',sid,
      {room:room.id,character:body.characterId,phase:room.phase});
    persist();sendState(room);return json(res,200,roomView(room,sid));
  }
  if(action==='act'){
    if(room.phase!=='action'||!gameFor(room).action)
      fail(409,'현재 행동을 사용할 수 있는 단계가 아닙니다.');
    actionEngine.submit(room,player,gameFor(room),body);
    logActivity('role_action',sid,{room:room.id,turn:room.actions.cursor,
      done:room.actions.done});
    persist();sendState(room);return json(res,200,roomView(room,sid));
  }
  if(action==='move'){
    if(!PLAY_PHASES.includes(room.phase))fail(409,'현재 지도 이동 단계가 아닙니다.');
    if(!player.characterId)fail(403,'캐릭터가 배정되지 않았습니다.');
    const current=positionFor(room,player);
    const floorplan=current&&floorFor(room,current.floor);
    if(!floorplan||!current)fail(409,'이 시나리오에는 이동 가능한 지도가 없습니다.');
    if(!mapDirection.valid(body.direction))fail(400,'잘못된 이동 방향입니다.');
    const lastKey=room.id+':'+sid;
    if(Date.now()-(lastMoves.get(lastKey)||0)<120)fail(429,'이동 요청이 너무 빠릅니다.');
    if(body.turnOnly===true){
      room.mapFacings||={};room.mapFacings[player.id]=body.direction;
      lastMoves.set(lastKey,Date.now());persist();sendState(room);
      return json(res,200,roomView(room,sid));
    }
    const previous=current;
    const [dx,dy]=mapDirection.directions[body.direction];
    const x=previous.x+dx,y=previous.y+dy;
    if(y<0||y>=floorplan.tiles.length||x<0||x>=floorplan.tiles[y].length||
      floorplan.tiles[y][x]!=='.')fail(409,'벽이나 지도 밖으로 이동할 수 없습니다.');
    if((floorplan.objects||[]).some(o=>o.solid&&o.x===x&&o.y===y))
      fail(409,'가구나 오브젝트가 놓인 칸으로 이동할 수 없습니다.');
    const next={floor:current.floor,x,y};
    const door=(floorplan.doors||[]).find(d=>d.x===x&&d.y===y);
    if(door&&!doorState(room,floorplan,door).open)
      fail(409,'닫힌 문입니다. 문 옆에서 열기 액션을 사용하세요.');
    if(occupantCount(room,next,player.id)>=(gameFor(room).investigation?.maxTileOccupants||3))
      fail(409,'해당 타일의 최대 인원을 초과했습니다.');
    room.mapPositions[player.id]=next;
    room.mapFacings||={};room.mapFacings[player.id]=body.direction;
    pruneWhispers(room); // leaving the tile also leaves its private voice group
    pruneExchanges(room); // tile-only card reveals and pending trades expire immediately
    lastMoves.set(lastKey,Date.now());
    persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  if(action==='interact'){
    if(!PLAY_PHASES.includes(room.phase))fail(409,'현재 상호작용 가능한 단계가 아닙니다.');
    const pos=positionFor(room,player),floor=pos&&floorFor(room,pos.floor);
    if(!floor)fail(409,'플레이어의 지도 위치를 찾을 수 없습니다.');
    if(body.kind==='portal'){
      const index=body.portalIndex;
      if(!Number.isInteger(index)||index<0||index>=(floor.portals||[]).length)
        fail(400,'유효하지 않은 이동 액션입니다.');
      const portal=floor.portals[index];
      if(portal.x!==pos.x||portal.y!==pos.y)
        fail(409,'이동 타일 위에서만 이 액션을 사용할 수 있습니다.');
      const dest=floorFor(room,portal.toFloor);
      const next={floor:portal.toFloor,x:portal.toX,y:portal.toY};
      if(!dest||dest.tiles[portal.toY]?.[portal.toX]!=='.')
        fail(409,'목적지 타일로 이동할 수 없습니다.');
      const door=(dest.doors||[]).find(d=>d.x===next.x&&d.y===next.y);
      if(door&&!doorState(room,dest,door).open)
        fail(409,'목적지의 문이 닫혀 있습니다.');
      if(occupantCount(room,next,player.id)>=(gameFor(room).investigation?.maxTileOccupants||3))
        fail(409,'목적지 타일 정원이 가득 찼습니다.');
      room.mapPositions[player.id]=next;
      pruneWhispers(room);pruneExchanges(room);persist();sendState(room);
      logActivity('portal_used',sid,{room:room.id,to:next.floor});
      return json(res,200,roomView(room,sid));
    }
    if(body.kind==='door'){
      const door=(floor.doors||[]).find(d=>d.id===body.doorId);
      if(!door)fail(404,'문을 찾을 수 없습니다.');
      if(!mapDirection.isAhead(pos,door,room.mapFacings?.[player.id]))
        fail(409,'바라보는 바로 앞의 문만 조작할 수 있습니다.');
      const state=doorState(room,floor,door);
      const operation=body.doorAction||'open';
      if(!['open','close'].includes(operation))fail(400,'지원하지 않는 문 액션입니다.');
      if(operation==='open'){
        if(state.open)return json(res,200,roomView(room,sid));
        if(state.locked){
          const initial=gameFor(room).booklets?.[player.characterId]?.inventory||[];
          const collected=room.investigation?.collected?.[player.id]||[];
          if(door.requiresItem&&![...initial,...collected].some(i=>i.id===door.requiresItem))
            fail(403,'이 문을 열 열쇠나 필수 아이템이 없습니다.');
          room.unlockedDoors||={};
          room.unlockedDoors[floor.id+':'+door.id]=true;
        }
      }else{
        if(!state.open)return json(res,200,roomView(room,sid));
        if(room.players.some(p=>{
          const cur=positionFor(room,p);
          return cur?.floor===floor.id&&cur.x===door.x&&cur.y===door.y;
        }))fail(409,'문 타일에 플레이어가 있어 문을 닫을 수 없습니다.');
      }
      room.doorStates||={};
      room.doorStates[floor.id+':'+door.id]={open:operation==='open'};
      persist();sendState(room);
      logActivity('door_'+operation,sid,{room:room.id,door:door.id});
      return json(res,200,roomView(room,sid));
    }
    fail(400,'지원하지 않는 지도 상호작용입니다.');
  }
  if(action==='reserve'||action==='release'||action==='investigate'){
    if(!INVESTIGATION_PHASES.includes(room.phase))fail(409,'현재 조사 단계가 아닙니다.');
    const spec=gameFor(room).investigation;
    const card=spec?.cards.find(c=>c.id===body.cardId);
    if(!card)fail(404,'조사 카드를 찾을 수 없습니다.');
    const data=exchangeFor(room);
    const held=activeReservation(room,card.id),mine=held?.playerId===player.id;
    if(action==='release'){
      if(mine){delete data.reserved[card.id];persist();sendState(room)}
      return json(res,200,roomView(room,sid));
    }
    if(clueFront.isConcealedCard(card,floorsFor(room),(f,d)=>doorState(room,f,d)))
      fail(409,'이 조사 구역은 아직 잠겨 있습니다.');
    if(!cardUnlocked(card,room))fail(409,'해금 조건을 충족하지 않았습니다.');
    const previous=clueFront.sequenceAfter(spec.cards,floorsFor(room))[card.id];
    if(previous&&!(data.discovered[previous]||[]).length)
      fail(409,'이 장소의 이전 조사 카드를 먼저 조사해야 합니다.');
    if(card.requiresPresence===true&&card.location){
      const loc=positionFor(room,player);
      if(!loc||loc.floor!==card.location.floor||loc.x!==card.location.x||loc.y!==card.location.y)
        fail(409,'이 카드는 지정된 현장 타일에 서서 조사해야 합니다.');
    }
    if(card.owner===player.characterId||(card.blockedFor||[]).includes(player.characterId))
      fail(403,'이 캐릭터는 해당 카드를 조사할 수 없습니다.');
    if(clueFront.placeInvestigationUsed(spec.cards,floorsFor(room),data.discovered,player.id,room.phase,card))
      fail(409,'이번 조사 단계에서 같은 장소의 단서는 1장만 조사할 수 있습니다.');
    if(card.type==='belonging'&&clueFront.personalInvestigationUsed(
      spec.cards,data.discovered,player.id,room.phase,card.owner))
      fail(409,'이번 조사 단계에서 해당 인물의 소지품은 1장만 조사할 수 있습니다. 2차 조사에서는 다시 1장을 조사할 수 있습니다.');
    if((data.discovered[card.id]||[]).length&&!card.repeatable)
      fail(409,'이미 다른 플레이어가 조사한 카드입니다.');
    if((data.tokens[player.id]||0)<1)fail(409,'조사 토큰이 부족합니다.');
    if(held&&!mine)fail(409,'다른 플레이어가 먼저 선점한 카드입니다.');
    if(action==='reserve'){
      for(const [otherId,r] of Object.entries(data.reserved))if(r.playerId===player.id)delete data.reserved[otherId];
      data.reserved[card.id]={playerId:player.id,expiresAt:Date.now()+reservationTtl};
      persist();sendState(room);
      return json(res,200,roomView(room,sid));
    }
    if(!mine)fail(409,'먼저 카드를 선택해 선점해야 합니다.');
    // Consume the sole reservation and token synchronously before returning.
    // Node's event loop executes these mutations atomically between awaits.
    delete data.reserved[card.id];
    data.tokens[player.id]--;
    data.discovered[card.id] ||= [];
    data.discovered[card.id].push({playerId:player.id,phase:room.phase,at:Date.now()});
    exchangeFor(room).holdings.push({id:randomId(8),cardId:card.id,
      ownerId:player.id,createdAt:Date.now()});
    if(card.grant){
      data.collected[player.id] ||= [];
      data.collected[player.id].push(card.grant);
    }
    logActivity('card_investigated',sid,{room:room.id,card:card.id});
    persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  if(['card-public','card-share','card-unshare','exchange-offer','exchange-reply','exchange-cancel'].includes(action)){
    if(!INVESTIGATION_PHASES.includes(room.phase))
      fail(409,'카드 공유·양도는 1차/2차 조사 단계에서만 사용할 수 있습니다.');
    const inv=exchangeFor(room),spec=gameFor(room).investigation;
    pruneExchanges(room);
    const holding=inv.holdings.find(h=>h.id===body.holdingId);
    const mine=holding&&holding.ownerId===player.id;
    if(['card-public','card-share','card-unshare'].includes(action)){
      if(!mine)fail(403,'현재 소유한 조사 카드만 공개할 수 있습니다.');
      const card=spec.cards.find(c=>c.id===holding.cardId);
      if(!card)fail(404,'카드를 찾지 못했습니다.');
      if(action==='card-public'){
        // Irreversible global reveal by card ID. Transfers cannot undo this.
        if(!inv.publicCards[card.id])
          inv.publicCards[card.id]={at:Date.now(),by:player.id};
        for(const other of room.players)if(other.id!==player.id)
          recordNotification(room,other.id,'card-share',player.name+'님이 「'+(card.title||'조사 카드')+'」를 전체 공개했습니다.');
        logActivity('card_publicized',sid,{room:room.id,card:card.id});
      }else{
        const target=room.players.find(p=>p.id===body.toId);
        if(!target||target.id===player.id)fail(400,'다른 참가자를 선택하세요.');
        if(action==='card-share'){
          if(!sameTile(room,player,target))fail(409,'같은 타일에 있는 참가자에게만 선택 공개할 수 있습니다.');
          const pos=positionFor(room,player);
          if(!inv.selectiveShares.some(x=>x.holdingId===holding.id&&x.toId===target.id))
            inv.selectiveShares.push({holdingId:holding.id,ownerId:player.id,toId:target.id,
              floor:pos.floor,x:pos.x,y:pos.y,at:Date.now()});
          recordNotification(room,target.id,'card-share',player.name+'님이 조사 카드 정보를 선택 공개했습니다.');
          logActivity('card_shared_nearby',sid,{room:room.id,card:card.id,target:target.id});
        }else{
          inv.selectiveShares=inv.selectiveShares.filter(x=>x.holdingId!==holding.id||x.toId!==target.id);
        }
      }
      persist();sendState(room);return json(res,200,roomView(room,sid));
    }
    if(action==='exchange-offer'){
      const target=room.players.find(p=>p.id===body.toId);
      if(!target||target.id===player.id)fail(400,'양도받을 참가자를 선택하세요.');
      if(!sameTile(room,player,target))fail(409,'같은 타일에 있어야 양도를 제안할 수 있습니다.');
      if(!['card','token'].includes(body.type))fail(400,'카드 또는 토큰 양도만 가능합니다.');
      const pos=positionFor(room,player);
      const offer={id:randomId(8),type:body.type,fromId:player.id,toId:target.id,
        floor:pos.floor,x:pos.x,y:pos.y,expiresAt:Date.now()+90000};
      if(body.type==='card'){
        if(!mine)fail(403,'보유한 조사 카드만 양도할 수 있습니다.');
        const card=spec.cards.find(c=>c.id===holding.cardId);
        if(!card||card.transferable===false)fail(403,'이 조사 카드는 양도할 수 없습니다.');
        if(inv.offers.some(o=>o.type==='card'&&o.holdingId===holding.id))
          fail(409,'이미 이 카드에 대한 양도 제안이 진행 중입니다.');
        offer.holdingId=holding.id;
      }else{
        if(!Number.isInteger(body.amount)||body.amount<1||body.amount>100)
          fail(400,'토큰 양도량은 1~100개 사이의 정수여야 합니다.');
        if((inv.tokens[player.id]||0)<body.amount)fail(409,'양도할 조사 토큰이 부족합니다.');
        offer.amount=body.amount;
      }
      if(inv.offers.filter(o=>o.fromId===player.id).length>=12)
        fail(429,'동시에 진행할 수 있는 양도 제안은 최대 12개입니다.');
      inv.offers.push(offer);
      recordNotification(room,target.id,'exchange',player.name+'님이 '+(offer.type==='card'?'조사 카드':'조사 토큰 '+offer.amount+'개')+' 양도를 요청했습니다.');
      logActivity('exchange_offered',sid,{room:room.id,type:offer.type,target:target.id});
      persist();sendState(room);return json(res,200,roomView(room,sid));
    }
    const proposal=inv.offers.find(o=>o.id===body.offerId);
    if(!proposal)fail(404,'양도 요청이 없거나 만료되었습니다.');
    if(action==='exchange-cancel'){
      if(proposal.fromId!==player.id)fail(403,'양도 요청을 보낸 사람만 취소할 수 있습니다.');
      inv.offers=inv.offers.filter(o=>o!==proposal);
      persist();sendState(room);return json(res,200,roomView(room,sid));
    }
    if(proposal.toId!==player.id)fail(403,'요청받은 참가자만 승인할 수 있습니다.');
    if(body.accept!==true&&body.accept!==false)fail(400,'승인 또는 거절을 선택하세요.');
    if(body.accept){
      const from=room.players.find(p=>p.id===proposal.fromId),to=player;
      const pos=from&&positionFor(room,from);
      if(!from||!sameTile(room,from,to)||pos.floor!==proposal.floor||
        pos.x!==proposal.x||pos.y!==proposal.y)
        fail(409,'양도 합의에 참여한 두 사람이 같은 타일에 있어야 합니다.');
      if(proposal.type==='card'){
        const selected=inv.holdings.find(h=>h.id===proposal.holdingId&&h.ownerId===from.id);
        const card=selected&&spec.cards.find(c=>c.id===selected.cardId);
        if(!card||card.transferable===false)fail(409,'해당 카드를 더 이상 양도할 수 없습니다.');
        selected.ownerId=to.id;
        // Previous temporary sharing never follows a transferred physical card.
        inv.selectiveShares=inv.selectiveShares.filter(x=>x.holdingId!==selected.id);
      }else{
        if((inv.tokens[from.id]||0)<proposal.amount)fail(409,'보내는 사람의 토큰이 부족합니다.');
        inv.tokens[from.id]-=proposal.amount;
        inv.tokens[to.id]=(inv.tokens[to.id]||0)+proposal.amount;
      }
      logActivity('exchange_accepted',sid,{room:room.id,type:proposal.type,from:from.id,to:to.id});
      recordNotification(room,from.id,'exchange',player.name+'님이 양도 요청을 수락했습니다.');
    }else{logActivity('exchange_declined',sid,{room:room.id,type:proposal.type});
      recordNotification(room,proposal.fromId, 'exchange',player.name+'님이 양도 요청을 거절했습니다.');}
    inv.offers=inv.offers.filter(o=>o!==proposal&&
      !(proposal.type==='card'&&o.type==='card'&&o.holdingId===proposal.holdingId));
    pruneExchanges(room);
    persist();sendState(room);return json(res,200,roomView(room,sid));
  }
  if(action==='signal'){
    if(!PLAY_PHASES.includes(room.phase))fail(409,'현재 음성 통화 단계가 아닙니다.');
    const target=room.players.find(p=>p.id===body.to);
    if(!target||target.id===player.id)fail(400,'유효하지 않은 수신자입니다.');
    if(!['offer','answer','ice','hello','bye'].includes(body.type))fail(400,'유효하지 않은 신호 형식입니다.');
    if(!body.payload||typeof body.payload!=='object'||JSON.stringify(body.payload).length>16000)
      fail(400,'신호 데이터가 잘못되었습니다.');
    const history=signals.get(room.id)||[];
    const seq=(history[history.length-1]?.id||0)+1;
    history.push({id:seq,from:player.id,to:target.id,type:body.type,payload:body.payload});
    if(history.length>300)history.splice(0,history.length-300);
    signals.set(room.id,history);
    return json(res,200,{ok:true});
  }
  if(['whisper-request','whisper-vote','whisper-leave'].includes(action)){
    if(!PLAY_PHASES.includes(room.phase))fail(409,'현재 밀담을 사용할 수 없습니다.');
    const ws=whisperState(room);pruneWhispers(room);
    const pos=positionFor(room,player);
    if(!pos)fail(409,'지도 위치가 없습니다.');
    const here=g=>g.floor===pos.floor&&g.x===pos.x&&g.y===pos.y;
    const group=ws.groups.find(g=>g.members.includes(player.id));
    if(action==='whisper-leave'){
      if(group)group.members=group.members.filter(id=>id!==player.id);
      ws.groups=ws.groups.filter(g=>g.members.length>=2);
      ws.proposals=ws.proposals.filter(p=>p.candidate!==player.id&&!p.voters.includes(player.id));
      persist();sendState(room);return json(res,200,roomView(room,sid));
    }
    if(action==='whisper-request'){
      if(group)fail(409,'이미 밀담 중입니다.');
      const active=ws.groups.find(here),playersHere=tilePlayers(room,pos);
      if(active){
        if(active.members.length>=(gameFor(room).investigation?.maxTileOccupants||3))
          fail(409,'밀담 최대 인원에 도달했습니다.');
        if(ws.proposals.some(p=>p.groupId===active.id))fail(409,'이미 진행 중인 밀담 승인 요청이 있습니다.');
        ws.proposals.push({id:randomId(5),kind:'join',groupId:active.id,candidate:player.id,
          floor:pos.floor,x:pos.x,y:pos.y,voters:[...active.members],yes:[],expiresAt:Date.now()+60000});
        for(const id of active.members)recordNotification(room,id,'whisper',player.name+'님이 진행 중인 밀담에 참여를 요청했습니다.');
      }else{
        if(playersHere.length<2)fail(409,'같은 타일에 다른 사람이 있어야 밀담을 시작할 수 있습니다.');
        if(ws.proposals.some(p=>p.kind==='create'&&here(p)))fail(409,'이 타일에는 이미 밀담 요청이 있습니다.');
        const voters=playersHere.filter(p=>!ws.groups.some(g=>g.members.includes(p.id))).map(p=>p.id);
        ws.proposals.push({id:randomId(5),kind:'create',candidate:player.id,
          floor:pos.floor,x:pos.x,y:pos.y,voters,yes:[player.id],expiresAt:Date.now()+60000});
        for(const id of voters)if(id!==player.id)recordNotification(room,id,'whisper',player.name+'님이 밀담을 신청했습니다.');
      }
    }else{
      const proposal=ws.proposals.find(p=>p.id===body.proposalId);
      if(!proposal||!proposal.voters.includes(player.id))fail(403,'밀담 승인 권한이 없습니다.');
      if(!here(proposal))fail(409,'밀담 타일 밖에서는 승인할 수 없습니다.');
      if(body.accept!==true){
        ws.proposals=ws.proposals.filter(p=>p!==proposal);
        recordNotification(room,proposal.candidate,'whisper',player.name+'님이 밀담 요청을 거절했습니다.');
      }else{
        if(!proposal.yes.includes(player.id))proposal.yes.push(player.id);
        if(proposal.voters.every(id=>proposal.yes.includes(id))){
          if(proposal.kind==='create'){
            const members=proposal.voters.filter(id=>tilePlayers(room,pos).some(p=>p.id===id));
            if(members.length>=2&&members.length<=(gameFor(room).investigation?.maxTileOccupants||3)){
              ws.groups.push({id:randomId(6),members,floor:pos.floor,x:pos.x,y:pos.y});
              for(const id of members)if(id!==player.id)recordNotification(room,id,'whisper','밀담 요청이 승인되어 비공개 음성 채널이 열렸습니다.');
            }
          }else{
            const current=ws.groups.find(g=>g.id===proposal.groupId);
            const candidate=room.players.find(p=>p.id===proposal.candidate);
            const candidatePos=candidate&&positionFor(room,candidate);
            if(current&&candidatePos&&here(candidatePos)&&
                current.members.length<(gameFor(room).investigation?.maxTileOccupants||3)){
              current.members.push(candidate.id);
              recordNotification(room,candidate.id,'whisper','밀담 참여 요청이 승인되었습니다.');
            }
          }
          ws.proposals=ws.proposals.filter(p=>p!==proposal);
        }
      }
    }
    logActivity('whisper_'+action,sid,{room:room.id});
    persist();sendState(room);
    return json(res,200,roomView(room,sid));
  }
  fail(404,'지원하지 않는 동작입니다.');
}
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.ico':'image/x-icon','.webp':'image/webp','.woff2':'font/woff2','.moc3':'application/octet-stream','.zip':'application/zip'};
function staticFile(req,res,url,sid){
  let name;
  try{name=decodeURIComponent(url.pathname)}catch(e){fail(400,'잘못된 경로입니다.')}
  if(name==='/'||name==='/index.html')name='/index.html';
  if(name==='/novels'||name==='/novels/')name='/apps/ai-novels/index.html';
  if(name==='/mars')name='/apps/terraforming-mars/index.html';
  if(name==='/private'||name==='/private/')name='/apps/operator/index.html';
  if(name==='/live2d'||name==='/live2d/')name='/apps/operator/index.html';
  if(name==='/trace'||name==='/trace/')name='/apps/security-trace/index.html';
  if(name==='/dilemma'||name==='/dilemma/')name='/apps/eternal-return-dilemma/index.html';
  if(name==='/mystery'||name==='/mystery/')name='/apps/murder-mystery/index.html';
  if(name==='/mystery-editor'||name==='/mystery-editor/')name='/apps/murder-mystery/editor.html';
  if(name==='/mystery-test'||name==='/mystery-test/')name='/apps/murder-mystery/test.html';
  if(name.endsWith('/'))name+='index.html';
  const resolved=path.resolve(ROOT,'.'+name);
  if(!resolved.startsWith(ROOT+path.sep)||name.split('/').some(p=>['data','.git','node_modules','tests','.github','private','mystery-content'].includes(p))||['/server.js','/package.json','/Dockerfile','/.dockerignore','/.gitignore'].includes(name))fail(403,'접근할 수 없는 경로입니다.');
  const protectedFile=path.relative(ROOT,resolved).split(path.sep).join('/');
  const operatorFile=/^apps\/(?:operator\/index\.html|live2d-studio\/.*|murder-mystery\/(?:editor\.(?:html|js|css)|test\.(?:html|css)|test-(?:ui|engine)\.js))$/.test(protectedFile);
  if(operatorFile)requireOperator(req,res);
  const ext=path.extname(resolved).toLowerCase();
  if(!MIME[ext])fail(404,'지원하지 않는 파일입니다.');
  let stat;
  try{stat=fs.statSync(resolved)}catch(e){fail(404,'파일을 찾을 수 없습니다.')}
  if(!stat.isFile())fail(404,'파일을 찾을 수 없습니다.');
  if(ext==='.html')logActivity('page_view',sid,{page:name});
  res.writeHead(200,{'Content-Type':MIME[ext],'Content-Length':stat.size,'X-Content-Type-Options':'nosniff','Cache-Control':operatorFile||ext==='.html'?'no-store':'public, max-age=120'});
  if(req.method==='HEAD'){res.end();return;}
  fs.createReadStream(resolved).pipe(res);
}
const handler=(req,res)=>{
  Promise.resolve().then(async()=>{
    const url=new URL(req.url,'http://localhost');
    // Healthcheck must not create sessions, mutate storage, or fill activity logs.
    if(url.pathname==='/healthz'&&req.method==='GET')return json(res,200,{ok:true});
    const sid=sessionFor(req,res);
    if(url.pathname.startsWith('/api/'))return api(req,res,url,sid);
    if(req.method!=='GET'&&req.method!=='HEAD')fail(405,'지원하지 않는 HTTP 메서드입니다.');
    staticFile(req,res,url,sid);
  }).catch(e=>{
    if(res.headersSent){res.end();return;}
    const status=e.status||500;
    if(status===500)console.error(e);
    json(res,status,{error:status===500?'서버 오류가 발생했습니다.':e.message});
  });
};
if(require.main===module)http.createServer(handler).listen(PORT,HOST,()=>console.log('Rice Eaters: http://localhost:'+PORT+' (host '+HOST+')'));
module.exports={handler,STORIES};
