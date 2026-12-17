/* ── Juan Cruz Consciencia · RESEÑAS EN VIVO (Admin → Marketing → ⭐ Reseñas) ──
   Los HTML traen reseñas "base" escritas a mano (<div class="resena">…). Este script lee las
   reseñas marcadas "Mostrar en la web" en el admin (rpc resenas_web, configuracion 'cfg_resenas',
   SQL 70) y las pone en lugar de las del HTML, en el mismo orden que el admin.
   Cada bloque muestra como mucho las que traía el HTML (aliado 4, camino 2); los que traían 6 o más
   muestran hasta 12. El promedio de Google ("5,0 ★★★★★") también sale del admin si está cargado.
   Si la base no responde o no hay nada guardado, queda lo que dice el HTML.
   No necesita supabase-js (usa fetch), así sirve también en camino.html. */
(function(){
  const SUPA_URL='https://vffmnyjjawvvctcqzkvj.supabase.co',SUPA_KEY='sb_publishable_A1rJIiXHSg6TQYT2gKQHUw_UTwmS76t',CK='jcc_resenas_v1';
  const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const estrellas=n=>{n=Math.max(1,Math.min(5,Math.round(+n||5)));return '★'.repeat(n)+'☆'.repeat(5-n);};

  function pintar(d){
    if(!d||typeof d!=='object')return;
    const L=Array.isArray(d.resenas)?d.resenas.filter(r=>r&&r.texto):[];
    if(L.length){
      const conts=new Set([...document.querySelectorAll('.resena')].map(e=>e.parentElement));
      conts.forEach(c=>{
        if(!c.dataset.rsMax)c.dataset.rsMax=c.querySelectorAll(':scope > .resena').length;
        const base=+c.dataset.rsMax||L.length,max=base>=6?12:base;
        const html=L.slice(0,max).map(r=>`<div class="resena"${r.idioma?` lang="${esc(r.idioma)}"`:''}><div class="who">${esc(r.nombre||'')} <span class="stars">${estrellas(r.estrellas)}</span></div><p>${esc(r.texto)}</p></div>`).join('');
        if(c.dataset.rsHtml!==html){c.innerHTML=html;c.dataset.rsHtml=html;}
      });
    }
    const p=+d.promedio;
    if(p>0){
      const en=/^en/i.test(document.documentElement.lang||'');
      const txt=p.toFixed(1).replace('.',en?'.':',');
      document.querySelectorAll('.g-score > b').forEach(b=>{if(b.textContent!==txt)b.textContent=txt;});
    }
  }
  function correr(d){if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>pintar(d),{once:true});else pintar(d);}

  /* 1) lo último que se vio (para que no parpadee), 2) lo de la base */
  try{const c=JSON.parse(localStorage.getItem(CK)||'null');if(c)correr(c);}catch(e){}
  fetch(SUPA_URL+'/rest/v1/rpc/resenas_web',{method:'POST',headers:{apikey:SUPA_KEY,Authorization:'Bearer '+SUPA_KEY,'Content-Type':'application/json'},body:'{}'})
    .then(r=>r.ok?r.json():null)
    .then(d=>{
      if(!d||typeof d!=='object')return;
      let antes=null;try{antes=localStorage.getItem(CK);localStorage.setItem(CK,JSON.stringify(d));}catch(e){}
      const hay=Array.isArray(d.resenas)&&d.resenas.length;
      if(!hay&&antes&&antes!=='{}'&&/"resenas":\[\{/.test(antes)){location.reload();return;}  // se sacaron todas: volver a lo del HTML
      correr(d);
    }).catch(()=>{});
})();
