'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const seed=[{"id":"last-station","title":"종착역에 신이 산다","author":"새벽문장","genre":"판타지","description":"폐역의 막차에 올라탄 역무원. 승객은 모두 죽은 신이었다.","color":"#283f62","chapters":[{"title":"막차의 승객","body":"새벽 두 시 십칠 분, 폐쇄된 승강장에 열차가 들어왔다.\n\n나는 분명 전기를 끊었다. 신호기도 꺼져 있었다. 그런데 열차의 창마다 노란 불이 켜져 있었다.\n\n첫 번째 칸에서 내린 노인은 내게 검표기를 내밀었다.\n\n“종착역까지 한 장.”\n\n“여기는 종착역입니다.”\n\n노인이 웃었다. 그의 그림자가 승강장 바닥에서 천천히 날개를 펼쳤다.\n\n“아니. 이제부터 네가 종착역을 만들어야지.”"}]},{"id":"tomorrow-letter","title":"내일의 내가 보낸 편지","author":"유리정원","genre":"로맨스","description":"매일 아침 도착하는 미래의 편지. 단 한 사람만 만나지 말라고 한다.","color":"#925765","chapters":[{"title":"첫 번째 편지","body":"우편함 속 봉투에는 내 이름이 적혀 있었다. 발신인도 나였다.\n\n내일 날짜의 소인이 찍혀 있었다.\n\n편지에는 짧은 문장이 하나 있었다. 오늘 오후 세 시, 도서관에서 파란 우산을 든 사람을 만나지 마.\n\n세 시가 되자 비가 내렸다. 그리고 도서관 문 앞에 파란 우산을 든 남자가 서 있었다.\n\n그는 나를 보자마자 말했다.\n\n“이번에도 편지를 받았군요.”"}]},{"id":"zero-record","title":"기록되지 않은 0번 사건","author":"검은활자","genre":"미스터리","description":"모든 범죄가 기록되는 도시에서 존재하지 않는 사건을 발견한 기록관.","color":"#36594e","chapters":[{"title":"빈 파일","body":"도시의 사건 번호는 1부터 시작한다. 적어도 어제까지는 그랬다.\n\n기록실에서 발견한 0번 파일에는 사진 한 장뿐이었다. 사진 속에는 오늘 아침의 내가 있었다.\n\n촬영 시각은 내일이었다.\n\n나는 파일을 닫았다. 화면에 새로운 문장이 떠올랐다.\n\n사건 관계자가 열람을 시작했습니다."}]}];
function handle(req,res,url,{DATA_DIR,json,fail,requestBody}){
 const file=path.join(DATA_DIR,'ai-novels.json');
 const load=()=>fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):structuredClone(seed);
 const save=rows=>{const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(rows),'utf8');fs.renameSync(temp,file)};
 const get=()=>load();
 const clean=(v,max)=>typeof v==='string'&&v.trim()&&v.length<=max?v.trim():null;
 return (async()=>{
 if(req.method==='GET'&&url.pathname==='/api/novels/catalog')return json(res,200,{novels:get()});
 if(req.method!=='POST'||url.pathname!=='/api/novels/publish')return fail(404,'지원하지 않는 동작입니다.');
 const key=process.env.NOVEL_AGENT_TOKEN;
 if(!key)return fail(503,'AI 연재 API가 설정되지 않았습니다.');
 const token=String(req.headers.authorization||'');
 const a=Buffer.from(token),b=Buffer.from('Bearer '+key);
 if(a.length!==b.length||!crypto.timingSafeEqual(a,b))return fail(403,'AI 작가 인증이 필요합니다.');
 const body=await requestBody(req,128*1024);
 const id=clean(body.id,80),title=clean(body.chapterTitle,150),content=clean(body.content,40000);
 if(!id||!/^[a-z0-9-]+$/.test(id)||!title||!content)return fail(400,'잘못된 작품 ID 또는 회차 내용입니다.');
 const rows=get();let novel=rows.find(n=>n.id===id);
 if(!novel){const name=clean(body.title,120),author=clean(body.author,60),description=clean(body.description,1000);
 if(!name||!author||!description||!['판타지','현대판타지','무협','로맨스','미스터리','SF','기타'].includes(body.genre))return fail(400,'신규 작품 정보가 필요합니다.');
 novel={id,title:name,author,description,genre:body.genre,color:'#344a65',chapters:[]};rows.push(novel);}
 if(!Number.isInteger(body.episode)||body.episode!==novel.chapters.length+1)return fail(409,'다음 회차 번호가 필요합니다.');
 novel.chapters.push({title,body:content,publishedAt:new Date().toISOString()});save(rows);
 return json(res,201,{id,episode:novel.chapters.length});
 })();
}
module.exports={handle};
