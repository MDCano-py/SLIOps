// Flowline is independent of the authenticated app. No APIs, storage or user data.
const canvas = document.getElementById("flowline");
const ctx = canvas.getContext("2d"), size = 20, cell = canvas.width / size;
const score = document.getElementById("score"), status = document.getElementById("game-status");
const dirs = { up:[0,-1], down:[0,1], left:[-1,0], right:[1,0] };
let line, food, dir, next, running = false, paused = false, points = 0, timer = null;
function spawn() {
  const free = [];
  for (let y=0;y<size;y++) for(let x=0;x<size;x++) if(!line.some((p)=>p[0]===x&&p[1]===y)) free.push([x,y]);
  return free.length ? free[Math.floor(Math.random()*free.length)] : null;
}
function draw() {
  ctx.fillStyle="#102d2a"; ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.strokeStyle="#214540"; ctx.lineWidth=.5;
  for(let i=1;i<size;i++){ctx.beginPath();ctx.moveTo(i*cell,0);ctx.lineTo(i*cell,canvas.height);ctx.stroke();ctx.beginPath();ctx.moveTo(0,i*cell);ctx.lineTo(canvas.width,i*cell);ctx.stroke();}
  line.forEach(([x,y],i)=>{ctx.fillStyle=i===0?"#c0f3d9":"#36a78e";ctx.fillRect(x*cell+1,y*cell+1,cell-2,cell-2);});
  if(food){ctx.fillStyle="#e8cc76";ctx.fillRect(food[0]*cell+3,food[1]*cell+3,cell-6,cell-6);}
  score.textContent=String(points);
}
function stop(message){running=false;paused=false;clearInterval(timer);timer=null;status.textContent=message;}
function step(){
  if(!running||paused)return;
  dir=next;
  const [x,y]=[line[0][0]+dir[0],line[0][1]+dir[1]], eat=food&&x===food[0]&&y===food[1];
  const body=eat?line:line.slice(0,-1);
  if(x<0||x>=size||y<0||y>=size||body.some(p=>p[0]===x&&p[1]===y)){stop("Line stopped · restart");return;}
  line.unshift([x,y]);
  if(eat){points++;food=spawn();if(!food)stop("Network complete!");}else line.pop();
  draw();
}
function reset(){line=[[10,10],[9,10],[8,10]];dir=[1,0];next=dir;points=0;food=spawn();draw();}
function steer(key){if(!running||paused)return;const d=dirs[key];if(d&&!(d[0]===-dir[0]&&d[1]===-dir[1]))next=d;}
reset();
document.getElementById("start-game").onclick=()=>{stop("Ready");reset();running=true;status.textContent="Flowing";timer=setInterval(step,125);};
document.getElementById("pause-game").onclick=()=>{if(!running)return;paused=!paused;status.textContent=paused?"Paused":"Flowing";};
document.querySelectorAll("[data-dir]").forEach(b=>b.onclick=()=>steer(b.dataset.dir));
window.addEventListener("keydown",e=>{if(!running||e.altKey||e.ctrlKey||e.metaKey||e.target.closest?.("a, input, textarea"))return;const k={ArrowUp:"up",ArrowDown:"down",ArrowLeft:"left",ArrowRight:"right",w:"up",s:"down",a:"left",d:"right"}[e.key];if(k){e.preventDefault();steer(k);}});
document.addEventListener("visibilitychange",()=>{if(document.hidden&&running){paused=true;status.textContent="Paused";}});
