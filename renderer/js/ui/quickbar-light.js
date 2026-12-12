import {OrbitGlow} from './orbit-glow.js';
const QUICK_BAR_ORBIT=Object.freeze({qualityMode:'manual',particleCount:72,maxDpr:1,fps:90,volumeStrength:.30,brightnessGain:1.62});

/** The in-game overlay uses the same travel and contours as Home, without
 * reading the game framebuffer or running any animation behind the game. */
export class QuickBarLight {
  constructor(row,{settings,on,isActive}){
    this.row=row;this.isActive=isActive;
    this.view={active:true,el:row,topbar:row};
    this.effect=new OrbitGlow(this.view,{
      state:settings,on,externalFocus:true,surfaceActive:isActive,scene:()=>null,
      staticPalette:true,config:()=>QUICK_BAR_ORBIT,particleCount:72,maxDpr:1,frameInterval:1000/90,intensity:()=>.78,
    });
    this.unsub=['settings','overlay'].map(event=>on?.(event,()=>this.focus(this.button)));
  }
  prime(buttons){
    if(!this.effect.ctx)return;
    this.effect.resize();
    this.effect.applyProfile();
    const g=this.effect.geometry();
    if(g.w&&g.h)for(const button of buttons)this.effect.makeContour(button,g);
  }
  focus(button){
    this.button=button;
    if(!button||!this.effect.allowed()||!this.effect.ctx){this.stop();return;}
    if(this.effect.target?.el===button||this.pending)return;
    this.pending=requestAnimationFrame(()=>{
      this.pending=0;
      if(!this.button?.isConnected||!this.effect.allowed()){this.stop();return;}
      if(this.effect.target?.el!==this.button)this.effect.move(this.button,null);
      this.row.classList.toggle('rev16-energy-active',this.effect.target?.el===this.button);
    });
  }
  stop(){
    if(this.pending){cancelAnimationFrame(this.pending);this.pending=0;}
    if(this.effect.target||this.effect.frameId)this.effect.hide(true);
    this.row.classList.remove('rev16-energy-active');
  }
  destroy(){this.stop();this.unsub.forEach(off=>off?.());this.effect.destroy();}
}
