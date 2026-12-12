#!/usr/bin/env python3
"""Render six optional menu tracks and ten navigation tones from synthesis recipes."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile
import wave

import numpy as np
from scipy.signal import butter, sosfilt

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "renderer/sounds/generated")
out = parser.parse_args().output
out.mkdir(parents=True, exist_ok=True)
manifest = out / "pack.json"
manifest.unlink(missing_ok=True)

R = 44100
rng = np.random.default_rng(20261211)
def hz(m):return 440*2**((m-69)/12)
def make(duration):return np.zeros((round(duration*R),2),np.float32)
def add(a,at,d,n,amp,kind='pad',pan=0):
    N=int(d*R);t=np.arange(N)/R;f=hz(n);p=2*np.pi*f*t
    if kind=='pad':
        s=.65*np.sin(p+.3*np.sin(2*np.pi*.31*t))+.23*np.sin(p*2.002)+.12*np.sin(p*.998);env=np.sin(np.pi*np.minimum(t/d,1))**1.5
    elif kind=='bell':
        s=np.sin(p)+.24*np.sin(2.01*p)*np.exp(-t*5)+.16*np.sin(3.99*p)*np.exp(-t*10);env=np.minimum(t/.012,1)*np.exp(-t*2.6)*np.minimum((d-t)/.12,1)
    elif kind=='piano':
        s=np.sin(p)+.32*np.sin(2*p)*np.exp(-t*3)+.13*np.sin(3*p)*np.exp(-t*5);env=np.minimum(t/.007,1)*np.exp(-t*1.8)*np.minimum((d-t)/.1,1)
    elif kind=='bass':
        s=np.sin(p)+.22*np.sin(2*p);env=np.minimum(t/.015,1)*np.exp(-t*2.8)*np.minimum((d-t)/.07,1)
    elif kind=='retro':
        s=sum(np.sin(k*p)/k for k in [1,3,5,7]);env=np.minimum(t/.008,1)*np.exp(-t*3)*np.minimum((d-t)/.05,1)
    else:
        s=np.sin(p);env=np.sin(np.pi*t/d)**2
    v=(s*env*amp).astype(np.float32);i=round(at*R);idx=(np.arange(N)+i)%len(a);a[idx,0]+=v*np.sqrt((1-pan)/2);a[idx,1]+=v*np.sqrt((1+pan)/2)
def drum(a,at,kind,amp):
    d=.18 if kind=='kick' else .08;t=np.arange(int(d*R))/R
    if kind=='kick':v=np.sin(2*np.pi*(48*t+65*(1-np.exp(-t*40))/40))*np.exp(-t*24)
    else:v=sosfilt(butter(2,4500,fs=R,btype='highpass',output='sos'),rng.normal(0,1,len(t)))*np.exp(-t*70)
    v*=np.minimum(t/.003,1)*amp;idx=(np.arange(len(v))+round(at*R))%len(a);a[idx]+=v[:,None]
def finish(a,name,peak=.50):
    a=a*(peak/max(np.max(np.abs(a)),.0001));
    with tempfile.TemporaryDirectory() as folder:
        tmp = Path(folder) / "sample.wav"
        with wave.open(str(tmp),'wb') as w:w.setnchannels(2);w.setsampwidth(2);w.setframerate(R);w.writeframes((a*32767).astype('<i2').tobytes())
        subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(tmp),'-c:a','libvorbis','-q:a','4',str(out/(name+'.ogg'))],check=True)
# Each track has its own chord progression, rhythmic structure and melodic motif.
# Classic: drifting major-seventh pads, no beat.
a=make(32)
for i,ch in enumerate([[48,55,59,64],[45,52,55,60],[41,48,52,57],[43,50,57,62]]):
 for j,n in enumerate(ch):add(a,i*8,8,n,.16,'pad',(j-1.5)*.36)
 for j,n in enumerate([ch[2]+12,ch[3]+12,ch[1]+12]):add(a,i*8+1.4+j*2.1,2.6,n,.05,'bell',(-1)**j*.5)
finish(a,'music_classic')
# Azure: gentle piano theme in 3/4, independently composed.
b=.65;a=make(b*48);chords=[[50,57,62,65],[46,53,58,62],[48,55,60,64],[45,52,57,61],[50,57,62,69],[53,60,65,69],[46,53,58,65],[45,52,57,64]];mel=[[69,65,64],[62,65,69],[67,64,60],[61,64,69],[74,72,69],[65,69,72],[70,65,62],[64,61,57]]
for i,ch in enumerate(chords):
 for j in range(6):add(a,(i*6+j)*b,1.9,ch[[0,2,1,3,1,2][j]],.12,'piano',-.25)
 for j,n in enumerate(mel[i]):add(a,(i*6+j*2)*b,1.7,n,.16,'piano',.35)
finish(a,'music_azure')
# Pulse: syncopated electronic bass, percussion and muted pluck, 4/4.
b=.5;a=make(64*b)
for i,root in enumerate([40,40,43,38,36,36,43,35]):
 for j in [0,1.5,3,4,5.5,7]:add(a,(i*8+j)*b,.35,root+(12 if j in [3,7] else 0),.20,'bass')
 for j,n in enumerate([root+31,root+34,root+28,root+31]):add(a,(i*8+j*2+.5)*b,.65,n,.10,'bell',(-1)**j*.35)
 for j in range(8):
  if j%2==0:drum(a,(i*8+j)*b,'kick',.12)
  drum(a,(i*8+j+.5)*b,'hat',.026)
finish(a,'music_pulse')
# Crystal: glass mallets, a 5/4 motif and suspended harmonies.
b=.56;a=make(b*50)
for i,ch in enumerate([[60,67,74,76,79],[57,64,71,72,76],[55,62,69,71,74],[53,60,67,69,72],[55,62,67,74,77]]):
 for j,n in enumerate([ch[0],ch[3],ch[1],ch[4],ch[2],ch[3],ch[1],ch[2],ch[4],ch[1]]):add(a,(i*10+j)*b,1.5,n,.11,'bell',(-1)**j*.48)
 for j,n in enumerate(ch[:3]):add(a,i*10*b,10*b,n-12,.06,'pad',(j-1)*.4)
finish(a,'music_crystal')
# Retro: chiptune-like lead, different minor melody and upbeat tempo.
b=.36;a=make(b*64);mel=[76,79,81,79,74,76,72,74,71,74,76,74,69,71,67,69,76,79,83,81,79,76,74,72,71,74,79,76,74,71,69,67]
for i,n in enumerate(mel):add(a,i*2*b,.48,n,.10,'retro',.3)
for i,root in enumerate([45,43,40,43,45,48,43,40]):
 for j in range(8):add(a,(i*8+j)*b,.22,root+[0,12,7,12][j%4],.13,'retro',-.35)
 for j in [0,4]:drum(a,(i*8+j)*b,'kick',.09)
finish(a,'music_retro')
# Minimal: spacious isolated notes, no pad progression, no beat.
a=make(36)
for at,n,d,pan in [(0,45,5,0),(3,64,4,-.35),(7,71,6,.4),(12,48,7,0),(16,62,4,-.4),(20,69,5,.4),(25,43,6,0),(29,67,5,-.25),(32,57,4,.2)]:add(a,at,d,n,.20,'pure',pan)
finish(a,'music_minimal')

R = 48000
rng = np.random.default_rng(42021)
def encode(a,name):
 a=np.clip(a,-.98,.98);a=np.asarray(a);a=a[:,None] if a.ndim==1 else a
 with tempfile.TemporaryDirectory() as folder:
  tmp = Path(folder) / "sample.wav"
  with wave.open(str(tmp),'wb') as w:w.setnchannels(a.shape[1]);w.setsampwidth(2);w.setframerate(R);w.writeframes((a*32767).astype('<i2').tobytes())
  subprocess.run(['ffmpeg','-loglevel','error','-y','-i',str(tmp),'-c:a','libvorbis','-q:a','5',str(out/(name+'.ogg'))],check=True)
def cue(name,d,f0,f1,partials,decay,noise=0,second=None):
 t=np.arange(int(d*R))/R;phase=2*np.pi*(f0*t+(f1-f0)*t*t/(2*d));x=sum(g*np.sin(k*phase) for k,g in partials)*np.exp(-t*decay)
 if noise:x+=noise*sosfilt(butter(2,[500,3200],btype='bandpass',fs=R,output='sos'),rng.normal(0,1,len(t)))*np.exp(-t*55)
 if second:
  start,f=second;u=np.maximum(t-start,0);x+=.35*np.sin(2*np.pi*f*u)*np.exp(-u*decay)*(t>=start)*np.minimum(u/.008,1)
 x*=np.minimum(t/.006,1)*np.minimum((d-t)/.020,1);x*=.40/max(abs(x).max(),.001);encode(x,'nav_'+name)
# Each cue has distinct spectral shape and pitch motion, all naturally short and faded.
for spec in [('classic',.075,2050,1760,[(1,.45),(.48,.55)],35,0,None),('silk',.09,570,790,[(1,1),(2,.12)],22,0,None),('click',.065,240,115,[(1,.8),(2,.28),(3,.10)],42,.16,None),('glass',.10,1480,1480,[(1,1),(2.51,.35),(3.9,.15)],28,0,None),('orbit',.09,940,550,[(1,.75),(2,.2)],24,0,(.032,1200)),('console_soft',.09,950,700,[(1,1),(1.5,.22)],22,.02,(.025,480)),('console_digital',.075,450,280,[(1,1),(2,.42),(3,.15)],34,.11,(.018,890)),('velvet',.095,390,510,[(1,1),(2,.06)],19,0,None),('mist',.085,1100,800,[(1,.6)],30,.22,None),('ripple',.10,660,900,[(1,.8),(2,.13)],21,0,(.040,1120))]:
 if spec[0] != "classic": cue(*spec)

# Render the original Rev14 interaction pitches offline with smooth attack/release.
R = 48000
def cue(name, notes):
 a=np.zeros(int((max(d+delay for f,d,delay,g,tri in notes)+.18)*R))
 for f,d,delay,g,tri in notes:
  t=np.arange(round(d*R))/R;env=np.minimum(t/.008,1)*np.exp(-t*14)*np.minimum((d-t)/.025,1);v=np.sin(2*np.pi*f*t)
  if tri:v=2/np.pi*np.arcsin(v)
  start=round(delay*R);a[start:start+len(t)]+=g*v*env
 for lag,g in [(0.045,.12),(.085,.07)]:
  n=round(lag*R);a[n:]+=a[:-n]*g
 a*=.36/max(abs(a).max(),1e-6)
 with tempfile.TemporaryDirectory() as folder:
  tmp = Path(folder) / "sample.wav"
  with wave.open(str(tmp),'wb') as w:w.setnchannels(1);w.setsampwidth(2);w.setframerate(R);w.writeframes((a*32767).astype('<i2').tobytes())
  subprocess.run(['ffmpeg','-v','error','-y','-i',str(tmp),'-c:a','libvorbis','-q:a','5',str(out/(name+'.ogg'))],check=True)
cue('classic_select',[(1318.5,.12,0,.09,False),(1975.5,.18,.045,.07,False)])

manifest.write_text(json.dumps({"version": 1}) + "\n", encoding="utf-8")
