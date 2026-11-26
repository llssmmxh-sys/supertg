const $ = id => document.getElementById(id);
let token = localStorage.getItem("supertg_token") || "";
let me = null, peer = null, socket = null, authMode = "login";
let mediaRecorder = null, mediaStream = null, chunks = [], pendingKind = null, recordStarted = 0;
const messenger = $("messenger");
function api(url, options={}) {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(url, { ...options, headers }).then(async r => {
    const data = await r.json().catch(()=>({}));
    if (!r.ok) throw new Error(data.error || "Ошибка запроса");
    return data;
  });
}
function toast(message) {
  $("toast").textContent = message; $("toast").classList.remove("hidden");
  setTimeout(()=>$("toast").classList.add("hidden"), 2800);
}
function setTheme(theme) {
  document.body.dataset.theme = theme;
  localStorage.setItem("supertg_theme", theme);
}
setTheme(localStorage.getItem("supertg_theme") || "light");
document.querySelectorAll("[data-theme]").forEach(b=>b.addEventListener("click",()=>setTheme(b.dataset.theme)));
document.querySelectorAll("[data-auth]").forEach(b=>b.addEventListener("click",()=>{
  authMode=b.dataset.auth;
  document.querySelectorAll("[data-auth]").forEach(x=>x.classList.toggle("active",x===b));
  $("authSubmit").textContent=authMode==="login"?"Войти":"Создать аккаунт";
  $("password").autocomplete=authMode==="login"?"current-password":"new-password";
  $("authError").textContent="";
}));
$("authForm").addEventListener("submit", async e=>{
  e.preventDefault(); $("authError").textContent="";
  try {
    const data=await fetch(`/api/${authMode==="login"?"login":"register"}`,{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({username:$("username").value,password:$("password").value})
    }).then(async r=>{const d=await r.json();if(!r.ok)throw new Error(d.error);return d;});
    token=data.token;localStorage.setItem("supertg_token",token);await startApp();
  } catch(err){$("authError").textContent=err.message;}
});
async function startApp() {
  try {
    const data=await api("/api/me");me=data.user;
    $("auth").classList.add("hidden");messenger.classList.remove("hidden");
    $("myName").textContent=me.username;$("myAvatar").textContent=me.username[0].toUpperCase();
    $("settingsUser").textContent=`Вы вошли как @${me.username}`;
    connectSocket();loadUsers("");
  } catch { token="";localStorage.removeItem("supertg_token");$("auth").classList.remove("hidden");messenger.classList.add("hidden"); }
}
function connectSocket() {
  if(socket)socket.disconnect();
  socket=io({auth:{token}});
  socket.on("message",msg=>{
    if(peer && (msg.fromId===peer.id || msg.toId===peer.id)) appendMessage(msg);
    loadUsers($("search").value);
  });
  socket.on("connect_error",()=>toast("Не удалось подключиться к чату. Войдите снова."));
}
async function loadUsers(q) {
  try {
    const {users}=await api(`/api/users?q=${encodeURIComponent(q)}`);
    const list=$("userList");list.innerHTML="";
    if(!users.length){list.innerHTML=`<div class="empty-hint">${q?"Пользователи не найдены":"Найди собеседника по имени"}</div>`;return;}
    users.forEach(u=>{
      const item=document.createElement("div");item.className="user-item"+(peer?.id===u.id?" selected":"");
      const avatar=document.createElement("div");avatar.className="avatar";avatar.textContent=u.username[0].toUpperCase();
      const info=document.createElement("div");info.className="grow";
      const name=document.createElement("b");name.textContent=u.username;
      const sub=document.createElement("small");sub.textContent="Открыть переписку";
      info.append(name,sub);item.append(avatar,info);item.onclick=()=>openChat(u);list.append(item);
    });
  } catch(e){toast(e.message);}
}
let searchTimer; $("search").addEventListener("input",()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>loadUsers($("search").value),250);});
async function openChat(user) {
  peer=user;messenger.classList.add("chat-open");$("noChat").classList.add("hidden");$("activeChat").classList.remove("hidden");
  $("peerName").textContent=user.username;$("peerAvatar").textContent=user.username[0].toUpperCase();
  await loadUsers($("search").value);
  $("messages").innerHTML="";
  try { const data=await api(`/api/messages/${user.id}`);data.messages.forEach(appendMessage);scrollBottom(); }
  catch(e){toast(e.message);}
  $("messageInput").focus();
}
function appendMessage(m) {
  if(!peer || !((m.fromId===me.id&&m.toId===peer.id)||(m.fromId===peer.id&&m.toId===me.id)))return;
  if($(`msg-${m.id}`))return;
  const wrap=document.createElement("div");wrap.id=`msg-${m.id}`;wrap.className="bubble"+(m.fromId===me.id?" mine":"");
  if(m.kind==="text"){wrap.append(document.createTextNode(m.body));}
  else {
    const media=m.kind==="video"?document.createElement("video"):document.createElement("audio");
    media.controls=true;media.preload="metadata";
    if(m.kind==="video"){media.className="circle";media.playsInline=true;}
    wrap.append(media);
    api(m.mediaUrl).then(async response=>{
      if(!response.ok) throw new Error("media");
      const blob=await response.blob();media.src=URL.createObjectURL(blob);
    }).catch(()=>{media.replaceWith(document.createTextNode("Медиафайл недоступен"));});
    if(m.kind==="voice"){
      const btn=document.createElement("button");btn.className="transcribe";btn.textContent="Расшифровать голосовое";
      const result=document.createElement("div");result.className="transcript";
      btn.onclick=()=>transcribe(media,result,btn);wrap.append(btn,result);
    }
  }
  const time=document.createElement("div");time.className="time";
  time.textContent=new Date(m.createdAt.includes("T")?m.createdAt:m.createdAt.replace(" ","T")+"Z").toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"});
  wrap.append(time);$("messages").append(wrap);scrollBottom();
}
function scrollBottom(){$("messages").scrollTop=$("messages").scrollHeight;}
async function sendText() {
  const body=$("messageInput").value.trim();if(!body||!peer)return;
  $("messageInput").value="";
  try{const d=await api("/api/messages",{method:"POST",body:form({toId:peer.id,kind:"text",body})});appendMessage(d.message);}
  catch(e){toast(e.message);$("messageInput").value=body;}
}
function form(values){const f=new FormData();Object.entries(values).forEach(([k,v])=>f.append(k,v));return f;}
$("sendBtn").onclick=sendText;$("messageInput").addEventListener("keydown",e=>{if(e.key==="Enter")sendText();});
async function beginRecording(kind) {
  if(!peer)return toast("Сначала открой чат");
  if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)return toast("Запись не поддерживается этим браузером или нужен HTTPS");
  try {
    pendingKind=kind;
    mediaStream=await navigator.mediaDevices.getUserMedia(kind==="video"?{audio:true,video:{facingMode:"user"}}:{audio:true});
    chunks=[];mediaRecorder=new MediaRecorder(mediaStream);
    mediaRecorder.ondataavailable=e=>{if(e.data.size)chunks.push(e.data);};
    mediaRecorder.onstop=async()=>{
      const blob=new Blob(chunks,{type:mediaRecorder.mimeType|| (kind==="video"?"video/webm":"audio/webm")});
      mediaStream?.getTracks().forEach(t=>t.stop());mediaStream=null;
      $("recordPanel").classList.add("hidden");
      if(blob.size && pendingKind)await uploadMedia(blob,kind,Math.max(1,(Date.now()-recordStarted)/1000));
      pendingKind=null;
    };
    recordStarted=Date.now();mediaRecorder.start();$("recordLabel").textContent=kind==="video"?"Записывается кружочек…":"Записывается голосовое…";
    $("recordPanel").classList.remove("hidden");
  } catch(e){mediaStream?.getTracks().forEach(t=>t.stop());toast("Нет доступа к микрофону или камере: "+e.message);}
}
async function uploadMedia(blob,kind,duration) {
  try {
    const f=form({toId:peer.id,kind,duration:String(duration)});
    f.append("media",blob,kind==="video"?"circle.webm":"voice.webm");
    const data=await api("/api/messages",{method:"POST",body:f});appendMessage(data.message);toast("Сообщение отправлено");
  } catch(e){toast("Не удалось отправить: "+e.message);}
}
function stopRecording(send) {
  if(!mediaRecorder || mediaRecorder.state==="inactive")return;
  const recorder=mediaRecorder;
  if(!send){pendingKind=null;recorder.onstop=()=>{mediaStream?.getTracks().forEach(t=>t.stop());mediaStream=null;$("recordPanel").classList.add("hidden");toast("Запись отменена");};}
  recorder.stop();
}
$("recordBtn").onclick=()=>beginRecording("voice");$("videoBtn").onclick=()=>beginRecording("video");
$("finishRecord").onclick=()=>stopRecording(true);$("cancelRecord").onclick=()=>stopRecording(false);
$("attachBtn").onclick=()=>toast("Голосовые и кружочки записываются кнопками справа");
$("settingsBtn").onclick=()=>$("settings").classList.remove("hidden");
$("closeSettings").onclick=()=>$("settings").classList.add("hidden");
$("chatSettings").onclick=()=>$("settings").classList.remove("hidden");
$("backBtn").onclick=()=>messenger.classList.remove("chat-open");
$("logout").onclick=()=>{token="";localStorage.removeItem("supertg_token");socket?.disconnect();location.reload();};
function transcribe(media,result,button) {
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR){result.textContent="Расшифровка недоступна в этом браузере. Попробуй Chrome.";return;}
  const recognition=new SR();recognition.lang="ru-RU";recognition.interimResults=false;recognition.maxAlternatives=1;
  button.disabled=true;button.textContent="Слушаю…";
  recognition.onresult=e=>{result.textContent=e.results[0][0].transcript;button.textContent="Расшифровать ещё раз";button.disabled=false;};
  recognition.onerror=()=>{result.textContent="Не удалось распознать речь. Проверь поддержку браузера и разрешения.";button.disabled=false;button.textContent="Повторить расшифровку";};
  recognition.onend=()=>{button.disabled=false;if(button.textContent==="Слушаю…")button.textContent="Расшифровать голосовое";};
  try{recognition.start();}catch{button.disabled=false;button.textContent="Расшифровать голосовое";result.textContent="Не удалось начать распознавание.";}
}
if(token)startApp();
