(() => {
  const button=document.querySelector('#inf-signout');
  if(!button)return;
  async function refresh(reload) {
    try {
      const response=await fetch('/auth/session',{cache:'no-store',credentials:'same-origin'});
      if(response.status===401&&reload){location.reload();return;}
      button.hidden=!response.ok||(await response.json()).enabled!==true;
    }catch{button.hidden=true;}
  }
  refresh(false);
  addEventListener('pageshow',e=>{if(e.persisted)refresh(true);});
  button.addEventListener('click',async()=>{
    button.disabled=true;
    try {
      const response=await fetch('/auth/logout',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:'{}'});
      if(response.status===204){location.replace('/auth/login');return;}
    }catch{}
    button.textContent='未能退出，点此重试';button.disabled=false;
  });
})();
