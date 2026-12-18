// SPDX-License-Identifier: AGPL-3.0-only
// One indexed draw for the whole pad. Each vertex carries a control ID and a
// material ID (scripts/pack-controllers.js). Assets and attribution are local.
const vertex = `#version 300 es
layout(location=0) in vec3 point;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 ids;
layout(location=3) in vec2 uv;
uniform bool sony;
uniform vec4 sticks;
uniform float press[18];
uniform float pitch;
out vec3 local, N;
out vec2 tex;
flat out int id, key;
flat out float amount;
mat2 turn(float a){ return mat2(cos(a),sin(a),-sin(a),cos(a)); }
void main(){
  key=int(ids.x); id=int(ids.y); amount=press[key];
  tex=uv/8192.;
  local=point/10000.;
  vec3 p=local,n=normal;
  if(key==7 || key==8){
    bool left=key==7;
    vec3 pivot=sony ? vec3(left?-.834:.836,0.,.61) :
      (left?vec3(-.827,.401,.27):vec3(.416,-.113,.245));
    vec2 tilt=(left?sticks.xy:sticks.zw)*.44;
    p-=pivot;
    p.xz=turn(-tilt.x)*p.xz; n.xz=turn(-tilt.x)*n.xz;
    p.yz=turn(-tilt.y)*p.yz; n.yz=turn(-tilt.y)*n.yz;
    p+=pivot;
  }
  if(key>=16){
    vec2 hinge=sony?vec2(1.13,0.):vec2(.64,-.03);
    mat2 t=turn(-.39*amount);
    p.yz=hinge+t*(p.yz-hinge); n.yz=t*n.yz;
  } else if(key==5 || key==6){
    p.y-=amount*(sony?.063:.043);
  } else {
    p.z-=amount*(sony?.069:.035);
  }
  mat2 view=turn(pitch);
  p.yz=view*p.yz; n.yz=view*n.yz;
  N=n;
  p*=sony?.351:.594;
  float w=1.-p.z*.14;
  gl_Position=vec4(p.x,p.y*1.5,-p.z,w);
}`;

const fragment = `#version 300 es
precision highp float;
uniform bool sony;
uniform sampler2D skin;
in vec3 local,N;
in vec2 tex;
flat in int id,key;
flat in float amount;
out vec4 color;
float sq(vec2 p){return max(abs(p.x),abs(p.y));}
void main(){
  vec3 n=normalize(N);
  vec3 light=normalize(vec3(-.6,.93,.95));
  float d=max(dot(n,light),0.);
  float spec=pow(max(0.,dot(n,normalize(vec3(0,0,1)+light))),32.);
  float rim=pow(1.-clamp(n.z,0.,1.),3.);
  vec3 paint=vec3(.11,.12,.15);
  float ink=0.;
  if(sony){
    if(id==0 || (id>=6&&id<=9) || (id>=12&&id<=21) || id==39 || id==46||id==47)paint=vec3(.94,.949,.963);
    if(id==8)paint=vec3(.84,.86,.9);
    if(id==23||id==24)paint=vec3(.038,.044,.052);
    if(key==7||key==8){
      vec2 q=vec2(abs(local.x)-.834,local.y+.004);
      paint=vec3(.185,.195,.221);
      if(length(q)<.255)paint*=.74;
      if(length(q)>.27)paint+=.019*sin(atan(q.y,q.x)*120.);
    }
    if(id>=40&&id<=42)paint=vec3(.48,.5,.56);
    if(id==45)paint=vec3(.64,.66,.68);
    if(id>=64&&id<68){
      vec2 center=id==64?vec2(1.64,1.115):id==65?vec2(1.256,.729):id==66?vec2(1.64,.343):vec2(2.026,.731);
      vec2 q=local.xy-center;
      paint=vec3(.91,.934,.96)*(.81+.19*smoothstep(.096,.153,length(q)));
      float l=id==64?abs(max(abs(q.x)*.866+.50*q.y,-q.y)-.059):
        id==65?abs(sq(q)-.078):id==66?max(abs(abs(q.x)-abs(q.y))*.707,sq(q)-.08):abs(length(q)-.093);
      ink=1.-smoothstep(.009,.02,l);
    }
    if(id>=68 && (id-68)%3==0){
      paint=vec3(.82,.843,.885);
      vec2 q=id==68?local.xy-vec2(-1.64,1.04):id==71?vec2(-local.y+.72,local.x+1.33):id==74?vec2(local.x+1.65,-local.y+.408):vec2(local.y-.72,-local.x-1.956);
      ink=1.-smoothstep(.029,.037,max(.866*abs(q.x)+q.y*.5,-q.y));
    }
  } else {
    paint=texture(skin,tex).rgb*.88+vec3(.08,.084,.093);
    if(key>=1&&key<=4){
      paint=vec3(.095,.098,.11);
      if(id==2)paint=key==1?vec3(.44,.95,.25):key==2?vec3(1.,.26,.24):key==3?vec3(.24,.63,1.):vec3(1.,.83,.18);
    }
  }
  vec3 c=paint*(.62+.32*d+.088*n.y+.055*n.x+.054*n.z)+spec*(sony?.075:.124);
  c+=vec3(.22,.255,.34)*rim+vec3(.24,.35,.72)*pow(max(0.,dot(n,normalize(vec3(.86,.64,-.34)))),4.);
  if(sony){
    if(id==43)c=vec3(.155,.46,1.);
    if(id==44)c=vec3(.77,.87,1.);
    if(id==61)c=vec3(.046,.05,.077);
    c=mix(c,vec3(.17,.19,.24),ink);
  }
  if(!sony && id==2)ink=1.;
  c=mix(c,mix(vec3(.025,.44,.98)+.18*d,vec3(1),ink),min(1.,amount*1.4));
  color=vec4(c,1.);
}`;

// Order matches the control IDs baked into the models.
const bits = [0,4096,8192,16384,32768,256,512,64,128,1,2,4,8,16,32,65536];

export async function padModel(canvas, family, signal) {
  const sony = family === 'ps';
  const base = new URL('../../assets/controllers/', import.meta.url);
  const read = async file => {
    const response = await fetch(new URL(file, base), { signal });
    if (!response.ok) throw Error(file);
    return response;
  };
  const [data, skin] = await Promise.all([
    read(sony ? 'dualsense.bin' : 'xbox.bin').then(r => r.arrayBuffer()),
    sony ? null : read('xbox.png').then(r => r.blob()).then(blob => createImageBitmap(blob)),
  ]);
  if (signal.aborted) { skin?.close(); return; }
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, powerPreference: 'low-power' });
  if (!gl) { skin?.close(); throw Error('WebGL 2 unavailable'); }
  let raf = 0;
  signal.addEventListener('abort', () => {
    cancelAnimationFrame(raf);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }, { once: true });
  const image = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, image);
  if (skin) {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, skin);
    skin.close();
  } else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.generateMipmap(gl.TEXTURE_2D);
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const end = 4 + new DataView(data).getUint32(0, true) * 16;
  const count = (data.byteLength - end) / 4;
  for (const [type, array] of [[gl.ARRAY_BUFFER, new Uint8Array(data, 4, end-4)], [gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(data, end)]]) {
    gl.bindBuffer(type, gl.createBuffer());
    gl.bufferData(type, array, gl.STATIC_DRAW);
  }
  for (const [index, size, type, offset] of [[0,3,gl.SHORT,0], [1,3,gl.BYTE,6], [2,2,gl.UNSIGNED_BYTE,9], [3,2,gl.SHORT,12]]) {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, type, index === 1, 16, offset);
  }
  gl.enable(gl.DEPTH_TEST);
  const uniform = key => gl.getUniformLocation(program, key);
  gl.uniform1i(uniform('sony'), +sony);
  const sticks = uniform('sticks'), press = uniform('press[0]'), pitch = uniform('pitch');
  const current = new Float32Array(23), target = new Float32Array(23);
  let last = 0;
  function draw(time) {
    raf = 0;
    const blend = last ? Math.min(1, Math.max(.18, (time-last)/38)) : 1;
    last = time;
    let moving = false;
    for (let i=0; i<target.length; i++) {
      const delta = target[i]-current[i];
      if (Math.abs(delta) < .002 || blend === 1) current[i] = target[i];
      else { current[i] += delta*blend; moving = true; }
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniform1fv(press, current, 0, 18);
    gl.uniform4fv(sticks, current, 18, 4);
    gl.uniform1f(pitch, current[22]);
    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0);
    if (moving) raf = requestAnimationFrame(draw);
  }
  return frame => {
    for (let i=1; i<bits.length; i++) target[i] = (frame?.Buttons & bits[i]) ? 1 : 0;
    target[16] = (frame?.L || 0)/255;
    target[17] = (frame?.R || 0)/255;
    target[18] = frame?.LX || 0; target[19] = frame?.LY || 0;
    target[20] = frame?.RX || 0; target[21] = frame?.RY || 0;
    target[22] = .21 + .32 * Math.max(target[16],target[17]);
    if (!raf && target.some((v,i) => current[i] !== v)) {
      if (last) last = performance.now() - 12;
      raf = requestAnimationFrame(draw);
    }
  };
}
