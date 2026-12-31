'use strict';

/* Tauri 全局 API 命名空间（tauri.conf.json: withGlobalTauri = true） */
const core = window.__TAURI__?.core;
const eventApi = window.__TAURI__?.event;
const bridge = core && typeof core.invoke === 'function' ? core : null;
const errMsg = e => (e && typeof e === 'object' && typeof e.message === 'string') ? e.message : String(e ?? '未知错误');

const $=id=>document.getElementById(id),now=()=>performance.now(),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const label=(id,v)=>{const e=$(id);if(e)e.textContent=v};

let session=null, opening=false, armed=false, continuous=false, lastState=0, aux=null, pendingAux=false, pollBusy=false;
let tx=0,rx=0,bad=0,logLines=[],toastTimer,seq=0;
let ports=[], selectedPort='', portsKey='', scanning=false, systemInfo=null, permAdvisoryShown=false;

const names={1:'版本',16:'电机',17:'停机',18:'状态',19:'清零',32:'5 V',48:'亚博',49:'众灵'};
const errors=['成功','载荷长度错误','参数越界','不支持此命令','只读端口，请使用外接 CH340 接 J5','舵机未回复，请检查供电和 ID','舵机回包异常，请检查同 ID 冲突','舵机总线发送失败'];
const hex=a=>Array.from(a,n=>n.toString(16).padStart(2,'0').toUpperCase()).join(' ');
const le=n=>[n&255,(n>>8)&255];

function crc(a){let v=65535;for(const x of a){v^=x<<8;for(let i=0;i<8;i++)v=((v<<1)^((v&32768)?4129:0))&65535}return v}
function frame(id,cmd,p){const a=[1,id,cmd,p.length,...p];return new Uint8Array([170,85,...a,...le(crc(a)),13,10])}
function stats(){label('stats','发送 '+tx+'　有效应答 '+rx+'　异常 '+bad)}
function log(s){logLines.unshift(new Date().toLocaleTimeString('zh-CN',{hour12:false})+'  '+s);logLines.length=Math.min(logLines.length,100);label('log',logLines.join('\n'))}
function notice(s,c=''){$('notice').className=c;label('notice',s)}
function toast(s,error=false){log(s);clearTimeout(toastTimer);const t=$('toast');t.textContent=s;t.className=error?'err':'';t.hidden=false;toastTimer=setTimeout(()=>t.hidden=true,3600)}
function fail(s){toast(s,true);notice(s,'bad')}
$('clear').onclick=()=>{logLines=[];label('log','')};
$('help').onclick=()=>{const e=$('guide');e.hidden=e.open;e.open=!e.hidden;if(e.open)window.scrollTo(0,0)};

function online(){return !!session?.ready&&!session.closing}

/* ---------- 原生串口后端：端口发现 ---------- */

function setPermissionBanner(show,text=''){
  if(show){if(text)$('permText').textContent=text;$('permBanner').hidden=false}
  else $('permBanner').hidden=true;
}

function renderPorts(){
  const usbOnly=$('usbOnly').checked;
  const shown=usbOnly?ports.filter(p=>p.kind==='usb'):ports.slice();
  const real=shown.filter(p=>!p.simulated);
  const sims=shown.filter(p=>p.simulated);
  const sel=$('portSel');
  const previous=selectedPort;
  sel.innerHTML='';
  if(!shown.length){
    sel.add(new Option(usbOnly?'未检测到 USB 串口':'未检测到串口',''));
    selectedPort='';
  }else{
    if(!real.length){
      sel.add(new Option(usbOnly?'未检测到真实 USB 串口':'未检测到真实串口',''));
      selectedPort='';
    }
    for(const p of real){
      sel.add(new Option(p.label||p.path,p.path,false,p.path===previous));
    }
    for(const p of sims){
      sel.add(new Option(p.label||p.path,p.path,false,p.path===previous));
    }
    if(real.length){
      if(!shown.some(p=>p.path===previous))selectedPort=real[0].path;
      else selectedPort=previous;
    }else{
      selectedPort=sims.some(p=>p.path===previous)?previous:'';
    }
    sel.value=selectedPort;
  }
  const usb=ports.filter(p=>p.kind==='usb'&&!p.simulated).length;
  if(real.length)label('portHint','已发现 '+real.length+' 个端口（USB '+usb+' 个）');
  else if(usbOnly&&ports.length&&!sims.length)label('portHint','已隐藏非 USB 串口，取消勾选可显示全部');
  else if(sims.length)label('portHint','未发现真实串口，仅提供离线模拟（可在下拉框中选择）');
  else label('portHint','未检测到串口，请检查 USB 线、驱动或权限');
  controls();
  updateDiag();
}

function updatePermissionBanner(){
  const denied=ports.filter(p=>!p.accessible&&!p.simulated);
  if(denied.length){
    setPermissionBanner(true,'当前用户无权访问：'+denied.map(p=>p.path).join('、')+'。点右侧按钮，由系统授权写入 udev 规则并立即生效（需要管理员密码）。');
    return;
  }
  if(systemInfo?.is_linux&&!systemInfo.udev_rule_installed&&ports.some(p=>!p.simulated)&&!permAdvisoryShown){
    permAdvisoryShown=true;
    setPermissionBanner(true,'建议安装一次性的 USB 串口 udev 规则，之后任何用户都不再需要手动加 dialout 组或改权限。装有 polkit 时会弹出管理员授权窗口；没有则会给出 sudo 命令。');
  }
}

function updateDiag(){
  const lines=[];
  if(!bridge)lines.push('后端：未检测到 Tauri 运行时（请使用安装包运行，不要在普通浏览器中打开）');
  else lines.push('后端：Tauri 原生 serialport 串口（不依赖浏览器 Web Serial）');
  if(systemInfo){
    lines.push('系统：'+systemInfo.os+' / '+systemInfo.arch+'　应用版本：'+systemInfo.version);
    if(systemInfo.is_linux){
      lines.push('udev 规则：'+(systemInfo.udev_rule_installed?'已安装':'未安装'));
      lines.push('pkexec：'+(systemInfo.pkexec_path||'未找到（一键修复将提示 sudo 命令）'));
    }
  }else lines.push('环境信息尚未读取');
  lines.push('扫描结果（'+ports.length+'）：');
  if(!ports.length)lines.push('  （无）');
  for(const p of ports){
    const extra=[p.kind,p.product||p.chip||'',p.vid!=null?((p.vid.toString(16).padStart(4,'0')+' '+Number(p.pid).toString(16).padStart(4,'0'))):'',p.accessible?'可读写':'无权限',p.simulated?'模拟设备':''].filter(Boolean).join(' · ');
    lines.push('  '+p.path+'  '+extra);
  }
  label('diagText',lines.join('\n'));
}

async function scanPorts(showToast=false){
  if(!bridge){label('portHint','未连接原生后端');return}
  if(scanning)return;
  if(online()||opening){if(showToast)toast('请先断开当前串口再刷新。',true);return}
  scanning=true;
  try{
    const list=await bridge.invoke('list_ports');
    ports=Array.isArray(list)?list:[];
    const key=JSON.stringify(ports.map(p=>[p.path,p.label,p.kind,p.accessible]));
    if(key!==portsKey){portsKey=key;renderPorts()}
    else updateDiag();
    updatePermissionBanner();
    if(showToast)toast('串口列表已刷新');
  }catch(e){
    ports=[];
    label('portHint','扫描串口失败：'+errMsg(e));
    updateDiag();
  }finally{scanning=false}
}

$('portSel').onchange=()=>{selectedPort=$('portSel').value;};
$('usbOnly').onchange=()=>renderPorts();
$('refreshPorts').onclick=()=>{void scanPorts(true)};

$('fixPerm').onclick=async()=>{
  if(!bridge)return;
  const btn=$('fixPerm'),old=btn.textContent;
  btn.disabled=true;btn.textContent='等待管理员授权…';
  try{
    await bridge.invoke('fix_permissions');
    systemInfo=await bridge.invoke('system_info');
    await scanPorts();
    setPermissionBanner(false);
    permAdvisoryShown=true;
    toast('串口权限已修复，正在重新扫描。');
  }catch(e){
    const msg=errMsg(e);
    setPermissionBanner(true,msg);
    fail('一键修复未完成：'+msg);
  }finally{btn.disabled=false;btn.textContent=old}
};

/* ---------- 请求 / 应答 ---------- */

function request(s,cmd,p=[],timeout=240,quiet=false){
 if(!s||s!==session||!s.opened||s.closing&&cmd!==17)return Promise.reject(Error('串口已断开'));
 let id=seq=(seq+1)&255;
 while(s.wait.has(id))id=seq=(seq+1)&255;
 const packet=frame(id,cmd,p);
 return new Promise((resolve,reject)=>{
  const entry={cmd,resolve,reject,start:now(),quiet};
  function abort(err){if(s.wait.get(id)!==entry)return;s.wait.delete(id);clearTimeout(entry.timer);bad++;stats();reject(err)}
  entry.timer=setTimeout(()=>abort(Error(names[cmd]+'应答超时')),timeout);
  s.wait.set(id,entry);tx++;stats();
  if(!quiet||$('trace').checked)log('TX '+hex(packet));
  const payload=Array.from(packet);
  bridge.invoke('write_port',{data:payload}).catch(e=>abort(Error('写入失败 '+errMsg(e))));
 })
}
function parse(s,chunk){
 for(const v of chunk)s.buf.push(v);
 const b=s.buf;
 while(b.length>=2){
  if(b[0]!=170||b[1]!=85){b.shift();continue}
  if(b.length<6)return;
  const n=b[5],end=n+6;
  if(b[2]!==1||n<1||n>48){b.shift();continue}
  if(b.length<end+4)return;
  if(b[end+2]!==13||b[end+3]!==10||crc(b.slice(2,end))!==(b[end]|b[end+1]<<8)){b.shift();bad++;stats();continue}
  const a=b.splice(0,end+4),entry=s.wait.get(a[3]);
  if(!entry||a[4]!=(entry.cmd|128))continue;
  s.wait.delete(a[3]);clearTimeout(entry.timer);rx++;
  if(!entry.quiet||$('trace').checked||a[6])log('RX '+hex(a));
  if(a[6]){bad++;entry.reject(Error(names[entry.cmd]+' · '+(errors[a[6]]||'未知错误')+' ['+hex([a[6]])+']'))}
  else{
   if(entry.cmd===18)label('latency',Math.round(now()-entry.start)+' ms');
   entry.resolve(Uint8Array.from(a.slice(7,end)));
  }
  stats();
 }
}

function controls(){
 const ok=online(),can=ok&&armed;
 $('connect').disabled=opening||!!session?.closing||(!ok&&!selectedPort);
 $('connect').classList.toggle('on',ok);label('connectText',session?.closing?'断开中':opening?'连接中…':ok?'断开串口':'连接串口');
 label('link',ok?'J5 已连接':opening?'握手中':'未连接');$('led').classList.toggle('on',ok);
 $('arm').disabled=!ok;$('arm').classList.toggle('on',can);label('arm',can?'锁定控制':'启用控制');
 $('stop').disabled=!ok;$('zero').disabled=!can;$('assign').disabled=!can||idBusy;$('readAll').disabled=!ok||readingAll;
 $('refreshPorts').disabled=online()||opening;$('portSel').disabled=online()||opening;$('usbOnly').disabled=online()||opening;
 for(const m of motors){m.f.disabled=m.r.disabled=!can;m.stop.disabled=!can}
 for(const x of servos){x.read.disabled=!ok||x.busy;x.send.disabled=x.mid.disabled=!can||x.busy;x.id.disabled=x.busy}
 for(const k of ['aux0','aux1','auxOff'])$(k).disabled=!can||pendingAux||aux===null;
}

/* ---------- 连接 / 断开 ---------- */

async function connect(){
 if(session||opening)return;
 if(!bridge){fail('未检测到原生串口后端。请用 Windows / Linux 安装包运行本程序，不要用普通浏览器直接打开页面。');return}
 if(!selectedPort){fail('请先在上方选择串口设备。');return}
 opening=true;controls();let s=null;
 try{
  notice('正在打开 '+selectedPort+'，请稍候…');
  await bridge.invoke('open_port',{path:selectedPort,baud:115200});
  s={wait:new Map(),buf:[],ready:false,closing:false,opened:true,path:selectedPort};session=s;
  tx=rx=bad=0;stats();notice('正在用 115200、8N1 查询 J5，请稍候…');
  let info;
  for(let i=0;i<9&&!s.closing;i++){
   try{info=await request(s,1,[],300);break}catch(e){if(s.closing)throw e;await sleep(70)}
  }
  if(!info)throw Error('J5 无应答。请选外接模块，检查 TX / RX 交叉、共地、供电和 BOOT0 接地。板载 Type-C 不支持此控制方式。');
  if(info.length!==4||info[0]!==2||info[3]!==4||info[2]>2)throw Error('未识别到 CyberCar V2 四路控制器');
  const st=await request(s,18);
  if(s!==session||s.closing)return;
  showState(st);s.ready=true;lastMotor=0;lastPoll=now();label('fw','CyberCar '+info[0]+'.'+info[1]);label('clock',['8 MHz · HSI','72 MHz · HSE','64 MHz · HSI'][info[2]]);
  notice('J5 通信正常。请确认已接 12 V、开关为 ON、车轮架空，点击「启用控制」后可试转。','good');
  log('J5 握手通过，未发送运动指令');s.timer=setInterval(()=>tick(s),25);
 }catch(e){
  if(s&&!s.closing)await disconnect(s,'',true);
  else if(s&&session===s){session=null;controls()}
  const msg=errMsg(e);
  if(e?.name==='NotFoundError')notice('已取消选择串口。');
  else{
   if(e?.code==='permission'){setPermissionBanner(true,msg);updatePermissionBanner()}
   fail(msg);
  }
 }finally{opening=false;controls()}
}

async function disconnect(s,reason='',lost=false){
 if(!s||s.closing||s!==session)return;
 const wasDriving=moving()||motorBusy;
 s.closing=true;clearInterval(s.timer);armed=false;clearMotion();controls();
 if(!lost&&s.ready&&wasDriving){try{await request(s,17,[],180)}catch{reason='停止未确认，请核对电机状态，必要时切断 12 V。'}}
 for(const entry of s.wait.values()){clearTimeout(entry.timer);entry.reject(Error('串口已断开'))}
 s.wait.clear();
 try{if(bridge)await bridge.invoke('close_port')}catch{}
 if(session!==s)return;
 session=null;aux=null;pendingAux=false;motorBusy=false;pollBusy=false;stopBusy=false;lastState=0;readingAll=false;idBusy=false;
 for(const id of ['clock','latency','drive'])label(id,'—');
 label('fw','待识别');updateAux();$('release').checked=false;$('alone').checked=false;
 for(const m of motors){m.history=[];m.countValue=null;m.probe=null;m.result.hidden=true;m.path.setAttribute('d','');m.rate.textContent=m.count.textContent=m.pwm.textContent='—'}
 for(const x of servos){x.busy=false;resetServo(x)}
 controls();log(reason||'串口已关闭');notice(reason||'已断开。重新连接后需再次启用控制。',reason?'bad':'');
 setTimeout(()=>{if(!session&&!opening)void scanPorts()},200);
}
$('connect').onclick=()=>online()?disconnect(session):connect();

/* ---------- 安全 / 控制逻辑（与原页面一致） ---------- */

function setLock(text){
 armed=false;$('release').checked=false;controls();notice(text);
}
$('arm').onclick=()=>{
 if(!online())return;
 if(armed){halt('已锁定控制',true);return}
 if(now()-lastState>600||stopBusy){fail('请等候有效状态回包。');return}
 armed=true;controls();notice('控制已启用。Esc 停止四路直流电机，舵机和 5 V 输出保持原状态。','good')
};
const motors=[],servos=[];
let motorBusy=false,stopBusy=false,lastMotor=0,lastPoll=0,dirty=false,readingAll=false,idBusy=false;
const motorIcon='<svg viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-width="1.8"><path d="M3 9h4l3-3h10l3 3v10l-3 3H10l-3-3H3zM23 12h4v4h-4M7 9v10M11 10v8m4-8v8m4-8v8"/></svg>';
function makeMotor(i){
 const a=document.createElement('article');a.className='motor';a.id='m'+i;
 a.innerHTML=`<div class="between"><div class="flex"><span class="chip">${motorIcon}</span><h3>M${i+1}</h3><span class="tag">J${12+i}</span></div><small class="direction">待机</small></div>
 <div class="plot"><div class="between"><div><strong>—</strong> <small>计数/s</small></div><small>板端 PWM <span class="pwm">—</span></small></div><svg viewBox="0 0 240 40" preserveAspectRatio="none"><line x1="0" x2="240" y1="20" y2="20"/><path/></svg><div class="between"><small>编码器累计</small><span class="count mono">—</span></div></div>
 <div class="between"><b>设定 PWM</b><span class="speed">20%</span></div>
 <div class="row"><button class="minus" aria-label="M${i+1} 减速 5%">−</button><input type="range" aria-label="M${i+1} 占空比" min="0" max="100" value="20"><button class="plus" aria-label="M${i+1} 加速 5%">＋</button></div>
 <div class="buttons"><button class="r">↶ 反转</button><button class="brake">停止</button><button class="f">↷ 正转</button></div><div class="probe" hidden></div>`;
 $('motors').append(a);
 const q=t=>a.querySelector(t),m={a,i,dir:0,until:0,r:q('.r'),f:q('.f'),stop:q('.brake'),range:q('input'),rate:q('strong'),count:q('.count'),pwm:q('.pwm'),path:q('.plot path'),result:q('.probe'),history:[],probe:null,countValue:null};
 motors.push(m);
 function change(v){
  m.range.value=Math.min(100,Math.max(0,v));q('.speed').textContent=m.range.value+'%';
  if(m.dir){if(!+m.range.value)direction(m,0);else dirty=true}
 }
 m.range.oninput=()=>change(+m.range.value);q('.minus').onclick=()=>change(+m.range.value-5);q('.plus').onclick=()=>change(+m.range.value+5);
 m.f.onclick=()=>direction(m,1);m.r.onclick=()=>direction(m,-1);m.stop.onclick=()=>direction(m,0)
}
function paintMotor(m){
 m.a.classList.toggle('live',!!m.dir);m.f.classList.toggle('active',m.dir===1);m.r.classList.toggle('active',m.dir===-1);
 m.a.querySelector('.direction').textContent=m.dir?(m.dir>0?'正转':'反转')+(continuous?' · 连续':' · 点动'):'待机'
}
function moving(){return motors.some(m=>m.dir)}
function clearMotion(){if(session)session.wasDriving=false;for(const m of motors){m.dir=m.until=0;paintMotor(m)}dirty=false}
function finishProbe(m,text,cls=''){
 m.probe=null;m.result.textContent=text;m.result.className='probe '+cls;m.result.hidden=false;log('M'+(m.i+1)+' '+text)
}
function direction(m,d){
 if(!online()||stopBusy||d&&!armed||idBusy)return;
 if(d&&now()-lastState>480){fail('状态更新滞后，请稍后重试。');return}
 if(d)notice('运行中请观察板端 PWM 和编码器计数。按 Esc 停止四路电机。');
 if(d&&!+m.range.value){toast('请先设定非零占空比。',true);return}
 if(d&&m.dir===-d){direction(m,0);toast('已停止该路，请等轮子停稳再点击换向。');return}
 if(!armed)return;
 m.result.hidden=true;m.probe=null;
 if(d&&!continuous&&m.countValue!==null){
  m.probe={start:m.countValue,until:now()+720,ack:false,ran:false};
  m.result.textContent='正在核对回包和计数…';m.result.className='probe';m.result.hidden=false
 }
 m.dir=d;m.until=d&&!continuous?now()+500:0;paintMotor(m);
 dirty=true;if(!moving())void halt('已停止直流电机');else tick(session);
}
async function halt(reason,lock=false){
 const s=session;clearMotion();
 if(reason!=='点动结束')for(const m of motors)if(m.probe)finishProbe(m,'本次点动已中止');
 if(lock)setLock(reason);
 if(!online()||stopBusy)return;
 stopBusy=true;
 try{await request(s,17);if(session===s&&!s.closing){log(reason);if(!lock)notice(reason+'。舵机和备用电源保持原状态。')}}
 catch(e){if(session===s&&!s.closing){setLock('停机未确认');fail('停机未确认，请立即检查，必要时切断 12 V。')}}
 finally{if(s===session)stopBusy=false}
}
$('stop').onclick=()=>halt('四路已停机');
function suspend(){if(online()&&armed){if(moving()||motorBusy)void halt('页面失焦，停止并锁定控制',true);else setLock('页面失焦，已锁定控制。')}}
window.addEventListener('blur',suspend);
document.addEventListener('visibilitychange',()=>{if(document.hidden)suspend()});
window.addEventListener('pagehide',()=>{suspend();if(session)void disconnect(session)});
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.repeat&&online()){e.preventDefault();void halt('四路已停机')}});
function mode(v){if(moving()||motorBusy)void halt('切换模式，已停止四路');continuous=v;
 for(const key of ['run','pulse']){const chosen=(key==='run')===v;$(key).classList.toggle('chosen',chosen);$(key).setAttribute('aria-pressed',String(chosen))}
}
$('pulse').onclick=()=>mode(false);$('run').onclick=()=>mode(true);

function showState(p){
 if(p.length!==42)throw Error('状态帧长度异常');
 const d=new DataView(p.buffer,p.byteOffset,p.byteLength);lastState=now();
 label('drive',p[0]&2?'指令超时':p[0]&1?'已使能':'待机');
 if(!pendingAux){aux=p[1]&3;updateAux()}
 for(const m of motors){
  const i=m.i,rate=d.getInt32(18+4*i,true),pwm=d.getInt16(34+2*i,true);
  m.countValue=d.getInt32(2+4*i,true);
  if(m.probe){
   const test=m.probe;test.ran||=pwm!==0;
   if(now()>=test.until){
    const delta=(m.countValue-test.start)|0;
    if(!test.ack)finishProbe(m,'未确认控制板应答，请查通信记录。','bad');
    else if(delta)finishProbe(m,'已应答 · 计数变化 '+(delta>0?'+':'')+delta,'good');
    else finishProbe(m,test.ran?'板端 PWM 非零，计数无变化。检查供电、转动情况及 A/B 相。':'已应答，未采到非零 PWM 或计数变化。','bad')
   }
  }
  m.rate.textContent=rate;m.count.textContent=m.countValue;m.pwm.textContent=pwm/10+'%';
  const h=m.history;h.push(rate);if(h.length>50)h.shift();
  const max=Math.max(20,...h.map(Math.abs));m.path.setAttribute('d',h.map((x,j)=>(j?'L':'M')+((50-h.length+j)*240/49).toFixed(1)+' '+(20-17*x/max).toFixed(2)).join(' '))
 }
 if(p[0]&2&&moving()&&online()&&!motorBusy)void halt('固件已触发失联停车，请检查串口后重新启用。',true);
}
function tick(s){
 if(s!==session||!online())return;
 const t=now();
 if(t-lastState>850){void disconnect(s,'状态回包中断，已停止发送。请确认电机已停，重新连接。');return}
 if(moving()&&(document.hidden||!armed||(lastMotor&&t-lastMotor>320&&s.wasDriving))){void halt('控制刷新中断，已锁定。',true);return}
 for(const m of motors)if(m.until&&m.until<=t){m.dir=m.until=0;paintMotor(m);dirty=true}
 if(dirty&&!moving()){void halt('点动结束');return}
 if(moving()&&!motorBusy&&!stopBusy&&(dirty||t-lastMotor>=90)){
  const changed=dirty;
  motorBusy=true;dirty=false;lastMotor=t;s.wasDriving=true;
  const tests=motors.filter(m=>m.dir&&m.probe).map(m=>m.probe);
  request(s,16,motors.flatMap(m=>le(m.dir*Number(m.range.value)*10)),210,!changed)
   .then(()=>{for(const test of tests)test.ack=true})
   .catch(e=>{if(session===s&&!s.closing){void halt(e.message+'，已锁定控制。',true);toast(e.message,true)}})
   .finally(()=>{if(session===s)motorBusy=false})
 }
 if(!pollBusy&&t-lastPoll>=180){
  lastPoll=t;pollBusy=true;
  request(s,18,[],290,true).then(v=>{if(s===session&&!s.closing)showState(v)})
   .catch(e=>{if(s===session&&!s.closing){log(e.message);if(moving())void halt(e.message+'，已锁定。',true)}})
   .finally(()=>{if(s===session)pollBusy=false})
 }
}
$('zero').onclick=async()=>{if(!online()||!armed)return;if(moving()||motors.some(m=>m.probe)){toast('请等电机停稳且点动检测完成后再清零。',true);return}try{await request(session,19);toast('四路累计计数已清零')}catch(e){fail(errMsg(e))}};
function updateAux(){
 for(let i=0;i<2;i++){let on=aux!==null&&!!(aux&(1<<i));label('aux'+i,'J'+(10+i)+'　'+(aux===null?'—':on?'已开':'已关'));$('aux'+i).classList.toggle('active',on)}
}
async function power(mask){
 if(!online()||!armed||pendingAux||aux===null)return;
 pendingAux=true;controls();const s=session;
 try{await request(s,32,[mask]);if(s===session){aux=mask;updateAux();toast('备用输出已更新')}}
 catch(e){fail(errMsg(e))}
 finally{if(s===session){pendingAux=false;controls()}}
}
$('aux0').onclick=()=>power(aux^1);$('aux1').onclick=()=>power(aux^2);$('auxOff').onclick=()=>power(0);
const types=[
 {name:'亚博',model:'YB-SD15M',j:'J6 / J7',cmd:48,min:96,max:4000,angle:300,lo:1,hi:250},
 {name:'众灵',model:'ZP10S',j:'J8 / J9',cmd:49,min:500,max:2500,angle:270,lo:0,hi:254}
];
function raw(t,angle){return Math.round(t.min+angle*(t.max-t.min)/t.angle)}
function degrees(t,value){return (value-t.min)*t.angle/(t.max-t.min)}
function makeBus(t,b){
 const bus=document.createElement('article');bus.className='bus '+(b?'zl':'yb');
 bus.innerHTML=`<div class="between"><h3>${t.name} <span class="mono">${t.model}</span></h3><span class="mono">${t.j}</span></div>`;$('buses').append(bus);
 for(let i=0;i<2;i++){
  const row=document.createElement('div');row.className='servo';row.id='s'+b+i;
  const title=t.name+' '+(i+1);
  row.innerHTML=`<div class="between"><div class="flex"><b>${title}</b><label>ID <input aria-label="${title} 设备 ID" class="sid" type="number" min="${t.lo}" max="${t.hi}" value="${t.lo+i}"></label></div><button class="read">读取角度</button></div>
  <div class="sbody"><div class="dial"><svg viewBox="0 0 110 65" fill="none"><path d="M7 54a48 48 0 0 1 96 0" stroke="#e3ebf1" stroke-width="7" stroke-linecap="round"/><path class="arc" d="M7 54a48 48 0 0 1 96 0" stroke="currentColor" stroke-width="7" stroke-linecap="round" pathLength="100" stroke-dasharray="0 101" opacity="0"/><circle class="dot" cx="55" cy="6" r="4" fill="white" stroke="currentColor" stroke-width="2"/></svg><b class="actual">—</b><small>角度回读</small></div>
  <div><div class="between"><label>目标 <input aria-label="${title} 目标角度" type="number" class="degree" value="${t.angle/2}" min="0" max="${t.angle}" step="0.1"> °</label><small class="raw mono"></small></div>
  <input aria-label="${title} 角度滑块" type="range" min="0" max="${t.angle}" step="0.1" value="${t.angle/2}"><div class="between angles"><span>0°</span><span>${t.angle/2}°</span><span>${t.angle}°</span></div></div></div>
  <div class="feedback"><span class="smsg">等待读取</span><div class="cluster"><button class="mid">回中</button><button class="primary send">发送目标</button></div></div>`;
  bus.append(row);const q=k=>row.querySelector(k);
  const x={t,row,title,id:q('.sid'),read:q('.read'),send:q('.send'),mid:q('.mid'),range:q('[type=range]'),num:q('.degree'),arc:q('.arc'),dot:q('.dot'),actual:q('.actual'),msg:q('.smsg'),raw:q('.raw'),busy:false,rev:0};
  servos.push(x);
  x.id.oninput=()=>resetServo(x);
  x.range.oninput=()=>target(x,+x.range.value);
  x.num.oninput=()=>{if(x.num.validity.valid&&x.num.value!=='')target(x,x.num.valueAsNumber,false);else x.raw.textContent='超出范围'};
  x.read.onclick=()=>servo(x,false);x.send.onclick=()=>servo(x,true);
  x.mid.onclick=()=>{target(x,t.angle/2);void servo(x,true)};
  x.range.onchange=()=>{if($('release').checked&&armed&&online())void servo(x,true)};
  target(x,t.angle/2)
 }
}
function target(x,v,write=true){
 if(write)x.num.value=v;x.range.value=v;x.raw.textContent='P '+raw(x.t,v);
 x.dot.setAttribute('transform','rotate('+(v/x.t.angle*180-90)+' 55 54)')
}
function status(x,msg,bad=false){x.msg.textContent=msg;x.msg.className='smsg'+(bad?' bad':'')}
function resetServo(x){
 x.rev++;clearTimeout(x.follow);x.arc.setAttribute('opacity','0');x.actual.textContent='—';status(x,'等待读取')
}
function validateId(input,t){
 const n=input.valueAsNumber;if(!Number.isInteger(n)||n<t.lo||n>t.hi)throw Error(t.name+' ID 应为 '+t.lo+'–'+t.hi);return n
}
async function readPosition(s,t,id){
 const result=await request(s,t.cmd,[1,id],400);
 if(result.length!==3)throw Error('角度应答长度异常');
 const p=result[0]+result[1]*256;
 return {p,angle:degrees(t,p),code:result[2]}
}
async function servo(x,move){
 const s=session,t=x.t;
 if(!online()||x.busy||move&&!armed||idBusy)return;
 x.busy=true;controls();let rev=++x.rev;clearTimeout(x.follow);
 try{
  const id=validateId(x.id,t);
  if(servos.some(y=>y!==x&&y.t===t&&y.id.valueAsNumber===id))throw Error('同品牌的两路目标 ID 重复，请检查');
  if(move){
   const a=x.num.valueAsNumber,ms=+$('duration').value;
   if(!Number.isFinite(a)||a<0||a>t.angle||!x.num.validity.valid)throw Error('目标角度应在 0–'+t.angle+'°');
   const p=raw(t,a);
   await request(s,t.cmd,[0,id,...le(p),...le(ms)]);
   if(s!==session||x.rev!==rev||s.closing)return;
   status(x,'已发送 '+a+'°，等待回读');
   x.follow=setTimeout(()=>{if(session===s&&rev===x.rev&&online())void servo(x,false)},ms+160)
  }else{
   status(x,'正在读取…');const v=await readPosition(s,t,id);
   if(s!==session||x.rev!==rev||s.closing)return;
   x.actual.textContent=v.angle.toFixed(1)+'°';x.arc.setAttribute('opacity','1');
   x.arc.setAttribute('stroke-dasharray',Math.max(0,Math.min(100,v.angle/t.angle*100))+' 101');
   status(x,'P '+v.p+' · '+new Date().toLocaleTimeString('zh-CN',{hour12:false})+(v.code?' · 状态 '+hex([v.code]):v.p<t.min||v.p>t.max?' · 超出标称范围':''),!!v.code||v.p<t.min||v.p>t.max)
  }
 }catch(e){if(session===s&&!s.closing){x.actual.textContent='—';x.arc.setAttribute('opacity','0');status(x,errMsg(e),true);log(x.title+' '+errMsg(e))}}
 finally{if(session===s){x.busy=false;controls()}}
}
$('readAll').onclick=async()=>{
 const s=session;if(!online()||readingAll||idBusy)return;
 readingAll=true;controls();
 try{for(const x of servos){if(session!==s||!online())break;await servo(x,false);await sleep(35)}}
 finally{if(session===s){readingAll=false;controls()}}
};
$('brand').onchange=()=>{const t=types[+$('brand').value];$('oldID').value=t.lo;$('newID').value=t.lo+1;$('alone').checked=false};
$('assign').onclick=async()=>{
 const s=session;if(!armed||!online()||idBusy)return;
 const say=msg=>label('idResult',msg);
 if(!$('alone').checked||moving()||readingAll||servos.some(x=>x.busy)){say('请确认该品牌只接了一只，电机已停止且没有其他读写。');return}
 const t=types[+$('brand').value];idBusy=true;controls();
 try{
  const a=validateId($('oldID'),t),b=validateId($('newID'),t);
  if(a===b)throw Error('原 ID 和新 ID 不能相同');
  if(!confirm('确认仅接了一只'+t.name+'舵机，并将它的设备 ID 从 '+a+' 改为 '+b+'？'))return;
  say('正在核对原 ID…');await readPosition(s,t,a);
  if(!armed||!online()||s!==session||moving())throw Error('控制已锁定或正在运行，取消写入');
  await request(s,t.cmd,[2,a,b]);say('已发送修改，正在核对新 ID…');
  await sleep(350);const v=await readPosition(s,t,b);
  say(t.name+' ID '+b+' 回读成功，位置 '+v.p+'。请在上方设置对应 ID。')
 }catch(e){say('未验证成功，先核对原 ID 与新 ID。'+errMsg(e))}
 finally{$('alone').checked=false;idBusy=false;controls()}
};

/* ---------- 启动 ---------- */

for(let i=0;i<4;i++)makeMotor(i);types.forEach(makeBus);controls();stats();

async function initBackend(){
 if(!bridge){
  label('platformLine','J5 / UART4　115200 · 8N1　·　浏览器预览（无串口）');
  updateDiag();
  notice('未检测到原生串口后端。请用安装包运行本程序；此处仅可预览界面。','bad');
  return;
 }
 label('platformLine','J5 / UART4　115200 · 8N1　·　原生串口后端');
 try{
  systemInfo=await bridge.invoke('system_info');
  await eventApi.listen('serial-data',ev=>{
   if(session&&!session.closing&&Array.isArray(ev.payload))parse(session,Uint8Array.from(ev.payload));
  });
  await eventApi.listen('serial-closed',ev=>{
   const p=ev.payload||{};
   if(session)void disconnect(session,'串口已断开：'+(p.message||'设备可能被拔出')+'。请确认电机已停稳。',true);
  });
 }catch(e){
  fail('初始化原生串口后端失败：'+errMsg(e));
 }
 await scanPorts();
 updateDiag();
 if(systemInfo?.is_linux&&!systemInfo.udev_rule_installed&&!ports.some(p=>!p.simulated)){
  label('portHint','未检测到串口。插上 CH340 后点“刷新”；若仍无权限，点“一键修复”。');
 }
}
window.addEventListener('unhandledrejection',ev=>{if(ev.reason)log('后台异常 '+errMsg(ev.reason))});
void initBackend();
