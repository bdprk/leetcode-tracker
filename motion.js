window.Motion={direction:1,reduced:()=>matchMedia('(prefers-reduced-motion: reduce)').matches,
 animate(el,frames,options){el.getAnimations().forEach(a=>a.cancel());return this.reduced()?null:el.animate(frames,options)},
 swap(el,direction){this.animate(el,[{opacity:.3,transform:'translateX('+(direction*6)+'px)'},{opacity:1,transform:'translateX(0)'}],{duration:180,easing:'cubic-bezier(.22,1,.36,1)'})},
 number(el,value){if(el.textContent===String(value))return;el.textContent=value;this.animate(el,[{opacity:.5,transform:'translateY(3px)'},{opacity:1,transform:'translateY(0)'}],{duration:220,easing:'cubic-bezier(.22,1,.36,1)'})},
 open(dialog){if(dialog.open)return;dialog.showModal();this.animate(dialog,[{opacity:0,transform:'translateY(8px) scale(.98)'},{opacity:1,transform:'translateY(0) scale(1)'}],{duration:240,easing:'cubic-bezier(.2,.8,.2,1)'})},
 async close(dialog){const a=this.animate(dialog,[{opacity:1,transform:'translateY(0)'},{opacity:0,transform:'translateY(4px)'}],{duration:130,easing:'ease-out'});if(a)await a.finished.catch(()=>{});dialog.close()}
};
